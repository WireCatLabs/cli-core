import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { importEngine } from "../attachments/extract.js"
import { type Deadline, deadlineMargin } from "../background/budget.js"
import { fetchesAt, type Level, levelFor, type PermissionKey } from "../sends/permissions.js"
import {
  type Backend,
  DEFAULT_BACKEND,
  SERVER_BOUNDS,
  SERVER_SEARCH_KEY,
  type ServerSearched,
  type ServerSkip,
  type ServerStep,
  sourceKey,
} from "../services/server-search.js"
import type { AccountKey, MessageStore, StoredHit, ThreadSave } from "../store/index.js"
import { openStore } from "../store/store.js"
import { MAX_ATTACHMENT_CHARS, readAttachments } from "./attachments.js"
import { bulkBox } from "./bulk.js"
import { parsedEmail } from "./email-input.js"
import { factsOf } from "./facts.js"
import { mailHeadersOf } from "./headers.js"
import { ownAddresses, SENT_LABEL } from "./own.js"
import { parseMail } from "./parse.js"
import { PARTIAL } from "./partial.js"
import { storedMailRules } from "./rule-stored.js"
import { ruleTagger, settleRuleTags } from "./rule-tags.js"
import { decide, type MailRule, tagsOf } from "./rules.js"
import { type MailCriteria, mailCriteriaOf } from "./server-query.js"
import type { Listed, MailSource } from "./source.js"

/** What a run lets the server search do, read from the profile before anything is opened. */
export interface MailServerAccess {
  offline: boolean
  permissions: Readonly<Record<PermissionKey, Level>>
  defaults?: Readonly<Record<PermissionKey, Level>>
  /** @deprecated Ignored: the search writes nothing, so `<PREFIX>_READ_ONLY` no longer turns it off. */
  readOnly?: boolean
  /** The mailbox and the folders a search reads, closed after the search. */
  open: () => Promise<{ source: MailSource; folders: string[]; close?: () => Promise<void> }>
  /** This mailbox's own default for the time bound, for a server whose search is slow; `--server-time` wins. */
  timeMs?: number
}

export interface MailServerRequest {
  text: string
  exact?: boolean
  timezone?: string
  backend?: Backend
  timeMs?: number
  signal?: AbortSignal
  /** The command's deadline: the time bound ends before it, so the search answers in part instead of timing out. */
  deadline?: Deadline
}

const refusal: Record<Extract<ServerSkip, "unsupported" | "offline" | "not_allowed" | "no_words">, string> = {
  unsupported: "this mailbox's server cannot be searched — use --backend archive",
  offline: "--backend server needs the network — not with --offline",
  not_allowed: "the server search is not allowed by this profile",
  no_words: "--backend server needs words, people, a subject, a date or a state to send to the server",
}

const BOUND = Symbol("bound")

type Failure = ServerSearched["failed"][number]["reason"]

/** A call the server's own deadline cut short is the time bound's, as one cut by --server-time is. */
const failureOf = (error: unknown): Failure =>
  error instanceof CliError && error.code === "rate_limited"
    ? "rate_limited"
    : error instanceof CliError && error.code === "timeout"
      ? "time_or_abort_bound"
      : "search_failed"

/** The newest first: a server's UIDs grow as mail arrives in the folder. */
const newest = (uids: readonly string[], count: number) =>
  [...uids].sort((one, other) => Number(other) - Number(one)).slice(0, count)

/** What the server found, read and ruled on, before anything is written anywhere. */
interface Asked {
  report: ServerSearched
  sources: Map<string, "server" | "both">
  /** Each new find as its thread, with `accountId` still to be set by the store it goes to. */
  threads: { item: Listed; thread: Omit<ThreadSave, "accountId">; cut: boolean }[]
  rules: MailRule[]
  tags: Map<Listed, string[]>
}

/**
 * Asks the mailbox's server for candidates and reads the new ones, within the time bound, writing nothing. Each
 * source key is `sourceKey(thread, email)`. Mail a skip or envelope rule keeps out of the store is left out, as a
 * sync leaves it out. A reply after the time bound is dropped unread.
 */
const askMailServer = async (
  store: MessageStore,
  mailbox: AccountKey,
  access: MailServerAccess,
  request: MailServerRequest,
): Promise<Asked | ServerStep | undefined> => {
  const backend = request.backend ?? DEFAULT_BACKEND
  if (backend === "archive") return undefined
  const quiet = request.backend === undefined
  const asked = request.timeMs ?? access.timeMs ?? SERVER_BOUNDS.timeMs
  if (!Number.isSafeInteger(asked) || asked < 1 || asked > 60_000)
    throw new CliError("validation_error", "the server time takes a whole number of milliseconds from 1 to 60000")
  const { deadline } = request
  const timeMs = deadline
    ? Math.max(1, Math.min(asked, deadline.endsAt - Date.now() - deadlineMargin(deadline)))
    : asked
  const report: ServerSearched = { backend, skipped: null, calls: 0, returned: 0, new: 0, failed: [], complete: true }
  const sources = new Map<string, "server" | "both">()
  const skip = (reason: keyof typeof refusal): ServerStep | undefined => {
    if (quiet) return undefined
    if (backend === "server")
      throw new CliError(reason === "not_allowed" ? "permission_error" : "validation_error", refusal[reason], {
        reason,
      })
    return { report: { ...report, skipped: reason, complete: false }, sources }
  }
  if (access.offline) return skip("offline")
  // As tg's: `ask` gives the archive's answer, since nobody is asked before a search; `readonly` still reads the server.
  if (!fetchesAt(levelFor(access.permissions, SERVER_SEARCH_KEY, access.defaults).level)) return skip("not_allowed")
  const { branches, partial } = mailCriteriaOf(request.text, {
    ...(request.exact ? { exact: true } : {}),
    ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
  })
  if (!branches.length) return skip("no_words")
  if (partial) report.complete = false
  const pending = new Set<{ criteria: MailCriteria; folder: string }>()
  const listed: Listed[] = []
  const validities = new Map<Listed, string>()
  let open = true
  const fail = (call: { folder: string } | null, reason: Failure) => {
    report.complete = false
    report.failed.push({ chat: call?.folder ?? null, reason })
  }
  const accountId = await store.accounts.storedAccount(mailbox).then(
    ({ id }) => id,
    (error: unknown) => {
      if (error instanceof CliError && error.code === "not_found") return null
      throw error
    },
  )
  const own = await ownAddresses(store, mailbox)
  const fresh: Listed[] = []
  let rules: MailRule[] = []
  const ruled = new Map<Listed, { ruleId: number | null; tags: string[] }>()
  const threads: Asked["threads"] = []
  let opening: ReturnType<MailServerAccess["open"]> | undefined
  let openFailure: unknown
  let unsupported = false

  const controller = new AbortController()
  const stop = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal
  // Opening lists the folders, a call to the server, so it runs inside the time bound too.
  const run = async () => {
    opening = access.open()
    const { source, folders } = await opening.catch((error: unknown) => {
      openFailure = error
      throw error
    })
    const query = source.query?.bind(source)
    if (!query) {
      unsupported = true
      return
    }
    const asked = branches.flatMap((criteria) => folders.map((folder) => ({ criteria, folder })))
    if (asked.length > SERVER_BOUNDS.maxCalls) report.complete = false
    const calls = asked.slice(0, SERVER_BOUNDS.maxCalls)
    for (const call of calls) pending.add(call)
    await Promise.all(
      calls.map(async (call) => {
        report.calls += 1
        try {
          const found = await query(call.criteria, call.folder)
          const uids = newest(found.uids, SERVER_BOUNDS.perCall)
          if (uids.length < found.uids.length) report.complete = false
          const items = uids.length
            ? await source.list(new Date(0), call.folder, { headers: true, searched: { ...found, uids } })
            : []
          if (!open) return
          pending.delete(call)
          listed.push(...items)
          if (found.validity) for (const item of items) validities.set(item, found.validity as string)
        } catch (error) {
          if (!open) return
          pending.delete(call)
          fail(call, failureOf(error))
        }
      }),
    )
    if (!open) return
    const unique = [...new Map(listed.map((item) => [item.messageId, item])).values()]
    rules = await storedMailRules(store, { address: mailbox.account })
    const facts = await factsOf(unique, rules, (addresses) => store.mail.writtenTo(addresses))
    for (const item of unique) {
      const held = accountId !== null && (await store.mail.email(accountId, item.messageId)) !== null
      const rule = decide(rules, facts(item))
      if (!held && (rule?.action === "skip" || rule?.action === "envelope")) continue
      report.returned += 1
      sources.set(sourceKey(item.threadId, item.messageId), held ? "both" : "server")
      if (held) continue
      fresh.push(item)
      ruled.set(item, { ruleId: rule?.id ?? null, tags: tagsOf(rules, facts(item)) })
    }
    // A big message would hold the connection and the parser past the bound: its first bytes carry the text.
    const bytes = SERVER_BOUNDS.textBytes
    const raws = fresh.length && open ? await source.fetchRaw(fresh, { bytes }) : []
    // Parsing and reading attachments stay inside the bound: after it, nothing more is read or kept.
    const now = Date.now()
    for (const [index, item] of fresh.entries()) {
      if (!open) return
      const raw = raws[index]
      try {
        if (raw === undefined || raw instanceof Error) throw raw ?? new Error("not read")
        const cut = raw.byteLength >= bytes && (item.size === undefined || item.size > raw.byteLength)
        const mail = await parseMail(raw)
        // An attachment cut short is not the file: none is kept until the sync reads the whole message.
        const files = cut
          ? []
          : await readAttachments(
              mail,
              item.messageId,
              { loadEngine: importEngine, maxAttachmentChars: MAX_ATTACHMENT_CHARS, at: now, signal: stop },
              [],
            )
        if (!open) return
        const folder = item.folder as string
        const validity = validities.get(item)
        threads.push({
          item,
          cut,
          thread: {
            externalId: item.threadId,
            now,
            emails: [
              {
                ...parsedEmail(mail, item, mailHeadersOf(raw), own, item.labels?.includes(SENT_LABEL)),
                mailboxes: [
                  { externalId: folder, name: folder, kind: null },
                  ...(item.labels ?? []).map((name) => ({ externalId: `label:${name}`, name, kind: "label" })),
                  ...(item.headers?.bulk ? [bulkBox] : []),
                ],
                ...(validity === undefined
                  ? {}
                  : { locations: [{ folder, uidvalidity: validity, uid: Number(item.uid) }] }),
                ...(item.seen === undefined ? {} : { read: item.seen }),
                ...(item.flagged === undefined ? {} : { flagged: item.flagged }),
                ...(cut ? { metadata: { [PARTIAL]: { bytes: raw.byteLength } } } : {}),
                mailRuleId: ruled.get(item)?.ruleId ?? null,
                attachments: files,
              },
            ],
          },
        })
      } catch {
        sources.delete(sourceKey(item.threadId, item.messageId))
        report.complete = false
      }
    }
  }

  const timer = setTimeout(() => controller.abort(), timeMs)
  const bound = new Promise<typeof BOUND>((resolve) => {
    if (stop.aborted) resolve(BOUND)
    stop.addEventListener("abort", () => resolve(BOUND), { once: true })
  })
  let outcome: "done" | Failure | typeof BOUND
  try {
    outcome = await Promise.race([run().then(() => "done" as const, failureOf), bound])
  } finally {
    open = false
    clearTimeout(timer)
    // A late open is closed too, once it lands, so no connection outlives the answer.
    void opening?.then(
      (one) => one.close?.(),
      () => undefined,
    )
  }
  if (openFailure !== undefined && backend === "server") throw openFailure
  if (unsupported) return skip("unsupported")
  const ended = outcome === BOUND || outcome === "done" ? "time_or_abort_bound" : outcome
  for (const call of pending) fail(call, ended)
  if (outcome !== "done") {
    // What was found but not read in time is the archive's to answer: none of it is claimed as the server's.
    if (pending.size === 0) fail(null, ended)
    const kept = new Set(threads.map(({ item }) => item))
    for (const item of fresh) if (!kept.has(item)) sources.delete(sourceKey(item.threadId, item.messageId))
  }
  // The command's own deadline or a cancel ended it: its runner has answered, so nothing more is written.
  if (request.signal?.aborted) throw request.signal.reason
  report.new = threads.length
  const cutShort = threads.filter(({ cut }) => cut).length
  if (cutShort) {
    report.partial = cutShort
    report.complete = false
  }
  report.returned = sources.size
  const tags = new Map([...ruled].map(([item, { tags }]) => [item, tags]))
  return { report, sources, threads, rules, tags }
}

export interface MailServerFinds extends ServerStep {
  /** The server's finds the store does not hold that the strict query accepts. None of them is stored. */
  unstored: StoredHit[]
}

/**
 * Asks the mailbox's server and writes nothing: a search is a read (owner's ruling, 2026-11-29; wirecat#928). The
 * finds the store lacks are put in a scratch store, deleted before this returns, so `strict` runs the same strict
 * query over them that runs over the store; `sync --query` is what stores them.
 */
export const searchMailServer = async (
  store: MessageStore,
  mailbox: AccountKey,
  access: MailServerAccess,
  request: MailServerRequest,
  strict?: (scratch: MessageStore) => Promise<StoredHit[]>,
): Promise<MailServerFinds | undefined> => {
  const asked = await askMailServer(store, mailbox, access, request)
  if (!asked) return undefined
  if (!("threads" in asked) || !asked.threads.length || !strict) return { ...asked, unstored: [] }
  const folder = mkdtempSync(join(tmpdir(), "mail-server-finds-"))
  try {
    const scratch = await openStore({ path: join(folder, "finds.db"), warn: () => {} })
    try {
      const accountId = await scratch.accounts.saveAccount(mailbox, { name: mailbox.account })
      await scratch.mail.saveThreads(asked.threads.map(({ thread }) => ({ ...thread, accountId })))
      return { report: asked.report, sources: asked.sources, unstored: await strict(scratch) }
    } finally {
      await scratch.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * The targeted sync: asks the server as `searchMailServer` does and stores the new finds, so a strict query on the
 * store sees them. Nothing moves the sync's saved position or coverage; a find read from its first bytes is stored
 * partial and the next full sync reads it whole. Refuses what the search would only skip.
 */
export const syncMailServer = async (
  store: MessageStore,
  mailbox: AccountKey,
  access: MailServerAccess,
  request: Omit<MailServerRequest, "backend">,
): Promise<ServerStep> => {
  const asked = await askMailServer(store, mailbox, access, { ...request, backend: "server" })
  if (!asked) throw new Error("a server-only request always asks the server")
  if (!("threads" in asked)) return asked
  const accountId = await store.accounts.saveAccount(mailbox, { name: mailbox.account })
  if (asked.threads.length) await store.mail.saveThreads(asked.threads.map(({ thread }) => ({ ...thread, accountId })))
  // Sync never reads mail whose place it knows again, so a rule's tags go on here or never.
  const tagger = ruleTagger(store, mailbox)
  for (const { item } of asked.threads) {
    const tags = asked.tags.get(item) ?? []
    if (tags.length) await tagger.tag({ type: "message", chatId: item.threadId, messageId: item.messageId }, tags)
  }
  await settleRuleTags(store, accountId, asked.rules, tagger.outcome())
  return { report: asked.report, sources: asked.sources }
}
