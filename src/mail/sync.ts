import { setTimeout } from "node:timers/promises"
import { CliError } from "@wirecat/cli-base"
import { importEngine } from "../attachments/extract.js"
import { syncExpects, syncSaved } from "../runs/sync-progress.js"
import type { EmailAddress, EmailLocationInput, FolderEmail, MessageStore, ThreadSave } from "../store/index.js"
import { isBusy } from "../store/sqlite/transaction.js"
import { mailAccountKey } from "./account-key.js"
import { DEFAULT_ATTACHMENT_POLICY, FETCH_CHUNK, MAX_ATTACHMENT_CHARS, readAttachments } from "./attachments.js"
import { BULK, bulkBox } from "./bulk.js"
import { parsedEmail } from "./email-input.js"
import { factsOf } from "./facts.js"
import { GMAIL_ALL_MAIL, mailFolders, sentFolder } from "./folders.js"
import { dropMissing, tooManyGone } from "./gone.js"
import { type MailHeaders, mailHeadersOf } from "./headers.js"
import { flagsToRefresh, proveByLocation } from "./locations.js"
import { mboxRounds } from "./mbox-rounds.js"
import { saveMeetingNotes } from "./meeting-notes.js"
import { ownAddresses, SENT_LABEL, sentByOwner, settleOwnMail } from "./own.js"
import { MAX_BODY_CHARS, type ParsedMail, parseMail } from "./parse.js"
import { completePartial } from "./partial.js"
import { FETCH_SLICE, keyOf, type QuickPlan, readQuick } from "./quick.js"
import {
  FULL_PASS_MS,
  MBOX_RESUME,
  type MboxPoint,
  mboxPointCovers,
  mergeRanges,
  parsePoint,
  type Ranges,
  type ResumePoint,
  rangesOf,
  resumeKey,
  rulesKey,
  within,
} from "./resume.js"
import { retryUnread } from "./retry.js"
import { ruleTagger, settleRuleTags } from "./rule-tags.js"
import { decide, ENVELOPE, envelopeBox, envelopeBoxOf, type MailRule, tagsOf } from "./rules.js"
import { type Listed, type MailSource, type Searched, searchRefused } from "./source.js"
import type { MailSyncOptions, MailSyncResult } from "./sync-types.js"

export type { MailAccount, MailIndexed, MailSyncOptions, MailSyncResult } from "./sync-types.js"

const DAY = 86_400_000
/** IMAP's SINCE counts whole days in the server's zone, so the window's first days are not trusted. */
const EDGE = 2 * DAY
/** How often a long run saves where it is, so a kill costs at most this much listing again. */
const SAVE_EVERY_MS = 30_000
/** About 55 runs clear a 276,000-email account; each is a short write that does not hold the sync up. */
const SENT_AT_BACKFILL_PER_RUN = 5000
const SLICE_SIZE = 50
const SLICE_PAUSE_MS = 100
/** About a minute of listing; the 30-day window of the timer stays below it. */
const RESUME_FROM = 5_000

/** What a budgeted run carries from one round to the next. */
interface Plan extends QuickPlan {
  searches: Map<string, Searched>
  /** Each folder's mode, fixed in the first round: `resumed` asks for what is not done, `full` for everything. */
  modes: Map<string, "resumed" | "full">
  unreadable: Map<string, string>
  /** Folders read with `quick`, fixed in the first round like `modes`. */
  quickFolders: Set<string>
  /** Folders whose server refused SEARCH in an earlier round: not asked again this run. */
  refused: Set<string>
}

const LIST_SLICE = 200
/** How much of an mbox one round reads when the owner set no `max`; the rounds go on to the end of the file. */
export const MBOX_ROUND = 200
const STORE_BUSY_TRIES = 5
const STORE_BUSY_WAIT_MS = 2_000

/** An envelope's To and Cc from the listing, so "the owner wrote to them" holds for mail kept without its text. */
const recipientsOf = (headers: MailHeaders | undefined): { to?: EmailAddress[]; cc?: EmailAddress[] } => {
  if (headers === undefined || headers.to.length === 0) return {}
  const cc = new Set(headers.cc ?? [])
  const named = (addresses: Iterable<string>) => [...addresses].map((address) => ({ address, name: null }))
  return { to: named(headers.to.filter((address) => !cc.has(address))), ...(cc.size ? { cc: named(cc) } : {}) }
}

export const syncMail = async (
  source: MailSource,
  store: MessageStore,
  options: MailSyncOptions,
): Promise<MailSyncResult> => {
  syncSaved(0)
  const result = await syncAndComplete(source, store, options)
  // What an upgrade or a cleared type left waiting is done here, in the background, not by the first search.
  await store.mail.catchUp(() => options.signal?.aborted === true)
  const rules = options.account.rules ?? []
  if (!rules.some(({ meeting_notes }) => meeting_notes) || options.signal?.aborted) return result
  const now = (options.now ?? Date.now)()
  return {
    ...result,
    meetingNotes: await saveMeetingNotes(store, options.account.address, rules, { since: result.since, now }),
  }
}

const syncAndComplete = async (
  source: MailSource,
  store: MessageStore,
  options: MailSyncOptions,
): Promise<MailSyncResult> => {
  const result = await syncRounds(source, store, options)
  if (options.completePartial === false || options.retryAttachments || options.account.mode === "mbox") return result
  if (result.stopped !== undefined || options.signal?.aborted) return result
  const partial = await completePartial({
    store,
    source,
    accountId: await store.accounts.saveAccount(mailAccountKey(options.account.address), {
      name: options.account.address,
    }),
    address: options.account.address,
    folders: () => mailFolders(options.account, source),
    maxBodyChars: options.maxBodyChars ?? MAX_BODY_CHARS,
    maxAttachmentChars: options.maxAttachmentChars ?? MAX_ATTACHMENT_CHARS,
    policy: options.attachments ?? DEFAULT_ATTACHMENT_POLICY,
    loadEngine: options.loadEngine ?? importEngine,
    now: (options.now ?? Date.now)(),
    ...(options.budget ? { take: () => options.budget?.take() ?? null } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return partial.completed || partial.left || partial.stuck ? { ...result, partial } : result
}

const syncRounds = async (
  source: MailSource,
  store: MessageStore,
  options: MailSyncOptions,
): Promise<MailSyncResult> => {
  const { budget, index } = options
  // A `max` the owner gave caps the whole import, so only an import without one goes on round after round.
  if (options.account.mode === "mbox" && !options.retryAttachments)
    return options.max === undefined
      ? mboxRounds(() => syncRound(source, store, { ...options, max: MBOX_ROUND }), options)
      : syncRound(source, store, options)
  if (budget === undefined || options.retryAttachments) return syncRound(source, store, options)
  const plan: Plan = {
    budget,
    tried: new Set(),
    failed: new Set(),
    searches: new Map(),
    modes: new Map(),
    unreadable: new Map(),
    unlisted: new Set(),
    quick: new Map(),
    quickFolders: new Set(),
    refused: new Set(),
    stopped: null,
    remaining: 0,
    asked: 0,
  }
  const rounds: MailSyncResult[] = []
  let busyWaits = 0
  const goOn = async () => {
    for (;;) {
      plan.asked = 0
      plan.remaining = 0
      const triedBefore = plan.tried.size
      try {
        rounds.push(
          await syncRound(
            source,
            store,
            { ...options, index: undefined, max: options.max ?? Number.POSITIVE_INFINITY },
            plan,
          ),
        )
      } catch (error) {
        // Another process (memo's scheduled sync) held the store's write lock past its busy timeout. The slices this
        // run committed stay; the round's messages are asked for again after a pause, while the budget has room.
        if (isBusy(error) && busyWaits < STORE_BUSY_TRIES && !options.signal?.aborted) {
          busyWaits++
          for (const key of [...plan.tried].slice(triedBefore)) plan.tried.delete(key)
          const stop = budget.take()
          if (stop === null) {
            await (options.wait ?? setTimeout)(STORE_BUSY_WAIT_MS * busyWaits)
            continue
          }
          plan.stopped = stop
          plan.remaining = Math.max(plan.remaining, 1)
          return
        }
        // A request cut at the deadline, or failed after the budget was spent, is the run's end, not its failure: what
        // earlier rounds saved is kept and the next run goes on. While the budget has room the error is real.
        const transient = error instanceof CliError && (error.code === "timeout" || error.code === "network_error")
        const stop = transient && rounds.length > 0 ? budget.take() : null
        if (stop === null) throw error
        plan.stopped = stop
        plan.remaining = Math.max(plan.remaining, 1)
        return
      }
      if (plan.stopped !== null || plan.remaining === 0) return
    }
  }
  await goOn()
  const remaining = plan.remaining
  // A message the server failed on once is often fine a minute later; only one more try, then the next run.
  if (plan.stopped === null && plan.failed.size > 0) {
    plan.only = new Set(plan.failed)
    plan.quick.clear()
    plan.failed.clear()
    plan.tried.clear()
    await goOn()
  }
  const last = rounds.at(-1) as MailSyncResult
  const sum = (pick: (round: MailSyncResult) => number) => rounds.reduce((total, round) => total + pick(round), 0)
  const unreadable = [
    ...[...plan.unreadable].map(([message, reason]) => ({ message, reason })),
    ...[...plan.unlisted].map((key) => ({
      message: `uid:${key.replace("\0", ":")}`,
      reason: "the server did not return it",
    })),
  ]
  const complete = last.complete && plan.stopped === null && unreadable.length === 0 && remaining === 0
  const account = mailAccountKey(options.account.address)
  const indexed = plan.stopped === null ? await index?.(store, account) : undefined
  const deletionsSkipped = rounds.map((round) => round.deletionsSkipped).findLast((text) => text !== undefined)
  const { unreadable: _unreadable, ...rest } = last
  return {
    ...rest,
    listed: sum((round) => round.listed),
    saved: sum((round) => round.saved),
    alreadyStored: sum((round) => round.alreadyStored),
    skipped: sum((round) => round.skipped),
    envelopes: sum((round) => round.envelopes),
    deleted: sum((round) => round.deleted),
    complete,
    state: complete ? "complete" : "partial",
    remaining: remaining + (last.remaining ?? 0),
    requests: budget.used,
    ...(plan.stopped === null ? {} : { stopped: plan.stopped }),
    ...(indexed === undefined ? {} : { indexed }),
    ...(unreadable.length ? { unreadable } : {}),
    ...(deletionsSkipped === undefined ? {} : { deletionsSkipped }),
    ...(rounds.some((round) => round.pass === "resumed") ? { pass: "resumed" as const } : {}),
    ...(rounds.some((round) => round.attachments)
      ? { attachments: rounds.flatMap((round) => round.attachments ?? []) }
      : {}),
    ...(rounds.some((round) => round.tagsReused)
      ? { tagsReused: rounds.flatMap((round) => round.tagsReused ?? []) }
      : {}),
    ...(rounds.some((round) => round.tagsSkipped)
      ? { tagsSkipped: rounds.flatMap((round) => round.tagsSkipped ?? []) }
      : {}),
  }
}

const syncRound = async (
  source: MailSource,
  store: MessageStore,
  {
    account,
    since,
    max = 200,
    maxBodyChars = MAX_BODY_CHARS,
    maxAttachmentChars = MAX_ATTACHMENT_CHARS,
    attachments: policy = DEFAULT_ATTACHMENT_POLICY,
    now = Date.now,
    ages,
    loadEngine = importEngine,
    retryAttachments = false,
    rescan = false,
    saveCoverage = true,
    resumeFrom = RESUME_FROM,
    index,
    signal,
  }: MailSyncOptions,
  plan?: Plan,
): Promise<MailSyncResult> => {
  if (retryAttachments)
    return retryUnread({
      store,
      source,
      account,
      since,
      max,
      maxBodyChars,
      maxAttachmentChars,
      policy,
      now,
      loadEngine,
      index,
      ...(signal ? { signal } : {}),
    })
  const startedAt = now()
  const key = mailAccountKey(account.address)
  const accountId = await store.accounts.saveAccount(key, { name: account.address })

  const list = source.folders?.bind(source)
  let listing: ReturnType<NonNullable<MailSource["folders"]>> | undefined
  const named: Pick<MailSource, "folders"> = list ? { folders: () => (listing ??= list()) } : {}
  const folders = await mailFolders(account, named)
  const sent = await sentFolder(account, named)
  const own = await ownAddresses(store, key, account.addresses)
  if (folders.length < 1 || folders.length > 50) throw new Error("select 1–50 mail folders")
  const rules = account.rules ?? []
  // An archive file is a snapshot of the same account: it adds mail, and changes nothing IMAP keeps current.
  const snapshot = account.mode === "mbox"
  const ruleSet = rulesKey(rules)
  const collected: Listed[] = []
  const searches = new Map<string, Searched>()
  /** The earlier point of each folder whose UIDs and rules still hold; its done mail stays done. */
  const earlier = new Map<string, ResumePoint>()
  /** Every folder's stored point, valid or not: the widest window outlives what invalidates the rest. */
  const storedPoints = new Map<string, ResumePoint>()
  const resumed = new Set<string>()
  /** Backfilling folders listed without the mail already done and located: their listing proves no deletion. */
  const narrowed = new Set<string>()
  let mboxPoint: MboxPoint | undefined
  let mboxStamp: Awaited<ReturnType<NonNullable<MailSource["stamp"]>>> | undefined
  // A rerun lists only what the last left; --rescan, a rule change or a new UIDVALIDITY lists everything again.
  const fresh = rescan
  if (snapshot && source.stamp !== undefined) {
    mboxStamp = await source.stamp()
    const point = fresh ? undefined : parsePoint<MboxPoint>((await store.sync.syncState(key, MBOX_RESUME))?.value)
    if (point !== undefined && mboxPointCovers(point, mboxStamp, since, ruleSet)) mboxPoint = point
  }
  let capped = false
  let overMax = 0
  const unreadable: NonNullable<MailSyncResult["unreadable"]> = []
  /** Raw mail read to learn its id, kept for the save so it is not read twice. */
  const rawOf = new Map<Listed, Uint8Array>()
  const quickRan = new Set<string>()
  /** Folders whose server gives no cheap id: their mail's UIDs are kept, so a UID listing can stand in for headers. */
  const locatable = new Set<string>()
  /** A quick folder's stored mail as it was before this run changed anything, with the UID of each. */
  const folderMail = new Map<string, FolderEmail[]>()
  const refreshed = new Map<string, { read?: boolean; flagged?: boolean }>()
  /** Folders whose server refused SEARCH: nothing of them is known, so nothing of them is proved or moved. */
  const refused = new Set<string>()
  // A UID the search found and the listing left out is not seen this run, which proves nothing about it.
  const listedShort = new Set<string>()
  const holdsMail = async (folder: string) =>
    (await store.mail.emails({ accountId, mailbox: folder, limit: 1 })).length > 0
  for (const folder of folders) {
    if (mboxPoint !== undefined) break
    if (plan?.refused.has(folder)) {
      refused.add(folder)
      continue
    }
    let searched: Searched | undefined
    if (source.search !== undefined && !snapshot) {
      searched = plan?.searches.get(folder)
      if (searched === undefined) {
        const stop = plan?.budget.take()
        if (plan && stop) {
          plan.stopped = stop
          capped = true
          continue
        }
        try {
          searched = await source.search(since, folder)
        } catch (error) {
          if (!searchRefused(error)) throw error
          refused.add(folder)
          plan?.refused.add(folder)
          continue
        }
        plan?.searches.set(folder, searched)
      }
    }
    let wanted = searched
    if (searched !== undefined) {
      searches.set(folder, searched)
      const kept = parsePoint<ResumePoint>((await store.sync.syncState(key, resumeKey(folder)))?.value)
      if (kept !== undefined) storedPoints.set(folder, kept)
      const point = fresh ? undefined : kept
      const sameRules = point !== undefined && point.validity === searched.validity && point.rules === ruleSet
      // Without a cheap id the mail's identity is in its bytes, so a folder is listed quickly only when no stored mail
      // can be read twice: its done UIDs are known, or the store holds nothing from it. Otherwise (a new UIDVALIDITY,
      // other rules, --rescan) the full header listing recognises what is stored without downloading it.
      const quickable =
        !snapshot &&
        searched.quick === true &&
        searched.validity !== undefined &&
        source.quick !== undefined &&
        source.identify !== undefined
      if (quickable) locatable.add(folder)
      // The UID listing proves deletions only for mail whose UID is stored; a folder stored before locations existed
      // gets them from one header listing.
      const located = point?.located !== undefined && Date.parse(point.located) <= since.getTime()
      const quickReady = async () => (sameRules && located) || !(await holdsMail(folder))
      const inQuick =
        quickable &&
        (plan === undefined
          ? await quickReady()
          : plan.quickFolders.has(folder) || (!plan.modes.has(folder) && (await quickReady())))
      if (inQuick) {
        plan?.quickFolders.add(folder)
        plan?.modes.set(folder, "resumed")
        resumed.add(folder)
        quickRan.add(folder)
        const done = point !== undefined && sameRules ? point.done : ([] as Ranges)
        if (point !== undefined && sameRules) earlier.set(folder, point)
        const rows = await store.mail.folderEmails(accountId, folder, searched.validity as string)
        folderMail.set(folder, rows)
        const byUid = new Map(rows.map((row) => [String(row.uid), row]))
        const round = await readQuick(
          source as Parameters<typeof readQuick>[0],
          since,
          folder,
          searched,
          done,
          max,
          plan,
          new Set(byUid.keys()),
        )
        for (const [id, flags] of flagsToRefresh(byUid, round.listing))
          refreshed.set(id, { ...refreshed.get(id), ...flags })
        if (round.capped) capped = true
        overMax += round.left
        for (const { item, raw } of round.read) {
          collected.push(item)
          rawOf.set(item, raw)
        }
        for (const bad of round.unreadable) unreadable.push(bad)
        continue
      }
      if (point !== undefined && point.validity === searched.validity && point.rules === ruleSet) {
        earlier.set(folder, point)
        const mode = plan?.modes.get(folder)
        const backfill = quickable && !located
        const usable =
          Date.parse(point.full.since) <= since.getTime() && startedAt - Date.parse(point.full.at) < FULL_PASS_MS
        // A budgeted run goes on with an unfinished pass however small its window is: listing it whole again would
        // ask for the same newest messages every run.
        const unfinished = plan !== undefined && searched.uids.some((uid) => !within(point.done, Number(uid)))
        if (
          mode === "resumed" ||
          (mode === undefined && usable && !backfill && (searched.uids.length >= resumeFrom || unfinished))
        ) {
          resumed.add(folder)
          wanted = { ...searched, uids: searched.uids.filter((uid) => !within(point.done, Number(uid))) }
        } else if (backfill && plan !== undefined) {
          // A budgeted run lists newest first, so a backfill that starts over every run never reaches the oldest mail.
          const placed = new Set(
            (await store.mail.folderEmails(accountId, folder, searched.validity as string)).map(({ uid }) => uid),
          )
          const left = searched.uids.filter((uid) => !(placed.has(Number(uid)) && within(point.done, Number(uid))))
          if (left.length < searched.uids.length) {
            narrowed.add(folder)
            wanted = { ...searched, uids: left }
          }
        }
      }
      if (plan !== undefined) {
        plan.modes.set(folder, resumed.has(folder) ? "resumed" : "full")
        const open = (wanted as Searched).uids.filter((uid) =>
          plan.only
            ? plan.only.has(keyOf(folder, uid)) && !plan.tried.has(keyOf(folder, uid))
            : !plan.tried.has(keyOf(folder, uid)),
        )
        const slice = [...open].sort((a, b) => Number(b) - Number(a)).slice(0, source.listBatch ?? LIST_SLICE)
        plan.remaining += open.length - slice.length
        wanted = { ...searched, uids: slice }
        if (open.length > slice.length) capped = true
      }
    }
    if (plan !== undefined && wanted !== undefined && wanted.uids.length === 0) continue
    if (plan !== undefined) {
      const stop = plan.budget.take()
      if (stop) {
        plan.stopped = stop
        capped = true
        plan.remaining += (wanted?.uids ?? []).length
        continue
      }
      for (const uid of wanted?.uids ?? []) plan.tried.add(keyOf(folder, uid))
      plan.asked += (wanted?.uids ?? []).length
    }
    const found = await source.list(since, folder, {
      headers: rules.length > 0,
      ...(wanted === undefined ? {} : { searched: wanted }),
    })
    if (wanted !== undefined) {
      const got = new Set(found.map(({ uid }) => uid))
      if (wanted.uids.some((uid) => !got.has(uid))) listedShort.add(folder)
      if (plan !== undefined)
        for (const uid of wanted.uids) {
          const key = keyOf(folder, uid)
          if (got.has(uid)) plan.unlisted.delete(key)
          else {
            plan.failed.add(key)
            plan.unlisted.add(key)
          }
        }
    }
    // Spreading a whole mailbox into push() overflows the stack past ~120,000 emails.
    for (const item of found) collected.push(item)
  }
  // A listing that came back after the stop writes nothing: the command has answered, and the next run lists again.
  if (signal?.aborted) throw signal.reason
  // By the instant, not the text: a source may give times with an offset, and "+02:00" sorts as text, not as time.
  const listed = [...new Map(collected.map((item) => [item.messageId, item])).values()].sort(
    (a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt),
  )
  const present = new Set(listed.map(({ messageId }) => messageId))
  const factsFor = await factsOf(listed, rules, (addresses) => store.mail.writtenTo(addresses), ages)
  // A rule's tag goes on mail this run stores or records; mail stored earlier gets it from memo mail rules apply.
  const tagger = ruleTagger(store, key)
  const tagStored = async (item: Listed) => {
    const tags = tagsOf(rules, factsFor(item))
    if (tags.length) await tagger.tag({ type: "message", chatId: item.threadId, messageId: item.messageId }, tags)
  }
  const foundFolders = new Map<string, Set<string>>()
  for (const item of collected) {
    const current = foundFolders.get(item.messageId) ?? new Set<string>()
    current.add(item.folder ?? (folders[0] as string))
    foundFolders.set(item.messageId, current)
  }
  const listingWhole =
    !capped && (plan === undefined || (plan.stopped === null && plan.failed.size === 0 && plan.only === undefined))
  /** Where each message was seen this run, saved with it so a message saved is a message located. */
  const locationsOf = new Map<string, EmailLocationInput[]>()
  for (const item of collected) {
    const folder = item.folder ?? (folders[0] as string)
    const validity = searches.get(folder)?.validity
    if (!locatable.has(folder) || validity === undefined) continue
    const where = locationsOf.get(item.messageId) ?? []
    where.push({ folder, uidvalidity: validity, uid: Number(item.uid) })
    locationsOf.set(item.messageId, where)
  }
  const locationOf = (item: Listed) => {
    const locations = locationsOf.get(item.messageId)
    return locations === undefined ? {} : { locations }
  }
  const mailbox = (folder: string) => ({ externalId: folder, name: folder, kind: null })
  const label = (name: string) => ({ externalId: `label:${name}`, name, kind: "label" })
  const labelsOf = new Map(collected.flatMap((item) => (item.labels === undefined ? [] : [[item.messageId, item]])))
  const allMailOnly =
    account.mode !== "imap" && folders.length === 1 && (account.folders === undefined || folders[0] === GMAIL_ALL_MAIL)

  // Deletions are proved against the mailboxes as stored before this scan moves anything.
  const scope = JSON.stringify({ mode: account.mode ?? "gmail", folders: [...folders].sort() })
  const previousScope = snapshot ? undefined : await store.sync.syncState(key, "mail_folder_scope")
  const windowStart = new Date(since.getTime() + EDGE)
  let deleted = 0
  let skipped: string | undefined
  if (snapshot) skipped = "an mbox file is a snapshot; mail missing from it is not proven deleted"
  else if (refused.size > 0)
    skipped = `the server refused to search ${[...refused].join(", ")}; no deletion is checked until it answers`
  else if (listedShort.size > 0)
    skipped =
      `the server left out of its listing mail its search found in ${[...listedShort].join(", ")}; no deletion is ` +
      "checked until a listing returns all of it"
  else if (plan !== undefined && (capped || plan.tried.size > plan.asked || plan.only !== undefined))
    skipped = "this run read the window in parts; a run that lists all of it at once checks deletions"
  else if (quickRan.size > 0) {
    const proof = await proveByLocation(
      store,
      accountId,
      {
        folders: new Map(
          [...quickRan].map((folder) => [
            folder,
            { searched: searches.get(folder) as Searched, rows: folderMail.get(folder) ?? [] },
          ]),
        ),
        windowFrom: windowStart.getTime(),
        present,
        now: startedAt,
      },
      tooManyGone,
    )
    deleted = proof.deleted
    skipped =
      proof.skipped ??
      (quickRan.size < folders.length
        ? "folders this run did not list by UID are not checked for deletions; --rescan lists every message and checks them"
        : undefined)
  } else if (narrowed.size > 0)
    skipped = "this run listed only mail whose place is not stored yet; once every place is, deletions are checked"
  else if (resumed.size > 0)
    skipped =
      "this run listed only mail not read before; a full listing, at least daily or with --rescan, checks deletions"
  else if (previousScope !== undefined && previousScope.value !== scope)
    skipped = "folder scope changed; missing mail is not proven deleted"
  else {
    // A label is not where mail lives, so only folders prove that a missing mail was deleted.
    const candidates = (await store.mail.emailRefs({ accountId, since: windowStart.getTime() })).filter(
      ({ mailboxes }) => {
        const inFolders = mailboxes.filter(({ kind }) => kind !== "label" && kind !== ENVELOPE && kind !== BULK)
        return inFolders.length ? inFolders.every(({ externalId }) => folders.includes(externalId)) : allMailOnly
      },
    )
    const gone = candidates.filter(({ externalId }) => !present.has(externalId)).map(({ externalId }) => externalId)
    skipped = tooManyGone(gone.length, candidates.length)
    if (!skipped && gone.length) deleted = await store.mail.markDeleted(accountId, gone, startedAt)
    // Mail an earlier import saved as messages keeps the rule it was saved under until those rows are removed.
    const older = await dropMissing(
      store,
      key,
      { has: (id) => present.has(id.replace(/:attachment:\d+$/, "")) },
      windowStart.toISOString(),
      async ({ id }) => {
        const membership = await store.sync.syncState(key, `mail_message_folders:${id.replace(/:attachment:\d+$/, "")}`)
        if (membership === undefined) return allMailOnly
        return (JSON.parse(membership.value) as string[]).every((folder) => folders.includes(folder))
      },
    )
    deleted += older.deleted
    skipped ??= older.skipped
  }
  if (!snapshot)
    await store.mail.setMailboxes(
      accountId,
      folders.filter((folder) => !refused.has(folder)).map(mailbox),
      new Map([...foundFolders].map(([id, found]) => [id, [...found]])),
      startedAt,
    )
  // A message's label list is whole, so every label the account has is replaced for each message read.
  if (labelsOf.size && !snapshot) {
    const known = (await store.mail.mailboxes(accountId)).filter(({ kind }) => kind === "label")
    const seen = [...labelsOf.values()].flatMap(({ labels }) => labels ?? [])
    const scanned = new Map([
      ...known.map(({ name }) => [name, label(name)] as const),
      ...seen.map((name) => [name, label(name)] as const),
    ])
    await store.mail.setMailboxes(
      accountId,
      [...scanned.values()],
      new Map([...labelsOf].map(([id, { labels }]) => [id, (labels ?? []).map((name) => label(name).externalId)])),
      startedAt,
    )
  }

  const attachments: NonNullable<MailSyncResult["attachments"]> = []
  let saved = 0
  let alreadyStored = 0
  let ruledOut = 0
  let envelopes = 0
  const pending: Listed[] = []
  // IMAP lists what exists now, so a mail marked deleted that it lists again is saved again, which brings it back.
  // An archive is old: what it holds that IMAP proved deleted stays deleted.
  const refs = await store.mail.emailRefs({
    accountId,
    includeDeleted: snapshot,
    externalIds: listed.map(({ messageId }) => messageId),
  })
  const known = new Set(refs.map(({ externalId }) => externalId))

  const enveloped = new Map(
    refs.flatMap(({ externalId, mailboxes }) => {
      const boxes = mailboxes.filter(({ kind }) => kind === ENVELOPE).map((box) => box.externalId)
      return boxes.length ? [[externalId, boxes] as const] : []
    }),
  )
  const upgraded = new Map<string, string[]>()
  const toRecord: { item: Listed; rule: MailRule }[] = []
  // Mail whose outcome is final under these rules; only these UIDs are skipped by the next run's listing.
  const settled = new Set<string>()
  let full = false
  for (const item of listed) {
    const facts = factsFor(item)
    const rule = decide(rules, facts)
    const boxes = enveloped.get(item.messageId)
    // An envelope whose rule is gone or now keeps the mail is read in full; one a skip now matches stays as it is.
    // With rules, headers that could not be read decide nothing: the envelope stays until a run reads them.
    const decided = rules.length === 0 || facts?.headers !== undefined
    if (boxes !== undefined && decided && rule?.action !== ENVELOPE && rule?.action !== "skip") {
      if (pending.length < max) {
        upgraded.set(item.messageId, boxes)
        pending.push(item)
      } else {
        full = true
        overMax++
      }
      continue
    }
    if (known.has(item.messageId)) {
      alreadyStored++
      settled.add(item.messageId)
      continue
    }
    // Stored mail a newer skip or envelope rule matches stays whole: removing it is a separate, explicit step.
    if (rule?.action === "skip") {
      ruledOut++
      settled.add(item.messageId)
      continue
    }
    if (rule?.action === ENVELOPE) {
      if (!known.has(item.messageId)) toRecord.push({ item, rule })
      else {
        alreadyStored++
        settled.add(item.messageId)
      }
      continue
    }
    if (pending.length < max) pending.push(item)
    else {
      full = true
      overMax++
    }
  }
  const inMailboxes = (item: Listed) => [
    ...[...(foundFolders.get(item.messageId) ?? [])].map(mailbox),
    ...(labelsOf.get(item.messageId)?.labels ?? []).map(label),
  ]
  const inSent = (item: Listed) =>
    (sent !== undefined && (foundFolders.get(item.messageId)?.has(sent) ?? false)) ||
    (labelsOf.get(item.messageId)?.labels ?? []).includes(SENT_LABEL)
  const flagsOf = (item: Listed) => {
    const { seen, flagged } = labelsOf.get(item.messageId) ?? {}
    return { ...(seen === undefined ? {} : { read: seen }), ...(flagged === undefined ? {} : { flagged }) }
  }
  const uidsOf = new Map<string, Map<string, number[]>>()
  for (const item of collected) {
    const folder = item.folder ?? (folders[0] as string)
    if (!searches.has(folder)) continue
    const inFolder = uidsOf.get(folder) ?? new Map<string, number[]>()
    inFolder.set(item.messageId, [...(inFolder.get(item.messageId) ?? []), Number(item.uid)])
    uidsOf.set(folder, inFolder)
  }
  const progressStates = () => {
    const states: { accountId: number; name: string; value: string }[] = []
    for (const [folder, searched] of searches) {
      if (searched.validity === undefined) continue
      const done: number[] = []
      for (const [messageId, uids] of uidsOf.get(folder) ?? []) if (settled.has(messageId)) done.push(...uids)
      const before = earlier.get(folder)
      // A narrower whole listing, like the timer's 30 days, does not replace a wider one that is still fresh.
      const keepFull =
        before !== undefined &&
        (resumed.has(folder) ||
          narrowed.has(folder) ||
          (Date.parse(before.full.since) < since.getTime() && startedAt - Date.parse(before.full.at) < FULL_PASS_MS))
      const merged = mergeRanges(before?.done ?? ([] as Ranges), rangesOf(done))
      const widest = before === undefined || since.getTime() <= Date.parse(before.window.since)
      const thisRun = { since: since.toISOString(), total: searched.uids.length, at: new Date(startedAt).toISOString() }
      const prior = storedPoints.get(folder)
      const priorWidest =
        prior?.widest ??
        (prior === undefined
          ? undefined
          : { since: prior.window.since, total: prior.window.total, at: prior.updatedAt })
      const widestEver =
        priorWidest === undefined || since.getTime() <= Date.parse(priorWidest.since) ? thisRun : priorWidest
      const located = locatable.has(folder) && (quickRan.has(folder) || (!resumed.has(folder) && listingWhole))
      const locatedFrom = before?.located === undefined ? since.toISOString() : before.located
      const point: ResumePoint = {
        validity: searched.validity,
        done: merged,
        rules: ruleSet,
        full: keepFull ? before.full : { since: since.toISOString(), at: new Date(startedAt).toISOString() },
        window: widest
          ? {
              since: since.toISOString(),
              total: searched.uids.length,
              done: searched.uids.filter((uid) => within(merged, Number(uid))).length,
            }
          : before.window,
        widest: widestEver,
        ...(located
          ? { located: Date.parse(locatedFrom) < since.getTime() ? locatedFrom : since.toISOString() }
          : before?.located === undefined
            ? {}
            : { located: before.located }),
        last: { ...thisRun, done: searched.uids.filter((uid) => within(merged, Number(uid))).length },
        updatedAt: new Date(now()).toISOString(),
      }
      states.push({ accountId, name: resumeKey(folder), value: JSON.stringify(point) })
    }
    return states
  }
  const saveProgress = async () => {
    for (const { name, value } of progressStates()) await store.sync.setSyncState(key, name, value)
  }
  // Mail already stored is located before its UID is marked done, so a done UID always has its place.
  for (const folder of locatable) {
    const searched = searches.get(folder) as Searched
    await store.mail.setLocations(accountId, folder, searched.validity as string, uidsOf.get(folder) ?? new Map())
  }
  let savedAt = now()
  // Fetched mail is saved in slices: one transaction holds the lock for a slice and carries the resume point, and the
  // pause between slices lets another process take the lock (`await` over synchronous SQLite never yields).
  const slice: { input: ThreadSave; done: () => Promise<void> }[] = []
  const flush = async (pause = false) => {
    savedAt = now()
    const batch = slice.splice(0)
    if (batch.length === 0) return saveProgress()
    const ids = batch.flatMap(({ input }) => input.emails.map(({ externalId }) => externalId))
    for (const id of ids) settled.add(id)
    try {
      await store.mail.saveThreads(
        batch.map(({ input }) => input),
        progressStates(),
      )
    } catch (error) {
      for (const id of ids) settled.delete(id)
      throw error
    }
    for (const { done } of batch) await done()
    syncSaved(batch.length)
    if (pause) await setTimeout(SLICE_PAUSE_MS)
  }
  const enqueue = async (input: ThreadSave, done: () => Promise<void>) => {
    slice.push({ input, done })
    if (slice.length >= SLICE_SIZE) await flush(true)
  }
  const saveNow = async (force = false) => {
    if (force) return flush()
    if (now() - savedAt < SAVE_EVERY_MS) return
    savedAt = now()
    await saveProgress()
  }
  const stopIfAborted = async () => {
    if (!signal?.aborted) return
    await saveNow(true)
    throw signal.reason
  }
  await saveNow(true)

  syncExpects(capped || full ? null : toRecord.length + pending.length)
  // An envelope costs nothing more from the source: its fields were read with the listing.
  for (const { item, rule } of toRecord) {
    await stopIfAborted()
    const headers = item.headers
    const input: ThreadSave = {
      accountId,
      externalId: item.threadId,
      now: startedAt,
      emails: [
        {
          externalId: item.messageId,
          // Subject and text stay out of the columns search reads, so recorded mail is never a search hit.
          subject: null,
          from: headers?.from === undefined ? null : { address: headers.from, name: headers.fromName ?? null },
          ...recipientsOf(headers),
          sentAt: Date.parse(item.receivedAt),
          receivedAt: Date.parse(item.receivedAt),
          bodyText: null,
          size: item.size ?? null,
          outgoing: sentByOwner(headers?.from, own, inSent(item)) ?? false,
          mailboxes: [...inMailboxes(item), envelopeBox(rule.match)],
          ...locationOf(item),
          ...flagsOf(item),
          mailRuleId: rule.id ?? null,
          metadata: {
            rule: { action: rule.action, match: { ...rule.match } },
            ...(headers?.subject ? { subject: headers.subject } : {}),
            ...(headers?.listId ? { listId: headers.listId } : {}),
            ...(headers?.replyTo ? { replyTo: headers.replyTo } : {}),
            ...(headers?.auth ? { auth: { ...headers.auth } } : {}),
          },
        },
      ],
    }
    await enqueue(input, async () => {
      envelopes++
      await tagStored(item)
    })
    await saveNow()
  }
  const fetchChunk = plan === undefined ? FETCH_CHUNK : (source.fetchBatch ?? FETCH_SLICE)
  for (let start = 0; start < pending.length; start += fetchChunk) {
    await stopIfAborted()
    const chunk = pending.slice(start, start + fetchChunk)
    // Mail read to learn its id is already in hand: a chunk of it costs no request.
    const unread = chunk.filter((item) => !rawOf.has(item))
    if (plan !== undefined && unread.length > 0) {
      const stop = plan.budget.take()
      if (stop) {
        plan.stopped = stop
        full = true
        break
      }
    }
    let raws: (Uint8Array | Error)[]
    try {
      const got = unread.length > 0 ? await source.fetchRaw(unread) : []
      raws = chunk.map((item) => rawOf.get(item) ?? (got[unread.indexOf(item)] as Uint8Array | Error))
    } catch (error) {
      // What this run saved stays saved: the next one goes on from it.
      await saveNow(true)
      throw error
    }
    await stopIfAborted()
    // Every email of a chunk failing is the connection or the login, not the mail: stop instead of trying the rest.
    if (chunk.length > 1 && raws.every((raw) => raw instanceof Error)) {
      await saveNow(true)
      throw raws[0]
    }
    for (const [index, item] of chunk.entries()) {
      let mail: ParsedMail
      try {
        const raw = raws[index]
        if (raw === undefined || raw instanceof Error) throw raw ?? new Error("not read")
        mail = await parseMail(raw, maxBodyChars)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        unreadable.push({ message: item.messageId, reason })
        if (plan !== undefined) {
          plan.unreadable.set(item.messageId, reason)
          plan.failed.add(keyOf(item.folder ?? (folders[0] as string), item.uid))
        }
        continue
      }
      plan?.unreadable.delete(item.messageId)
      const header = mailHeadersOf(raws[index] as Uint8Array)
      // A stop between attachments ends the chunk; what the earlier slices saved stays.
      const files = await readAttachments(
        mail,
        item.messageId,
        { loadEngine, maxAttachmentChars, at: startedAt, policy, ...(signal ? { signal } : {}) },
        attachments,
      ).catch(async (error: unknown) => {
        await stopIfAborted()
        throw error
      })
      const input: ThreadSave = {
        accountId,
        externalId: item.threadId,
        now: startedAt,
        emails: [
          {
            ...parsedEmail(mail, item, header, own, inSent(item)),
            mailboxes: inMailboxes(item),
            ...locationOf(item),
            ...flagsOf(item),
            ...(upgraded.has(item.messageId) ? { metadata: {} } : {}),
            mailRuleId: decide(rules, factsFor(item))?.id ?? null,
            attachments: files,
          },
        ],
      }
      await enqueue(input, async () => {
        saved++
        await tagStored(item)
        const boxes = upgraded.get(item.messageId)
        if (boxes !== undefined)
          await store.mail.setMailboxes(accountId, boxes.map(envelopeBoxOf), new Map([[item.messageId, []]]), startedAt)
      })
    }
    await saveNow()
  }
  await saveNow(true)
  if (snapshot && mboxStamp !== undefined && mboxPoint === undefined) {
    const point: MboxPoint = {
      ...mboxStamp,
      complete: !full && unreadable.length === 0,
      since: since.toISOString(),
      rules: ruleSet,
      updatedAt: new Date(now()).toISOString(),
    }
    await store.sync.setSyncState(key, MBOX_RESUME, JSON.stringify(point))
  }

  // Read and starred change at the source after import; mail saved in this run already holds them.
  if (!snapshot)
    await store.mail.setFlags(
      accountId,
      new Map([
        ...refreshed,
        ...[...labelsOf].flatMap(([id, { seen, flagged }]) =>
          seen === undefined && flagged === undefined
            ? []
            : [
                [
                  id,
                  { ...(seen === undefined ? {} : { read: seen }), ...(flagged === undefined ? {} : { flagged }) },
                ] as const,
              ],
        ),
      ]),
      startedAt,
    )

  const incomplete =
    capped || refused.size > 0 || (plan !== undefined && (plan.stopped !== null || plan.failed.size > 0))
  const complete = !full && !incomplete && unreadable.length === 0 && (plan?.unreadable.size ?? 0) === 0
  const bulk = new Map(
    listed.filter((item) => item.headers?.bulk).map((item) => [item.messageId, [bulkBox.externalId]]),
  )
  if (bulk.size) await store.mail.setMailboxes(accountId, [bulkBox], bulk, startedAt)
  if (!snapshot) await store.sync.setSyncState(key, "mail_folder_scope", scope)
  if (!snapshot) await store.mail.backfillSentAt(accountId, SENT_AT_BACKFILL_PER_RUN)
  await settleOwnMail(store, key, accountId, [...(sent ? [sent] : []), `label:${SENT_LABEL}`], {
    name: account.address,
    now: startedAt,
    configured: snapshot ? undefined : account.addresses,
  })
  await stopIfAborted()
  const indexed = await index?.(store, key)
  const coverage = {
    folders,
    since: since.toISOString(),
    until: new Date(startedAt).toISOString(),
    state: complete ? ("window" as const) : ("partial" as const),
    identity: account.mode === "imap" ? "message-id-or-uidvalidity-folder-uid" : "gmail-message-id",
  }
  // A refused folder says nothing of its mail, so the coverage an earlier run proved stays as it was.
  if (!snapshot && saveCoverage && refused.size === 0)
    await store.sync.setSyncState(key, "mail_coverage", JSON.stringify(coverage))
  const tagging = tagger.outcome()
  await settleRuleTags(store, accountId, rules, tagging)
  return {
    account: key.account,
    since: since.toISOString(),
    listed: listed.length,
    saved,
    alreadyStored,
    skipped: ruledOut,
    envelopes,
    deleted,
    complete,
    remaining: overMax,
    ...(indexed === undefined ? {} : { indexed }),
    coverage,
    ...(attachments.length ? { attachments } : {}),
    ...(unreadable.length ? { unreadable } : {}),
    ...(skipped === undefined ? {} : { deletionsSkipped: skipped }),
    ...(refused.size ? { refusedFolders: [...refused] } : {}),
    ...(searches.size > 0 ? { pass: resumed.size > 0 ? ("resumed" as const) : ("full" as const) } : {}),
    ...(tagging.reused.length ? { tagsReused: tagging.reused } : {}),
    ...(tagging.skipped.length ? { tagsSkipped: tagging.skipped } : {}),
  }
}
