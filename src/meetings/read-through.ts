import { CliError } from "@wirecat/cli-base"
import { evaluate, type Predicate, type QueryAst, timezoneOf, walkQuery } from "@wirecat/cli-base/query"
import type { Issue, Meta, Missing, NextStep } from "@wirecat/cli-base/standards"
import {
  type Backend,
  rangeOf,
  readsZone,
  type ServiceCapability,
  serviceCallsOf,
  windowOf,
} from "../search/service-query.js"
import { DETAILS_UNTRUSTED, type MeetingDetailsItem } from "./answers.js"
import { MEETING_QUERY, type MeetingItem, type MeetingOwner, managerMatches, meetingItem } from "./item.js"
import type { Meeting } from "./model.js"
import { saveSourceMeeting, sourceMeetingInput } from "./pull.js"
import { listPage, MeetingError, type MeetingList, meetingDetailsBody, meetingsList } from "./reads.js"
import { parseMeetingReference } from "./reference.js"
import type { FoundMeeting, FullMeeting, MeetingSource, MeetingTerm, MeetingWindow } from "./source.js"
import type { MeetingDetails, MeetingFilter, MeetingStore } from "./store.js"

/**
 * `meetings list` asks at most `calls` calls of `find`, each up to `pages` pages; past either the answer says it is not
 * complete. The same three calls as messages search.
 */
export const MEETING_SERVER_BOUNDS = { calls: 3, pages: 2 }

export type MeetingServerSkip =
  | "unsupported"
  | "offline"
  | "unreachable"
  | "not_signed_in"
  | "refused"
  | "rate_limited"
  | "failed"
  | "no_upcoming"

/** What asking the service did, as messages search's `server` says it. */
export interface MeetingServerReport {
  backend: "server" | "both"
  skipped: MeetingServerSkip | null
  calls: number
  returned: number
  /** Meetings the store did not hold before this read. */
  new: number
  /** Meetings the service returned that could not be kept, so the store's answer cannot have them. */
  failed: number
  complete: boolean
}

/**
 * Where a read may look and what stops it asking the service; `backend` as typed, so its absence means `both`.
 * `timezone` and `now` read the query's dates the same way on both sides: the service's window and the store's query.
 */
export interface MeetingServerAccess {
  backend?: Backend
  offline?: boolean
  now?: number
  timezone?: string
  /** The run's stop signal: handed to the service, and a stopped read never answers from the store instead. */
  signal?: AbortSignal
}

type FoundIn = NonNullable<MeetingItem["found_in"]>

interface ServerStep {
  report: MeetingServerReport
  /** Store meeting id → whether the store held it before the service returned it. */
  found: Map<number, Exclude<FoundIn, "archive">>
  /** What the service returned that the store does not hold; a read stores none of it. */
  unstored: FoundMeeting[]
  /** What a targeted sync kept, as `meetings sync` counts it. */
  kept: MeetingIngestion
  missing: Missing[]
  /** What the host's `meta` says of it: not complete when the service could not be read, cut at the call cap. */
  meta?: Partial<Meta>
}

// A source that has no live read, or no upcoming meetings, answers in full what it can: only a failed read is partial.
const ISSUES: Partial<Record<MeetingServerSkip, [Issue["code"], string]>> = {
  offline: ["permission_error", "meetings.server-offline"],
  unreachable: ["network_error", "meetings.server-unreachable"],
  not_signed_in: ["authentication_error", "meetings.server-signed-out"],
  refused: ["permission_error", "meetings.server-refused"],
  rate_limited: ["rate_limited", "meetings.server-rate-limited"],
  failed: ["provider_error", "meetings.server-failed"],
}
const metaOf = (reason: MeetingServerSkip, provider: string): Partial<Meta> | undefined => {
  const issue = ISSUES[reason]
  return issue && { complete: false, issues: [{ code: issue[0], reason: issue[1], source: provider }] }
}

const WHY: Record<MeetingServerSkip, (provider: string) => string> = {
  unsupported: (provider) => `${provider} cannot be asked for meetings here — the answer is the store's`,
  offline: () => "--offline: the service was not asked — the answer is the store's",
  unreachable: (provider) => `${provider} could not be reached — the answer is the store's`,
  not_signed_in: (provider) => `not signed in to ${provider} — the answer is the store's`,
  refused: (provider) => `${provider} refused the request — the answer is the store's`,
  rate_limited: (provider) => `${provider} asked to wait before more requests — the answer is the store's`,
  failed: (provider) => `${provider} could not be read — the answer is the store's`,
  no_upcoming: (provider) => `${provider} lists no meeting before it starts — upcoming ones are not in the answer`,
}

const reasonOf = (error: unknown): MeetingServerSkip => {
  const code = error instanceof CliError ? error.code : undefined
  if (code === "authentication_error") return "not_signed_in"
  if (code === "permission_error") return "refused"
  if (code === "network_error") return "unreachable"
  if (code === "rate_limited") return "rate_limited"
  return "failed"
}

/** `meetings sync` has no `--backend`: its refusal names what that command can do instead. */
type SyncFlag = "--query" | "--meeting"

const SYNC_UNSUPPORTED: Record<SyncFlag, string> = {
  "--query": "cannot find meetings by a query",
  "--meeting": "cannot read one meeting by its id",
}

const syncRefusal = (reason: MeetingServerSkip, provider: string, flag: SyncFlag) => {
  if (reason === "unsupported")
    return `meetings sync ${flag}: ${provider} ${SYNC_UNSUPPORTED[flag]}; meetings sync without ${flag} brings new meetings`
  return `meetings sync ${flag}: ${WHY[reason](provider).replace(/ — .*$/, "")}`
}

const refusal = (reason: MeetingServerSkip, provider: string, error?: unknown, sync?: SyncFlag): unknown =>
  error ??
  new CliError(
    "validation_error",
    sync
      ? syncRefusal(reason, provider, sync)
      : `--backend server: ${WHY[reason](provider).replace(/ — .*$/, "")}; use --backend archive or both`,
    { reason },
  )

interface Criteria {
  window: MeetingWindow
  terms: MeetingTerm[]
}

const within = (one: MeetingWindow, other: MeetingWindow): MeetingWindow | undefined => {
  const from = Math.max(one.from ?? -Infinity, other.from ?? -Infinity)
  const to = Math.min(one.to ?? Infinity, other.to ?? Infinity)
  if (from > to) return undefined
  return { ...(Number.isFinite(from) ? { from } : {}), ...(Number.isFinite(to) ? { to } : {}) }
}

/** Every `find` takes `started_at` as its window; the rest is what the source declared it reads. */
const findsOf = (
  source: MeetingSource & { finds: NonNullable<MeetingSource["finds"]> },
  zone: string,
  now: number,
): ServiceCapability<Predicate, Criteria> => ({
  fields: { ...source.finds.fields, started_at: ["term", "range"] },
  negatable: source.finds.negatable?.filter((field) => field !== "started_at") ?? [],
  maxCalls: MEETING_SERVER_BOUNDS.calls,
  all: { window: {}, terms: [] },
  leaf: (predicate, negated) =>
    predicate.field === "started_at"
      ? { window: windowOf(rangeOf(predicate, zone, now)), terms: [] }
      : { window: {}, terms: [{ predicate, negated }] },
  both: (one, other) => {
    const window = within(one.window, other.window)
    return window && { window, terms: [...one.terms, ...other.terms] }
  },
})

/** A window that reaches past `now`, an open end included: one a source without upcoming meetings cannot answer. */
const reachesFuture = ({ to }: MeetingWindow, now: number) => to === undefined || to > now

const storedByExternalId = async (
  store: MeetingStore,
  accountId: number,
  externalId: string,
): Promise<MeetingDetails | null> => {
  if (store.meetingByExternalId) return store.meetingByExternalId(accountId, externalId)
  const span = { start: 0, end: 0 }
  const query: QueryAst = {
    version: 1,
    language: "lucene-v1",
    root: { kind: "predicate", field: "provider_id", operator: "term", value: externalId, span },
  }
  const [row] = await store.meetings({ accountId, query, includeDeleted: true, limit: 1 })
  return row ? store.meeting(row.id) : null
}

const peopleKey = (people: readonly { email: string | null; displayName: string | null }[]) =>
  JSON.stringify(people.map(({ email, displayName }) => [email ?? "", displayName ?? ""]).sort())

/** Whether keeping what the service returned would change nothing the store holds, so nothing is written. */
const unchanged = (found: FoundMeeting, stored: MeetingDetails, accountId: number): boolean => {
  const participants = found.participants
  const input = sourceMeetingInput(
    found.meeting,
    accountId,
    participants === undefined ? undefined : (participants?.length ?? null),
    stored.meeting,
  )
  const row = stored.meeting
  return (
    row.deletedAt === null &&
    input.title === row.title &&
    input.description === row.description &&
    input.location === row.location &&
    input.joinUrl === row.joinUrl &&
    input.startedAt === row.startedAt &&
    input.endedAt === row.endedAt &&
    input.timezone === row.timezone &&
    JSON.stringify(input.metadata ?? null) === JSON.stringify(row.metadata ?? null) &&
    (input.series === undefined ||
      (input.series.externalId === stored.series?.externalId && input.series.title === stored.series.title)) &&
    (participants == null ||
      (row.participantsCount === participants.length && peopleKey(participants) === peopleKey(stored.participants)))
  )
}

const stepFor = (backend: Backend): ServerStep => ({
  report: {
    backend: backend === "server" ? "server" : "both",
    skipped: null,
    calls: 0,
    returned: 0,
    new: 0,
    failed: 0,
    complete: true,
  },
  found: new Map(),
  unstored: [],
  kept: { meetings: 0, participants: 0, transcriptRows: 0, summaries: 0, warnings: [] },
  missing: [],
})

/**
 * Keeps one meeting the service returned and records whether the store held it. What the record leaves empty keeps
 * the stored value; a list's record that changes nothing is not written (`fresh` is a `show`'s full read).
 */
const keep = async (
  source: MeetingSource,
  store: MeetingStore,
  accountId: number,
  now: number,
  step: ServerStep,
  found: FoundMeeting,
  parts: Parameters<typeof saveSourceMeeting>[3],
  fresh = false,
): Promise<MeetingDetails> => {
  const stored = await storedByExternalId(store, accountId, found.meeting.occurrence.id)
  const details =
    stored && !fresh && unchanged(found, stored, accountId)
      ? stored
      : await saveSourceMeeting(source, store, found.meeting, parts, {
          accountId,
          now,
          ...(stored ? { kept: stored.meeting } : {}),
        })
  step.found.set(details.meeting.id, stored ? "both" : "server")
  step.report.returned += 1
  if (!stored) step.report.new += 1
  step.kept.meetings += 1
  step.kept.participants += details.participants.length
  step.kept.transcriptRows += details.transcripts
    .filter(({ transcript }) => transcript.supersededAt === null)
    .reduce((sum, { rows }) => sum + rows.length, 0)
  step.kept.summaries += details.summaries.length
  return details
}

/** Records whether the store holds a meeting the service returned, writing nothing. */
const look = async (store: MeetingStore, accountId: number, step: ServerStep, found: FoundMeeting): Promise<void> => {
  const stored = await storedByExternalId(store, accountId, found.meeting.occurrence.id)
  if (stored) step.found.set(stored.meeting.id, "both")
  else {
    // Read as a sync would keep it, so a record the store would refuse is left out and counted, as before.
    sourceMeetingInput(found.meeting, accountId, null)
    step.unstored.push(found)
    step.report.new += 1
  }
  step.report.returned += 1
}

/**
 * Asks the service for the meetings a `meetings list` query may match, and with `keeping` keeps them: only
 * `meetings sync --query` keeps; a read writes nothing (owner's ruling, 2026-11-29; wirecat#928). The service gets only what it can filter (`serviceCallsOf`): a wider set, never a narrower one.
 * Without a typed `--backend server`, a service that cannot be asked leaves the store's answer and a `missing` line.
 */
export const askServerForList = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  accountId: number,
  query: QueryAst | undefined,
  access: MeetingServerAccess,
  keeping = false,
): Promise<ServerStep | undefined> => {
  const backend = access.backend ?? "both"
  if (backend === "archive") return undefined
  const step = stepFor(backend)
  const provider = source?.name ?? "the service"
  const skip = (reason: MeetingServerSkip, error?: unknown): ServerStep => {
    if (backend === "server") throw refusal(reason, provider, error, keeping ? "--query" : undefined)
    step.report.skipped = reason
    step.report.complete = false
    step.missing.push({ field: "server", why: WHY[reason](provider) })
    const meta = metaOf(reason, provider)
    if (meta) step.meta = meta
    return step
  }
  if (!source?.find || !source.finds) return skip("unsupported")
  if (access.offline) return skip("offline")
  const now = access.now ?? Date.now()
  const finds = source.finds
  const capability = findsOf({ ...source, finds }, timezoneOf(access.timezone), now)
  const { calls, complete } = query
    ? serviceCallsOf(query.root, capability)
    : { calls: [capability.all], complete: true }
  let capped = !complete
  let asked = calls
  if (finds.upcoming === false) {
    if (calls.some(({ window }) => reachesFuture(window, now)))
      step.missing.push({ field: "upcoming", why: WHY.no_upcoming(provider) })
    asked = calls.flatMap((call) => {
      const window = within(call.window, { to: now })
      return window ? [{ ...call, window }] : []
    })
    if (!asked.length) return skip("no_upcoming")
  }
  const seen = new Set<string>()
  let failure: unknown
  for (const call of asked) {
    let cursor: string | null = null
    for (let page = 0; page < MEETING_SERVER_BOUNDS.pages; page++) {
      access.signal?.throwIfAborted()
      step.report.calls += 1
      let answer: Awaited<ReturnType<NonNullable<MeetingSource["find"]>>>
      try {
        answer = await source.find(call.window, call.terms, cursor, access.signal)
      } catch (error) {
        access.signal?.throwIfAborted()
        return skip(reasonOf(error), error)
      }
      for (const found of answer.meetings) {
        access.signal?.throwIfAborted()
        if (seen.has(found.meeting.occurrence.id)) continue
        seen.add(found.meeting.occurrence.id)
        try {
          if (keeping) await keep(source, store, accountId, now, step, found, { participants: found.participants })
          else await look(store, accountId, step, found)
        } catch (error) {
          step.report.failed += 1
          failure ??= error
          if (keeping)
            step.kept.warnings.push({
              externalId: found.meeting.occurrence.id,
              message: error instanceof Error ? error.message : String(error),
            })
        }
      }
      cursor = answer.next
      if (cursor === null) break
      if (page === MEETING_SERVER_BOUNDS.pages - 1) capped = true
    }
  }
  const issues: Issue[] = []
  if (step.report.failed) {
    issues.push({
      code: failure instanceof CliError ? failure.code : "provider_error",
      reason: "meetings.server-failed",
      source: provider,
    })
    const why = failure instanceof Error ? `: ${failure.message}` : ""
    step.missing.push({
      field: "server",
      why: `${step.report.failed} meeting(s) ${provider} returned could not be kept${why} — the answer is without them`,
    })
  }
  if (capped) {
    issues.push({ code: "outcome_unknown", reason: "meetings.server-capped", source: provider })
    const { calls, returned } = step.report
    step.missing.push({
      field: "server",
      why:
        `${provider} was asked ${calls} time(s) and returned ${returned} meeting(s), not every one that may ` +
        "match — narrow the query by started_at",
    })
  }
  if (issues.length) {
    step.report.complete = false
    step.meta = { complete: false, issues }
  }
  return step
}

/** `meetings list` with the service asked first, as `--backend` says; the store's query and paging decide. */
export type MeetingListThrough = MeetingList & { server?: MeetingServerReport; meta?: Partial<Meta> }

/** As `listThrough`, with `meta.timezone` when the query read a date in a zone, as every store list says it. */
export const meetingsListThrough = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  filter: MeetingFilter & { accountId: number },
  access: MeetingServerAccess,
): Promise<MeetingListThrough> => {
  const listed = await listThrough(source, store, filter, access)
  if (!filter.query || !readsZone(filter.query, MEETING_TIMES)) return listed
  return { ...listed, meta: { ...listed.meta, timezone: timezoneOf(access.timezone) } }
}

const MEETING_TIMES = new Set(MEETING_QUERY.fields.filter(({ type }) => type === "time").map(({ name }) => name))

// What the store gives a meeting it keeps; a meeting read and not stored has none of them, so a query on them leaves it out.
const STORE_FIELDS = new Set(["id", "created_at", "updated_at"])

/** A meeting the service returned as `meetings list` shows one, minting no store id. */
const unstoredItem = (found: FoundMeeting, owner: MeetingOwner, now: number): MeetingItem => {
  const {
    series: _,
    participantsCount,
    ...input
  } = sourceMeetingInput(
    found.meeting,
    1,
    found.participants === undefined ? undefined : (found.participants?.length ?? null),
  )
  const row: Meeting = {
    ...input,
    id: 1,
    meetingSeriesId: null,
    eventId: null,
    participantsCount: participantsCount ?? null,
    createdAt: now,
    updatedAt: now,
  }
  return { ...meetingItem(row, owner), ref: null, id: null, found_in: "server" }
}

const managersOf = ({ participants }: FoundMeeting) =>
  (participants ?? []).filter(({ role }) => role === "manager").map(({ externalId }) => externalId)

const startOf = ({ started_at }: MeetingItem) => (started_at === null ? -Infinity : Date.parse(started_at))

const listThrough = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  filter: MeetingFilter & { accountId: number },
  access: MeetingServerAccess,
): Promise<MeetingListThrough> => {
  const now = access.now ?? Date.now()
  const zoned = { ...filter, timezone: timezoneOf(access.timezone), now }
  const step = await askServerForList(source, store, filter.accountId, filter.query, { ...access, now })
  if (!step) return meetingsList(store, zoned)
  const missing = [...step.missing]
  const owner = step.unstored.length ? await store.account(filter.accountId) : null
  const namesStore = filter.query ? walkQuery(filter.query.root).some(({ field }) => STORE_FIELDS.has(field)) : false
  if (owner && namesStore)
    missing.push({
      field: "server",
      why: `${step.unstored.length} meeting(s) found on the service are not stored, and id, created_at and updated_at are the store's — meetings sync --query stores them`,
    })
  const unstored =
    owner && !namesStore
      ? step.unstored
          .filter(
            (found) =>
              !filter.query ||
              evaluate(filter.query, MEETING_QUERY.fields, unstoredItem(found, owner, now), {
                zone: zoned.timezone,
                now,
                relation: (node) => managerMatches(node, managersOf(found)),
              }),
          )
          .map((found) => unstoredItem(found, owner, now))
          .sort((a, b) => startOf(b) - startOf(a))
      : []
  const extras = {
    server: step.report,
    ...(missing.length ? { missing } : {}),
    ...(step.meta ? { meta: step.meta } : {}),
  }
  const ids = [...step.found.keys()]
  const limit = filter.limit ?? 100
  const offset = filter.offset ?? 0
  const mark = (list: MeetingList) =>
    list.items.map((item) => ({ ...item, found_in: step.found.get(Number(item.id)) ?? ("archive" as const) }))
  if (!unstored.length) {
    if (access.backend === "server" && !ids.length)
      return { items: [], page: { mode: "page", limit, has_more: false }, ...extras }
    const list = await meetingsList(store, access.backend === "server" ? { ...zoned, ids } : zoned)
    return { ...list, items: mark(list), ...extras }
  }
  // Both lists run newest first, so the page is cut from the two merged; a meeting the store holds comes first on a tie.
  const heldList =
    access.backend === "server" && !ids.length
      ? undefined
      : await meetingsList(store, {
          ...zoned,
          ...(access.backend === "server" ? { ids } : {}),
          offset: 0,
          limit: offset + limit,
        })
  const held = heldList ? mark(heldList) : []
  const merged = [...held, ...unstored].sort((a, b) => startOf(b) - startOf(a))
  const items = merged.slice(offset, offset + limit)
  const hasMore = heldList?.page.has_more === true || merged.length > offset + limit
  return { ...listPage(items, { limit, offset, hasMore }), ...extras }
}

/** The query a `meetings list` without words stands for, so its step reaches the same meetings. */
const EVERY_MEETING = "started_at:[* TO *]"

/** The step that stores what a read showed from the service and did not store. */
export const meetingsSyncStep = (args: { query?: string; meeting?: string }, why: string): NextStep => ({
  kind: "command",
  step: "meetings.sync-found",
  command: "meetings sync",
  args: Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined && value !== "")),
  why,
  safe_to_auto_execute: false,
})

/** `meetings list`'s answer with the step that stores its unstored meetings, when it has any; `query` as typed. */
export const withListSyncStep = <T extends { items: MeetingItem[]; next?: NextStep[] }>(
  answer: T,
  query: string,
): T => {
  const waiting = answer.items.filter(({ found_in }) => found_in === "server").length
  if (!waiting) return answer
  return {
    ...answer,
    next: [
      meetingsSyncStep(
        // A plain `meetings sync` reads on from its position and may never reach what the list showed.
        { query: query.trim() || EVERY_MEETING },
        `${waiting} of these meetings are on the service, not stored; this stores them, and the list then shows them from the store`,
      ),
      ...(answer.next ?? []),
    ],
  }
}

/** What `meetings sync` answers: the meetings it kept and what came with them. */
export interface MeetingIngestion {
  meetings: number
  participants: number
  transcriptRows: number
  summaries: number
  warnings: { externalId: string; message: string }[]
}

/**
 * `meetings sync --query`: asks the service as `meetings list <query>` does and keeps what it returns, so the store's
 * list shows it, answered as `meetings sync` answers. The sync's saved position stays where it was.
 */
export const syncMeetingsList = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  accountId: number,
  query: QueryAst | undefined,
  access: Omit<MeetingServerAccess, "backend">,
): Promise<MeetingIngestion & { missing?: Missing[]; meta?: Partial<Meta> }> => {
  const step = await askServerForList(source, store, accountId, query, { ...access, backend: "server" }, true)
  if (!step) throw new Error("a server-only read always asks the service")
  return {
    ...step.kept,
    ...(step.missing.length ? { missing: step.missing } : {}),
    ...(step.meta ? { meta: step.meta } : {}),
  }
}

/** The account's stored meeting `meeting` names: its store number, its `meeting:` ref, or the service's id. */
const storedMeeting = async (
  store: MeetingStore,
  accountId: number,
  meeting: string,
): Promise<MeetingDetails | null> => {
  const text = meeting.trim()
  const own = (details: MeetingDetails | null) => (details?.meeting.accountId === accountId ? details : null)
  if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text))) {
    const byNumber = own(await store.meeting(Number(text)))
    if (byNumber) return byNumber
  }
  if (text.startsWith("meeting:")) {
    const reference = parseMeetingReference(text)
    if (reference.accountId !== accountId) throw new MeetingError("not_found", "meeting not found")
    return own(await store.meeting(reference.meetingId))
  }
  return store.meetingByExternalId ? own(await store.meetingByExternalId(accountId, text)) : null
}

export interface MeetingShowThrough {
  /** The stored meeting; absent when the service's read is shown unstored, as `item`. */
  details?: MeetingDetails
  /** A meeting the store does not hold, as the service read it, with nothing the store would number. */
  item?: MeetingDetailsItem
  foundIn?: FoundIn
  server?: MeetingServerReport
  missing?: Missing[]
  meta?: Partial<Meta>
  /** The service's id, when its read holds what the store does not: `meetings sync --meeting` stores it. */
  newer?: string
  /** What `meetings sync --meeting` kept. */
  kept?: MeetingIngestion
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/** `meetings show` of a meeting the store does not hold, as the service read it: no store number, ref or person. */
const unstoredDetails = (full: FullMeeting, owner: MeetingOwner, now: number): MeetingDetailsItem => {
  const item = unstoredItem(full, owner, now)
  return {
    ...item,
    untrusted: [...(item.untrusted ?? []), ...DETAILS_UNTRUSTED],
    event_id: null,
    series_id: null,
    series_title: full.meeting.series?.title ?? null,
    participants: (full.participants ?? []).map((one) => ({
      name: one.displayName,
      email: one.email,
      role: one.role,
      person: null,
      joined_at: iso(one.joinedAt),
      left_at: iso(one.leftAt),
      duration_ms: one.durationMs,
    })),
    transcripts: [],
    chat: [],
    summaries: [],
    attachments: [],
    documents: (full.documents ?? []).map((one) => ({
      file_id: one.fileId,
      role: one.role,
      title: one.title ?? null,
      document: null,
    })),
  }
}

/** Whether the service's read holds what the stored meeting lacks, so a sync would change it. */
const newerThan = (full: FullMeeting, stored: MeetingDetails, accountId: number) =>
  !unchanged(full, stored, accountId) ||
  (Boolean(full.transcript?.length) && !stored.transcripts.length) ||
  (Boolean(full.documents?.length) && !stored.documents?.length)

/**
 * `meetings show` (store number first, then `meeting:` ref, then the service's id), read again from the service with
 * its people, transcript and Drive documents as `--backend` says, and with `keeping` kept: only `meetings sync
 * --meeting` keeps. A read answers a stored meeting from the store and one the store lacks from the service's read.
 */
const showThrough = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  accountId: number,
  meeting: string,
  access: MeetingServerAccess,
  keeping: boolean,
): Promise<MeetingShowThrough> => {
  if (!meeting.trim()) throw new MeetingError("validation_error", "name a meeting")
  const stored = await storedMeeting(store, accountId, meeting)
  const backend = access.backend ?? "both"
  const notFound = () => new MeetingError("not_found", "meeting not found")
  if (backend === "archive") {
    if (!stored) throw notFound()
    return { details: stored }
  }
  const step = stepFor(backend)
  const provider = source?.name ?? "the service"
  const fromStore = (reason: MeetingServerSkip, error?: unknown): MeetingShowThrough => {
    if (backend === "server") throw refusal(reason, provider, error, keeping ? "--meeting" : undefined)
    if (!stored) throw error instanceof CliError && reason !== "failed" ? error : notFound()
    step.report.skipped = reason
    step.report.complete = false
    const meta = metaOf(reason, provider)
    return {
      details: stored,
      foundIn: "archive",
      server: step.report,
      missing: [{ field: "server", why: WHY[reason](provider) }],
      ...(meta ? { meta } : {}),
    }
  }
  const providerId = stored?.meeting.externalId ?? (meeting.trim().startsWith("meeting:") ? undefined : meeting.trim())
  if (providerId === undefined) throw notFound()
  if (!source?.get) return fromStore("unsupported")
  if (access.offline) return fromStore("offline")
  access.signal?.throwIfAborted()
  step.report.calls = 1
  let full: Awaited<ReturnType<NonNullable<MeetingSource["get"]>>>
  try {
    full = await source.get(providerId, access.signal)
  } catch (error) {
    access.signal?.throwIfAborted()
    return fromStore(reasonOf(error), error)
  }
  if (!full) {
    if (!stored || backend === "server") throw notFound()
    return { details: stored, foundIn: "archive", server: step.report }
  }
  const now = access.now ?? Date.now()
  if (!keeping) {
    step.report.returned = 1
    if (stored)
      return {
        details: stored,
        foundIn: "both",
        server: step.report,
        ...(newerThan(full, stored, accountId) ? { newer: providerId } : {}),
      }
    step.report.new = 1
    const owner = await store.account(accountId)
    if (!owner) throw new MeetingError("not_found", `meeting account ${accountId} is not in the store`)
    const lines = full.transcript?.length ?? 0
    return {
      item: unstoredDetails(full, owner, now),
      foundIn: "server",
      server: step.report,
      newer: providerId,
      ...(lines
        ? {
            missing: [
              {
                field: "transcripts",
                why: `${provider} has a transcript of ${lines} line(s); it is read once the meeting is stored — meetings sync --meeting ${providerId}`,
              },
            ],
          }
        : {}),
    }
  }
  // Read only to keep, as `pull` reads it: a call's recording is a file, and a plain `meetings show` downloads nothing.
  const occurrence = full.meeting.occurrence.id
  let files: Awaited<ReturnType<MeetingSource["files"]>> | undefined
  try {
    files = await source.files(occurrence)
  } catch (error) {
    access.signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : "could not be read"
    step.kept.warnings.push({ externalId: occurrence, message: `files: ${message}` })
  }
  const details = await keep(
    source,
    store,
    accountId,
    now,
    step,
    full,
    { participants: full.participants, transcript: full.transcript, documents: full.documents, files },
    true,
  )
  const fresh = (await store.meeting(details.meeting.id)) ?? details
  return {
    details: fresh,
    foundIn: step.found.get(details.meeting.id) ?? "server",
    server: step.report,
    kept: step.kept,
  }
}

/** `meetings show`, which writes nothing: see `showThrough`. */
export const meetingShowThrough = (
  source: MeetingSource | undefined,
  store: MeetingStore,
  accountId: number,
  meeting: string,
  access: MeetingServerAccess,
): Promise<MeetingShowThrough> => showThrough(source, store, accountId, meeting, access, false)

/** `meetings sync --meeting`: reads the meeting from the service as `meetings show` does, and keeps it. */
export const syncMeetingShow = async (
  source: MeetingSource | undefined,
  store: MeetingStore,
  accountId: number,
  meeting: string,
  access: Omit<MeetingServerAccess, "backend">,
): Promise<MeetingIngestion> => {
  const shown = await showThrough(source, store, accountId, meeting, { ...access, backend: "server" }, true)
  return shown.kept ?? stepFor("server").kept
}

/** `meetings show`'s answer, CLI and MCP alike: the item, what is missing, and the step that stores a newer read. */
export const meetingShowAnswer = async (
  store: MeetingStore,
  shown: MeetingShowThrough,
): Promise<{ item: MeetingDetailsItem; missing?: Missing[]; meta?: Partial<Meta>; next?: NextStep[] }> => {
  const item = shown.item ?? (await meetingDetailsBody(store, shown.details as MeetingDetails)).item
  return {
    item: shown.foundIn && !shown.item ? { ...item, found_in: shown.foundIn } : item,
    ...(shown.missing ? { missing: shown.missing } : {}),
    ...(shown.meta ? { meta: shown.meta } : {}),
    ...(shown.newer
      ? {
          next: [
            meetingsSyncStep(
              { meeting: shown.newer },
              shown.item
                ? "this meeting is on the service, not stored; this stores it with its people, transcript, documents and files"
                : "the service has a newer read of this meeting than the store; this stores it",
            ),
          ],
        }
      : {}),
  }
}
