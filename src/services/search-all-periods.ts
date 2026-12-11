import { CliError } from "@wirecat/cli-base"
import { parseLucene, type QueryNode } from "@wirecat/cli-base/query"
import { shownDay } from "../domain/moment.js"
import { providerNamed } from "../domain/providers.js"
import { PROFILE_PLACEHOLDER, storedProfilesFor } from "../domain/ref-summaries.js"
import { MESSAGE_PARSING } from "../search/lucene/types.js"
import type { Period } from "../search/question-period.js"
import { rangeOf, windowOf } from "../search/service-query.js"
import type { AccountKey, MessageStore } from "../store/store.js"

/** What one account searched holds, earliest to latest synced, against the period the query asked. @experimental */
export interface HeldSource {
  resource: "messages" | "mail"
  provider: string
  account: string
  /** ISO 8601 UTC; `null` when the account holds nothing. */
  earliest: string | null
  latest: string | null
  /** A messenger's: every chat a sync fetched only in part is held from here on, so an older period may be missing. */
  fullFrom: string | null
  /**
   * How the held period misses the asked one: it starts before what is held, after it, nothing is held, or the account
   * reaches back far enough but some chats a sync fetched only in part do not (`part`).
   */
  gap?: "before" | "after" | "empty" | "part"
  /**
   * The sync that fills the gap, in the tool that syncs the account. `<profile>` stays in it unless exactly one profile
   * ran on the account; `profiles` are the choices and `why` says why none was picked.
   */
  sync?: { command: string; profiles: string[]; why?: string }
}

/** @experimental */
export interface HeldPeriods {
  /** The query names a period, or nothing was found: the two cases where what the store holds changes the answer. */
  because: "period" | "nothing-found"
  /** The period asked, ISO 8601 UTC; an open side is `null`. */
  asked?: { from: string | null; to: string | null }
  /**
   * The accounts whose period can change this answer: on an empty answer every one that holds something, beside hits
   * only one the hits come from or `--source` named, with a gap. `meta.accounts` still names every account searched.
   */
  sources: HeldSource[]
}

/**
 * The period the question's own words name ("май 2023", "last week"), its first and last local day. It only moves hits
 * inside it up, so an answer can offer the `date:` window that keeps to it. @experimental
 */
export interface PeriodRead {
  named: string[]
  from: string
  to: string
}

/** The period read from the words; none when the query gives its own `date:`, which already keeps to one. */
export const periodRead = (period: Period | undefined, text: string, zone: string): { period?: PeriodRead } => {
  if (!period?.named?.length || /(?:^|[\s(])date:/iu.test(text)) return {}
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone })
  return { period: { named: period.named, from: day.format(period.from), to: day.format(period.to - 1) } }
}

interface Asked {
  from?: number
  to?: number
  /** The period is in the query's own `date:`, which `mail sync --query` sends to the server too. */
  inQuery: boolean
}

/**
 * The `date:` every hit must match, intersected; `undefined` when the query has none, `null` when one is under OR or
 * NOT, so no single period holds for every hit.
 */
const datesAsked = (text: string, zone: string, now: number): Asked | null | undefined => {
  let root: QueryNode
  try {
    root = parseLucene(text, MESSAGE_PARSING).root
  } catch (error) {
    if (error instanceof CliError) return undefined
    throw error
  }
  const required: Extract<QueryNode, { kind: "predicate" }>[] = []
  let loose = false
  const visit = (node: QueryNode, must: boolean) => {
    if (node.kind === "predicate") {
      if (node.field === "date" && must) required.push(node)
      else if (node.field === "date") loose = true
      return
    }
    for (const clause of node.clauses) visit(clause.node, must && clause.occur === "must")
  }
  visit(root, true)
  if (loose) return null
  if (!required.length) return undefined
  const asked: Asked = { inQuery: true }
  for (const node of required) {
    const { from, to } = windowOf(rangeOf(node, zone, now))
    if (from !== undefined) asked.from = Math.max(asked.from ?? from, from)
    if (to !== undefined) asked.to = Math.min(asked.to ?? to, to)
  }
  return asked
}

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

const isoOf = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString())

/** The local date a sync's `--since-time` starts at: it reads a date alone as local midnight. */
const dayIn = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms)

const gapOf = (held: Pick<HeldSource, "earliest" | "latest" | "fullFrom">, asked: Asked | undefined) => {
  if (held.earliest === null || held.latest === null) return "empty" as const
  if (asked === undefined) return undefined
  const earliest = Date.parse(held.earliest)
  if (asked.from !== undefined ? asked.from < earliest : asked.to !== undefined && asked.to <= earliest)
    return "before" as const
  // `fullFrom` is the latest start of any chat held in part: one chat added last week says nothing of the account.
  if (asked.from !== undefined && asked.from < Date.parse(held.fullFrom ?? held.earliest)) return "part" as const
  // Words name when a thing happens, and people write about a flight or a meeting before it: only `date:` is the time
  // the records were written, so only it says the store is behind.
  if (asked.inQuery && asked.from !== undefined && asked.from > Date.parse(held.latest)) return "after" as const
  return undefined
}

/** The words after the tool and the profile; `undefined` when no sync flag reaches the gap. */
const syncWords = (
  source: HeldSource,
  asked: Asked | undefined,
  { text, zone, chat }: { text: string; zone: string; chat?: string },
): string | undefined => {
  const start =
    source.gap === "after" && source.latest !== null
      ? Date.parse(source.latest)
      : source.gap === "before" || source.gap === "part" || source.gap === "empty"
        ? asked?.from
        : undefined
  const since = start === undefined ? undefined : `--since-time ${dayIn(start, zone)}`
  if (source.resource === "mail") {
    // The mail server reads the query's `date:` as its own window, so a period in the query fetches only what matches.
    if (asked?.inQuery && source.gap !== "after") return `sync --query ${shellQuoted(text)}`
    if (since) return `sync ${since}`
    return source.gap === "empty" ? "sync" : undefined
  }
  if (chat !== undefined) return since ? `messages sync ${shellQuoted(chat)} ${since}` : undefined
  if (since) return `messages sync --all ${since}`
  return source.gap === "empty" ? "messages sync --all" : undefined
}

/**
 * What each messenger and mail account searched holds, when it changes the answer: the query names a period, or
 * nothing was found. A gap gets the sync that fills it, in the account's own tool. Read off the time indexes, so it
 * costs a few index reads per chat, and only in those two cases.
 */
export const heldPeriodsOf = async (
  store: MessageStore,
  {
    text,
    zone,
    now,
    period,
    accounts,
    found,
    shown,
    chat,
    hitFrom = [],
    targeted = false,
  }: {
    text: string
    zone: string
    now: number
    /** The period a question names in words ("in March"), read only when nothing was found and the query has no `date:`. */
    period: Period | undefined
    accounts: readonly { resource: string; provider: string; account: string }[]
    /** Hits found by words or title: meaning ranks every record, so its neighbours prove nothing is held. */
    found: number
    /** Every hit on the page, meaning's too: with any, only a gap is worth a line. */
    shown: number
    /** The one chat the messages were searched in, as `search messages` resolved it. */
    chat?: { provider: string; account: string; chatId: string }
    /** The accounts the page's hits come from. */
    hitFrom?: readonly { provider: string; account: string }[]
    /** `--source` chose the accounts: each one searched is asked about, an empty one too. */
    targeted?: boolean
  },
): Promise<HeldPeriods | undefined> => {
  const dates = datesAsked(text, zone, now)
  if (dates === null && shown > 0) return undefined
  // A period named in words is often when the thing happens, not when it was written ("my flight on 2 November"), so
  // only an empty answer reads it as the time of the records.
  const worded =
    found === 0 && period !== undefined ? { from: period.from, to: period.to - 1, inQuery: false } : undefined
  const asked: Asked | undefined = dates === null ? undefined : (dates ?? worded)
  if (asked === undefined && shown > 0) return undefined
  const read = [
    ...new Map(
      accounts.flatMap(({ resource, provider, account }) =>
        resource === "messages" || resource === "mail"
          ? [[`${resource}\u0000${provider}\u0000${account}`, { resource, provider, account }] as const]
          : [],
      ),
    ).values(),
  ]
  if (!read.length) return undefined
  const profilesFor = storedProfilesFor(await store.accounts.profiles())
  const sources: HeldSource[] = []
  for (const { resource, provider, account } of read) {
    const key: AccountKey = { provider, account }
    const own = chat && chat.provider === provider && chat.account === account ? chat.chatId : undefined
    const held = await store.sync.heldPeriod(key, resource === "mail" ? { mail: true } : own ? { chatId: own } : {})
    const gap = gapOf(held, asked)
    const source: HeldSource = { resource, provider, account, ...held, ...(gap ? { gap } : {}) }
    const words = gap ? syncWords(source, asked, { text, zone, ...(own ? { chat: own } : {}) }) : undefined
    const tool = providerNamed(provider)?.command
    if (words && tool) {
      const named = profilesFor(provider, account)
      source.sync =
        "profile" in named
          ? { command: `${tool} ${named.profile} ${words}`, profiles: [named.profile] }
          : { command: `${tool} ${PROFILE_PLACEHOLDER} ${words}`, profiles: named.profiles, why: named.why }
    }
    sources.push(source)
  }
  const hits = new Set(hitFrom.map(({ provider, account }) => `${provider}\u0000${account}`))
  const asks = targeted || chat !== undefined
  // Beside hits, only a gap that can hide one counts: a chat held in part or an account never synced is on every query.
  // Meaning's neighbours alone are no hit: the words were found nowhere, so what each account holds is the answer.
  const kept = sources.filter(({ gap, provider, account }) =>
    found === 0
      ? gap !== "empty" || asks
      : gap !== undefined &&
        (asks || ((gap === "before" || gap === "after") && hits.has(`${provider}\u0000${account}`))),
  )
  if (!kept.length) return undefined
  return {
    because: asked === undefined ? "nothing-found" : "period",
    ...(asked === undefined ? {} : { asked: { from: isoOf(asked.from), to: isoOf(asked.to) } }),
    sources: kept,
  }
}

const day = (at: string | null) => (at ? shownDay(at) : "no date")

const GAPS = {
  before: "the period asked starts before what it holds",
  after: "the period asked starts after the newest it holds",
  empty: "it holds nothing yet",
  part: "some of them may miss the start of the period asked",
} as const

/**
 * Each account as one sentence: what it holds and, on a gap, the command that fills it. `missing` and the notes of
 * `search all` say the same, so an agent and a person read one thing. @experimental
 */
export const heldPeriodLines = (periods: HeldPeriods | undefined): string[] =>
  (periods?.sources ?? []).map((source) => {
    const name = `${source.provider}:${source.account}`
    const what = source.resource === "mail" ? "mail" : "messages"
    const held =
      source.earliest === null
        ? `${name} holds no ${what}`
        : `${name} holds ${what} from ${day(source.earliest)} to ${day(source.latest)}` +
          ((source.gap === undefined || source.gap === "part") &&
          source.fullFrom !== null &&
          source.fullFrom !== source.earliest
            ? `, chats synced in part only from ${day(source.fullFrom)}`
            : "")
    if (!source.gap) return held
    const fill = source.sync
      ? `; \`${source.sync.command}\` fills it${source.sync.why ? ` (${source.sync.why})` : ""}, a download the owner approves`
      : ""
    return `${held}: ${GAPS[source.gap]}${fill}`
  })
