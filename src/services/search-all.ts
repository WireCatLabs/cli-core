import { CliError, type ErrorCode } from "@wirecat/cli-base"
import { parseLucene, type QueryNode, timezoneOf, walkQuery } from "@wirecat/cli-base/query"
import { crmViewerOf } from "../crm/index.js"
import { type HitFile, hitFiles } from "../domain/attachments.js"
import type { DealKind } from "../domain/deals.js"
import { parseLocator } from "../domain/locator.js"
import { type MailFields, senderIsBot, senderIsMe } from "../domain/models.js"
import { holdsKind, INTERNAL_NOTES, isDocumentAccountProvider } from "../domain/providers.js"
import { runEmbedders, type WarmEmbedders } from "../embeddings/embed.js"
import { skipsMeaning } from "../embeddings/engine.js"
import { chosenTextModel } from "../embeddings/models.js"
import type { MessengerTraits } from "../ports/traits.js"
import { entriesOfList, fitting, type ListedAccount, listedHolds } from "../search/account-list.js"
import { RRF_K } from "../search/fusion.js"
import { plainQuery } from "../search/lucene/plain.js"
import { laneTimeLimit, MESSAGE_PARSING } from "../search/lucene/types.js"
import { questionPeriod } from "../search/question-period.js"
import { planQuestion, questionLookup, questionText } from "../search/question-plan.js"
import { START_LETTERS } from "../search/stem.js"
import type { NotIndexed } from "../store/search-index.js"
import type {
  AccountKey,
  BusinessKind,
  BusinessSource,
  CopyViewer,
  MessageStore,
  StoredAccount,
} from "../store/store.js"
import { nearestCrmActivities } from "./crm-meaning.js"
import { calendarAccounts, searchEvents } from "./events-search.js"
import { excerpt, WHOLE_HIT_CHARS } from "./excerpt.js"
import type { FoundMessage, SearchFound, SearchQuery } from "./messages.js"
import { MAX_SEARCH_OFFSET, searchStore } from "./messages-archive-search.js"
import { filterPks, type MeaningLane, type MeaningSkipped, nearEligible } from "./messages-discovery.js"
import type { SearchCoverage, SearchReads } from "./messages-search.js"
import { importAccounts, notesScopeOf, searchNotes } from "./notes-search.js"
import { searchBusiness } from "./search-all-business.js"
import { type CodeHitKind, codeLane } from "./search-all-code.js"
import {
  type MeetingAccountCoverage,
  type MeetingSearchItem,
  meetingLane,
  withMeetingDocuments,
} from "./search-all-meetings.js"
import { newerFirst } from "./search-all-newer.js"
import { eventBelow, OWN_HITS, ownLane, pageOf, withDirections, withOwnSlots } from "./search-all-page.js"
import { type HeldPeriods, heldPeriodsOf, type PeriodRead, periodRead } from "./search-all-periods.js"
import {
  type Named,
  PERSON_HITS,
  type PersonChat,
  type PersonMail,
  peopleNamed,
  personChats,
  personMail,
} from "./search-all-person.js"
import {
  contentWords,
  FAIR_DEPTH,
  fusedLane,
  insidePeriodFirst,
  meaningWordsOf,
  oneList,
  PERIOD_DEPTH,
  QUICK_WORDS_ONLY,
  RECORD_WORDS_ONLY,
  strictWords,
  titleWords,
  WORDS_ONLY,
} from "./search-all-rank.js"
import { isRecordLane, RECORD_LANES, type RecordLane, searchRecordLane } from "./search-all-records.js"
import { type MessagesRerank, messagesReranking, type RerankLane } from "./search-all-rerank.js"
import { trackerLane } from "./search-all-tracker.js"
import { HARDER_CANDIDATES, type HarderOptions, type HarderResult, reorderHarder } from "./search-harder.js"
import { listContextOf } from "./search-kind.js"
import { type LaterItem, withLater } from "./search-later.js"
import type { Backend, ServerOptions, ServerSearched } from "./server-search.js"

export { ALSO_TITLE_WORDS, eventBelow } from "./search-all-page.js"
export { titleWords } from "./search-all-rank.js"

/** How many of the newest messages, and of the newest mails, a 1–2 letter quick search reads. */
export const QUICK_NEWEST_ROWS = 2_000

export const RESOURCES_SEARCHED = [
  "messages",
  "mail",
  "notes",
  "events",
  "crm",
  "business",
  "meetings",
  "tracker",
  "code",
  ...RECORD_LANES,
] as const
export type SearchedResource = (typeof RESOURCES_SEARCHED)[number]

/** One hit of `search all`: a stored record, or a passage of a meeting. */
export type SearchAllItem = SearchAllRecordItem | MeetingSearchItem

export interface SearchAllRecordItem {
  kind:
    | "message"
    | "mail"
    | "note"
    | "document"
    | "event"
    | "call"
    | "deal"
    | "lead"
    | "crm_file"
    | TrackerHitKind
    | CodeHitKind
    | BusinessKind
    | "person"
    | "tag"
    | "topic"
    | "own_project"
    | "organization"
    | "memory"
    | "post"
    | "task"
  /**
   * `msg:…` for a message or a mail, `note:…`, `event:…`, `deal:…`, `lead:…`, `crmfile:<file id>` for a downloaded CRM
   * file, `tracker:<provider>/<account>/<kind>/<id>` for an issue, a project or a comment, or a business ref: `invoice:…`.
   */
  ref: string
  provider: string
  /** The account it was found in; a note's folder id, or `internal` for a note written in memo. */
  account: string
  /** The chat, the mail thread's subject, the note's or the event's title. */
  url?: string
  title: string | null
  /** Null for a tag, a topic or a project, which have no date of their own, and a person never in touch. */
  timestamp: string | null
  /**
   * An excerpt around the match: about 240 characters of a message or mail; a note's matching line, with the lines
   * after it when that line is short.
   */
  text: string
  /**
   * Who it is from: a message's or mail's writer, a call's other side, an event's organizer, an issue's assignee or
   * creator, a comment's author. `ref` is the `person:` reference where the store has one. A note has none.
   */
  from?: { name: string | null; ref: string | null }
  /** A message's, mail's, call's or event's: whether that person is the owner. */
  senderIsMe?: boolean
  senderIsBot?: true
  /** A message in a private chat: `me → <the other side>` or `<the other side> → me`. */
  direction?: string
  /** A mail's people, labels and thread, as `search mail` gives them. */
  email?: MailFields
  /** A message's or a mail's files, as `search messages` names them. */
  attachments?: HitFile[]
  /** A tracker hit that more than one sign-in holds: every account it was found in, `account` first. */
  accounts?: string[]
  /** Which search found it: words, meaning or both; a deal or a lead by `title`, or `words` of its company or contacts. */
  foundBy: ("title" | "words" | "meaning")[]
  /** A message's, where the messenger's server was asked, as `search messages` gives it. */
  source?: FoundMessage["source"]
  /** A deal's or a lead's: `corrected` when it matched only once a misspelt query word was corrected. */
  match?: "corrected"
  /** For a `corrected` hit, the stored words each corrected query word became. */
  corrections?: { from: string; to: string[] }[]
  /** A business hit's: whether the owner confirmed it, or it waits for him. */
  review?: "proposed" | "confirmed"
  /** A business hit's source record, when an import made it. */
  sourceRecord?: BusinessSource
  /** A document's: the meeting it is the transcript, recording or notes of (`meeting:<account>/<meeting>`). */
  meeting?: string
  /**
   * Unless `later` is false or the search is `quick`, on one of the page's first 20 hits: records written after it
   * that may change or answer what it says.
   */
  later?: LaterItem[]
}

/** One account a search read, by the kind it was read for: the shape memo's `search all` answers too. */
export interface SearchedAccount {
  resource: string
  provider: string
  account: string
}

/** A resource not read, or a `--source` entry naming no account the search reads. */
/**
 * `reason` is the sentence for a person; `code` and `why` (a dotted reason such as `query.unknown-value`) are for a
 * program, and `token` is the part of the query the source refused, when the refusal points at one.
 */
export type Skipped<R extends string> = { code: ErrorCode; reason: string; why?: string; token?: string } & (
  | { resource: R; source?: undefined }
  | { source: string; resource?: undefined }
)

export interface SearchAllFound {
  query: string
  items: SearchAllItem[]
  hasMore: boolean
  /** Where the next page starts, as `offset`; absent on the last page. */
  nextOffset?: number
  searched: SearchedResource[]
  /** Every account read, kind by kind. */
  accounts: SearchedAccount[]
  /** A resource the query could not be asked of, and why: a field it lacks, or nothing stored yet. */
  skipped: Skipped<SearchedResource>[]
  /** How the notes were searched, when they were. */
  notes?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How calendar events were searched, when they were. */
  events?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How memories, and content posts and pages, were searched, when they were. */
  memories?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  posts?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How the owner's tasks were searched, when they were; `tasks` is left to callers that list tasks beside hits. */
  taskLane?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How people were searched, when they were; `people` is left to callers that list people beside hits. */
  personLane?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How payments and bank statement lines were searched, when they were; other business rows by words only. */
  business?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How issues, projects and comments were searched, when they were; never by meaning with `exact`. */
  tracker?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** How pull requests, reviews, comments and releases were searched, when they were: by words only so far. */
  code?: { by: "words"; meaningSkipped?: string }
  /** How deals and leads were searched, when they were: by meaning too through their activities' vectors. */
  crm?: {
    by: "words" | "words and meaning"
    meaningSkipped?: string
    /** No model, or no activity embedded yet: the CRM's `sync` builds the vectors. */
    needsVectors?: true
  }
  /** How the messages were searched, when they were; never by meaning with `exact` or the server alone. */
  messages?: { by: "words" | "words and meaning"; meaningSkipped?: MeaningSkipped }
  /** Whether the reranker reordered the first messages, or why not; absent when it was off or not asked. */
  messagesRerank?: MessagesRerank
  /** How the mail was searched, when it was; never by meaning with `exact`. */
  mail?: { by: "words" | "words and meaning"; meaningSkipped?: MeaningSkipped }
  /** The messenger's server step for messages, as `search messages` reports it. */
  server?: ServerSearched
  /** What the store held of the chats the messages were searched in; absent when messages were not searched. */
  coverage?: SearchCoverage
  /** When nothing was found by all the words: the words that alone find nothing in `searched` either. */
  unmatched?: string[]
  /** What each meeting account read could answer; absent when no meeting account was read. */
  meetings?: MeetingAccountCoverage[]
  /** What `harder` did, when it was asked: reordered, or kept the plain order and why. */
  harder?: HarderResult
  /**
   * Rows synced since the store's last index upkeep, which this search could not find by their words yet, by kind; a
   * search never builds an index. `command` builds them; `serve` and `commands --serve` do it when idle.
   */
  notIndexed?: { rows: number; by: NotIndexed; command: string }
  /**
   * What each messenger and mail account searched holds, earliest to latest, when the query names a period or nothing
   * was found; a gap names the sync that fills it. Never under `quick`.
   */
  periods?: HeldPeriods
  period?: PeriodRead
  /** On a full first page: the first event whose title holds the query's words but ranked below the page. */
  also?: SearchAllRecordItem
}

export interface SearchAllRequest {
  text: string
  limit: number
  /** Skip this many of the merged hits: the `nextOffset` of the page before. */
  offset?: number
  only?: readonly SearchedResource[]
  exact?: boolean
  /**
   * For typing as you go (`--quick`, WireCat Desktop's quick search): the words and the words they begin, title pieces
   * from 3 letters, no meaning, reranker, question reading or typo and garbled-speech lookups. A 1–2 letter query reads
   * only the newest rows of each kind. With `exact`, the words as written only.
   */
  quick?: boolean
  /** `false` (`--no-rerank`): keep the messages in the order words and meaning gave them. */
  rerank?: boolean
  timezone?: string
  /** The clock a question's "last week" or "in March" is read on; absent, the time of the call. */
  now?: number
  /** For messages only; mail, notes, events and CRM copies are always the local store's. */
  backend?: Backend
  server?: ServerOptions
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** The run's deadline: a word lane that starts near it gets only the time left (`laneTimeLimit`). */
  deadline?: { endsAt: number }
  /** The accounts `--source` chose, per kind; a kind left out reads every account of its own. */
  scope?: Partial<Record<SearchedResource, AccountKey[]>>
  /**
   * `--source` as typed: each kind reads the accounts the list names of it, and a kind it names none of is skipped.
   * It replaces `scope`.
   */
  source?: string
  /** The scopes whose meeting accounts are read; absent, the scope of the caller's stored account only. */
  meetingScopes?: readonly StoredAccount["scope"][]
  /**
   * The caller named meetings (`--only meetings`), so none to read is a skip that makes the answer incomplete; else
   * a store with no meeting account says nothing about them, as one with no calendar says nothing of events.
   */
  meetingsAsked?: boolean
  /**
   * The lanes the caller named (`--only`), when `only` is filled for another reason too (a profile's denied lanes).
   * Absent, `only` is what was named. A lane that reads words alone and is not named says nothing of a query of fields
   * alone (`date:[…]`).
   */
  named?: readonly SearchedResource[]
  /** The CRM kinds `crm` reads; absent, deals and leads. */
  crmKinds?: readonly DealKind[]
  /** The CRM accounts' copies a CRM CLI's profile may read only part of, each by its own rule. */
  crmViewers?: CopyViewer[]
  /** `crm` also reads the text of downloaded CRM files under the same viewers; false when the profile denies it. */
  crmFiles?: boolean
  /**
   * `crm` also finds deals and leads by the words and the meaning of their activities' text, shown in the hit; false
   * when the profile denies reading activities.
   */
  crmActivities?: boolean
  /**
   * Search harder: a hosted model reorders the first 30 hits, only with the owner's consent and a key. Absent, nothing
   * is read of the consent or the key and nothing is sent.
   */
  harder?: HarderOptions
  /** False leaves out what each account holds: the word-by-word lookups of a search that found nothing. */
  periods?: false
  /**
   * Each of the page's first 20 hits gets the records written after it that may correct or answer it: a rebooking, a
   * cancellation, the reply a few messages on. On unless false; never under `quick`.
   */
  later?: boolean
  /** Set when the caller's limit is the default: the page holds at least `DEFAULT_PAGE_HITS`, in rank order. */
  defaultPage?: boolean
  /** False leaves out the owner's own messages that a first page gets slots for. */
  own?: false
}

const refusal = (error: CliError, text: string): { why?: string; token?: string } => {
  const { reason, span } = (error.details ?? {}) as { reason?: unknown; span?: { start?: unknown; end?: unknown } }
  const why = typeof reason === "string" ? reason : undefined
  const token =
    span && Number.isInteger(span.start) && Number.isInteger(span.end)
      ? text.slice(span.start as number, span.end as number).trim()
      : ""
  return { ...(why ? { why } : {}), ...(token ? { token } : {}) }
}

/**
 * A query a resource cannot answer is skipped with its reason, never a failure of the whole search; so is a lane that
 * ran out of time, as a slow disk can make people or messages do.
 */
const skippable = (error: unknown): error is CliError =>
  skipsMeaning(error) ||
  (error instanceof CliError && (error.code === "validation_error" || error.details?.reason === "query.time-limit"))

export type SearchAllMessenger = Partial<Pick<MessengerTraits, "savedChatId" | "app">> & {
  /**
   * The tool named in a model-download hint, when it is not `app.command`: memo passes tg's identity for `group:`
   * lists but has no `models` command. `null` names the tools that have one.
   */
  hintCommand?: string | null
}

/**
 * The filters the meaning hits must pass, or `undefined` when they cannot be followed: a NOT anywhere (meaning would
 * bring the excluded back), or a filter under OR or in a group, which the plain list of filters would turn into AND.
 */
const filtersBeside = (text: string): string | undefined => {
  const { root } = parseLucene(text, MESSAGE_PARSING)
  const followable = (node: QueryNode, required: boolean): boolean =>
    node.kind === "boolean"
      ? node.clauses.every(({ node: inner, occur }) => occur !== "must_not" && followable(inner, false))
      : node.kind === "predicate" && (required || node.field === "text" || node.field === "exact")
  const top = root.kind === "boolean" ? root.clauses : [{ node: root, occur: "must" as const }]
  return top.every(({ node, occur }) => occur !== "must_not" && followable(node, occur === "must"))
    ? planQuestion(text).scope
    : undefined
}

/** The lanes that read a record by its words alone: a query of fields alone is nothing they could answer. */
const WORDS_LANES: ReadonlySet<SearchedResource> = new Set(["crm", "business", "code", ...RECORD_LANES])

const holdsWords = (text: string) => {
  try {
    return walkQuery(parseLucene(text, MESSAGE_PARSING).root).some(({ field }) => field === "text" || field === "exact")
  } catch (error) {
    if (error instanceof CliError) return true
    throw error
  }
}

/** Whether a lane's skip is told, for a query of fields alone: a words-only lane's refusal only when it was named. */
const told =
  (named: readonly SearchedResource[]) =>
  ({ resource, code }: Skipped<SearchedResource>) =>
    resource === undefined || code !== "validation_error" || !WORDS_LANES.has(resource) || named.includes(resource)

const accountKeyOf = ({ provider, account }: AccountKey) => `${provider}\u0000${account}`

/** `--source` as the accounts each kind reads; a kind it names no account of is skipped, not read in full. */
const sourceScope = async (
  store: MessageStore,
  account: AccountKey,
  source: string,
  asked: readonly SearchedResource[],
  messenger: SearchAllMessenger,
) => {
  const context = await listContextOf(store, account, messenger.app)
  const entries = entriesOfList(source, context)
  // Any provider's import may write business data, so its accounts are the ones that hold some, whatever their kind.
  const imported = asked.includes("business")
    ? new Set((await store.business.accounts()).map(accountKeyOf))
    : new Set<string>()
  const holdsBusiness = (one: AccountKey) => imported.has(accountKeyOf(one))
  // An import's account holds documents under its own key, and the notes lane reads them.
  const holdsDocuments = (one: AccountKey) => asked.includes("notes") && holdsKind(one.provider, "documents")
  const { skipped } = fitting(
    entries,
    asked.filter(
      (one): one is Exclude<SearchedResource, "business" | RecordLane> => one !== "business" && !isRecordLane(one),
    ),
    "search all",
    (kind) => `--only leaves ${kind} out`,
    (one) => holdsBusiness(one) || holdsDocuments(one),
  )
  const holds = (resource: SearchedResource, one: ListedAccount) =>
    resource === "business"
      ? holdsBusiness(one)
      : !isRecordLane(resource) && (listedHolds(one, resource) || (resource === "notes" && holdsDocuments(one)))
  // A documents account named by its own key (`linear:user-1`, whose tracker copy is listed so) is read by the notes
  // lane as the `notes:<id>` it is also listed as, so naming it both ways reads it once.
  const asNotes = (one: AccountKey): AccountKey => {
    if (!isDocumentAccountProvider(one.provider)) return one
    const stored = context.held.find(({ provider, account }) => provider === one.provider && account === one.account)
    return stored ? { provider: "notes", account: String(stored.id) } : one
  }
  const named = (resource: SearchedResource): AccountKey[] => [
    ...new Map(
      entries
        .flatMap(({ accounts }) => accounts)
        .filter((one) => holds(resource, one))
        .map((one) => (resource === "notes" ? asNotes(one) : one))
        .map(({ provider, account }) => [`${provider}\u0000${account}`, { provider, account }] as const),
    ).values(),
  ]
  const scope = Object.fromEntries(asked.map((resource) => [resource, named(resource)]))
  const only = asked.filter((resource) => scope[resource]?.length)
  const unnamed: Skipped<SearchedResource>[] = asked
    .filter((resource) => !only.includes(resource))
    .map((resource) => ({ resource, code: "not_found", reason: `--source names no ${resource} account` }))
  return { only, scope, skipped: [...skipped, ...unnamed] }
}

/** Each CRM copy's viewer for the user its own sync signed in as: what a run outside its CLI may read. */
const copyViewers = async (store: MessageStore): Promise<CopyViewer[]> => {
  const viewers: CopyViewer[] = []
  for (const account of await crmAccounts(store)) {
    const { viewer } = await crmViewerOf(store, account, (await store.crm.ownUser(account)) ?? null)
    if (viewer) viewers.push(viewer)
  }
  return viewers
}

/** A tracker hit's kind: a comment is named for the issue it is on, beside a CRM's and a message's kinds. */
export type TrackerHitKind = "issue" | "project" | "issue_comment"

/** The accounts of every tracker the store holds copies of. */
export const trackerAccounts = async (store: MessageStore): Promise<AccountKey[]> =>
  (await store.accounts.accounts()).filter(({ provider }) => holdsKind(provider, "tracker"))

/** The accounts of every CRM the store holds copies of. */
export const crmAccounts = async (store: MessageStore): Promise<AccountKey[]> =>
  (await store.accounts.accounts()).filter(({ provider }) => holdsKind(provider, "crm"))

/**
 * `search all`: messages, mail, notes, calendar events, CRM deals and leads, business data and meeting passages from
 * the local store — messages also from the messenger's server, as `search messages` asks it — each list best first,
 * merged by rank so no resource's own scores have to be compared with another's. Events are read only when the store
 * holds a calendar, meetings only when it holds a meeting account.
 */
export const searchAll = async (
  store: MessageStore,
  account: AccountKey,
  asked: SearchAllRequest,
  messenger: SearchAllMessenger = {},
  searchMessages: (query: SearchQuery) => Promise<SearchFound> = (query) =>
    searchStore(store, account, query, messenger),
  meaning?: MeaningLane,
  /** The messenger MCP server's warm models: kept past this search, where its own would load the model each call. */
  held?: Pick<WarmEmbedders, "get" | "close">,
  rerank?: RerankLane | null,
): Promise<SearchAllFound> => {
  if (!asked.text.trim()) throw new CliError("validation_error", "say what to find")
  if (asked.quick && asked.harder)
    throw new CliError("validation_error", "--quick finds words only; --harder sends the hits to a model, so not both")
  const request = { ...asked, text: plainQuery(asked.text) }
  // A 1–2 letter word starts a fifth of all words: typing it reads the newest rows of each kind, not every one.
  const newestOnly = request.quick === true && [...request.text.trim()].length < START_LETTERS
  const offset = request.offset ?? 0
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET)
    throw new CliError("validation_error", `offset takes a whole number from 0 to ${MAX_SEARCH_OFFSET}`)
  const period = questionPeriod(request.text, request.now ?? Date.now(), timezoneOf(request.timezone))
  // Each resource is read deep enough for the merged page, then the merge is cut; a named period reads deeper, so a
  // hit inside it can move up from below the page.
  const window = offset + request.limit
  const depth = Math.max(window, FAIR_DEPTH, period ? PERIOD_DEPTH : 0, request.harder ? HARDER_CANDIDATES : 0)
  const chosen =
    request.source === undefined
      ? { only: request.only ?? RESOURCES_SEARCHED, scope: request.scope, skipped: [] }
      : await sourceScope(store, account, request.source, request.only ?? RESOURCES_SEARCHED, messenger)
  const { only, scope } = chosen
  const command = messenger.hintCommand === undefined ? messenger.app?.command : (messenger.hintCommand ?? undefined)
  const reranking = only.includes("messages")
    ? messagesReranking(request, store, { readsMeaning: !!meaning, rerank, command })
    : undefined
  const lists: SearchAllItem[][] = []
  /** The first hits inside the private chat of each person the question names: on top of every source's. */
  let personHits: SearchAllItem[] = []
  const searched: SearchedResource[] = []
  const accounts: SearchedAccount[] = []
  const skipped: SearchAllFound["skipped"] = [...chosen.skipped]
  let hasMore = false
  let notes: SearchAllFound["notes"]
  let events: SearchAllFound["events"]
  let eventHits: SearchAllRecordItem[] = []
  const lanes: Pick<SearchAllFound, "memories" | "taskLane" | "personLane" | "posts"> = {}
  let business: SearchAllFound["business"]
  let tracker: SearchAllFound["tracker"]
  let code: SearchAllFound["code"]
  let crm: SearchAllFound["crm"]
  const by: { messages?: SearchAllFound["messages"]; mail?: SearchAllFound["mail"] } = {}
  let server: ServerSearched | undefined
  // Every word of a sentence is rarely in one record: a question finds what holds some of them, as `--discover` does.
  const discover = !request.exact && !request.quick && questionLookup(request.text, true) !== undefined
  /** Each hit found by meaning, by its cosine: one model for every source, so these compare across them. */
  const cosines = new Map<string, number>()
  let coverage: SearchCoverage | undefined
  let messageAccounts: AccountKey[] | undefined
  const meetingAccountsRead = new Set<number>()
  let meetings: MeetingAccountCoverage[] | undefined
  const reads: SearchReads = new Map()
  let ownHits: SearchAllItem[] = []
  const ownCosines = new Map<string, number>()
  // Read as each lane starts: the lanes run one after another, so each gets what the ones before it left.
  const laneTime = () => laneTimeLimit(request.deadline)

  /**
   * A lane's hits; `inside` reads one person's private chat or mail alone, from the archive, and tells the answer
   * nothing.
   */
  const messagesOf = async (
    kind: "messages" | "mail",
    inside?: PersonChat | (PersonMail & { accounts?: undefined }) | { text: string; accounts: AccountKey[] },
    /** An inside lane's meaning cosines, kept apart from the page's own. */
    insideCosines?: Map<string, number>,
  ) => {
    const given = inside && "account" in inside ? [inside.account] : (inside?.accounts ?? scope?.[kind])
    // The server still gets the question as typed: a query that is not a sentence still finds what it holds.
    const discovers = discover && (kind === "mail" || request.backend !== "server")
    const text = inside?.text ?? request.text
    const query: SearchQuery = {
      text,
      kind,
      ...(given ? { accounts: given } : {}),
      ...(kind === "messages" && !inside
        ? {
            // Server hits are matched by chat and message id, which another account can share.
            ...(request.backend === "server" || given ? {} : { source: "all" }),
            ...(request.backend === undefined ? {} : { backend: request.backend }),
            ...(request.server === undefined ? {} : { server: request.server }),
          }
        : {}),
      limit: inside ? PERSON_HITS : Math.max(depth, kind === "messages" ? (reranking?.depth ?? 0) : 0),
      ...(request.exact ? { exact: true } : {}),
      ...(request.quick ? { quick: true } : {}),
      ...(newestOnly ? { newest: true, newestRows: QUICK_NEWEST_ROWS } : {}),
      ...(discovers ? { discover: true } : {}),
      // A follow-up never reaches a person's chat hits: only their order is kept.
      ...(inside ? { followUps: false as const } : {}),
      ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      timeLimitMs: laneTime(),
      reads,
      // The page is merged and cut here, so a count of every hit is never read: 0.9 s cold on the owner's store.
      countTotal: false,
    }
    // Messages go the way `search messages` goes, server included, so `search all` finds whatever it finds.
    const found =
      kind === "messages" && !inside ? await searchMessages(query) : await searchStore(store, account, query, messenger)
    const read =
      found.coverage?.accounts ??
      given ??
      (await store.accounts.accounts()).filter(({ provider }) => holdsKind(provider, kind))
    if (!inside) {
      if (found.server) server = found.server
      if (kind === "messages" && found.coverage) coverage = found.coverage
      if (kind === "messages") messageAccounts = read
      hasMore ||= found.hasMore
      for (const one of found.skipped ?? []) if (!skipped.some(({ source }) => source === one.source)) skipped.push(one)
      accounts.push(...read.map(({ provider, account }) => ({ resource: kind, provider, account })))
    }
    const itemOf = (hit: FoundMessage, foundBy: SearchAllRecordItem["foundBy"]): SearchAllRecordItem => {
      const at = parseLocator(hit.locator)
      return {
        kind: kind === "mail" ? "mail" : "message",
        ref: hit.locator,
        provider: at.provider,
        account: at.account,
        title: hit.chatTitle,
        timestamp: hit.timestamp,
        text: hit.excerpt ?? excerpt(hit.text ?? "", request.text, 240, { whole: WHOLE_HIT_CHARS }),
        from: hit.email?.from
          ? { name: hit.email.from.name ?? hit.email.from.address, ref: hit.email.from.ref }
          : { name: hit.senderName, ref: null },
        senderIsMe: senderIsMe(hit, at.account),
        ...(!hit.email && senderIsBot(hit, at.account) ? { senderIsBot: true as const } : {}),
        ...(hit.email ? { email: hit.email } : {}),
        attachments: hitFiles(hit.attachments),
        foundBy,
        ...(hit.source === undefined ? {} : { source: hit.source }),
      }
    }
    const byWords = found.items.map((hit) => itemOf(hit, ["words"]))
    const ordered = (list: SearchAllRecordItem[], near: FoundMessage[] = []) => {
      if (kind === "messages" && !inside && reranking) reranking.reorder(list, [...found.items, ...near], cosines)
      return list
    }
    // Server hits are only those the server returned; the local vectors would add others.
    if (!meaning || request.exact || request.quick || (kind === "messages" && request.backend === "server"))
      return ordered(byWords)
    const filters = filtersBeside(text)
    const lane =
      filters === undefined
        ? {
            skipped: {
              reason: "the query uses NOT, or a filter under OR or in a group, which meaning cannot follow",
              model: chosenTextModel(request.env).id,
            },
          }
        : await meaning(
            text,
            read,
            embedders,
            // Inside a person's chat meaning ranks that chat's own messages, not the account's nearest.
            inside && filters ? () => filterPks(store, account, { ...query, text: filters }, messenger) : undefined,
          )
    if ("skipped" in lane) {
      if (!inside) by[kind] = { by: "words", meaningSkipped: lane.skipped }
      return ordered(byWords)
    }
    if (!inside) by[kind] = { by: "words and meaning", ...(lane.partly ? { meaningSkipped: lane.partly } : {}) }
    const near = await nearEligible(store, account, query, messenger, lane.ranked, filters ? { text: filters } : {})
    // One list per resource, as notes give theirs, so messages get no second vote against mail.
    const fused = new Map<string, { item: SearchAllRecordItem; score: number }>()
    byWords.forEach((item, rank) => {
      fused.set(item.ref, { item, score: 1 / (RRF_K + rank + 1) })
    })
    near.forEach((hit, rank) => {
      if (!inside) cosines.set(hit.locator, hit.cosine)
      else insideCosines?.set(hit.locator, hit.cosine)
      const held = fused.get(hit.locator)
      if (held) held.item.foundBy = ["words", "meaning"]
      // Both votes, a question's too: its any-word list ranked by stems holds the answer by words, and voting once let
      // meaning's next hits bury it: on real questions one vote put the answer first half as often.
      fused.set(hit.locator, {
        item: held?.item ?? itemOf(hit, ["meaning"]),
        score: (held?.score ?? 0) + 1 / (RRF_K + rank + 1),
      })
    })
    return ordered(
      [...fused.values()].sort((a, b) => b.score - a.score).map(({ item }) => item),
      near,
    )
  }

  let named: Named[] | undefined
  // A failed lookup in a person's chat or mail adds nothing: the lane's own hits stand.
  const inPersonRecords = async (kind: "messages" | "mail"): Promise<SearchAllItem[]> => {
    if (request.exact || request.quick || request.backend === "server") return []
    try {
      const where =
        messageAccounts ?? (await store.accounts.accounts()).filter(({ provider }) => holdsKind(provider, "messages"))
      named ??= await peopleNamed(store, where, asked.text)
      if (kind === "mail") return await personMail(store, named, asked.text, (inside) => messagesOf("mail", inside))
      let hits: SearchAllItem[] = []
      for (const inside of personChats(named, asked.text))
        hits = hits.concat((await messagesOf("messages", inside)).slice(0, PERSON_HITS))
      return hits
    } catch (error) {
      if (error instanceof CliError) return []
      throw error
    }
  }

  // Under --quick every lane is by words, whatever its own model would have said.
  const quickly = (found: "words" | "words and meaning", skipped: string | undefined) => {
    const meaningSkipped = request.quick ? QUICK_WORDS_ONLY : skipped
    return { by: found, ...(meaningSkipped === undefined ? {} : { meaningSkipped }) }
  }
  // Messages, notes and events all look up by meaning with the same model: loading it costs most of a second.
  const embedders = request.quick ? WORDS_ONLY : (held ?? runEmbedders())
  try {
    for (const resource of only) {
      try {
        if (resource === "notes") {
          const chosen = scope?.notes
          const found = await searchNotes(store, request.text, {
            limit: depth,
            command,
            embedders,
            timeLimitMs: laneTime(),
            ...(chosen === undefined ? {} : notesScopeOf(chosen, await store.accounts.storedAccounts())),
            ...(request.exact ? { exact: true } : {}),
            ...(request.quick ? { quick: true } : {}),
            ...(discover ? { discover: true } : {}),
            ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
            ...(request.env === undefined ? {} : { env: request.env }),
          })
          hasMore ||= found.hasMore
          notes = quickly(found.by, found.meaning_skipped)
          for (const hit of found.items) if (hit.meaning_score !== undefined) cosines.set(hit.ref, hit.meaning_score)
          lists.push(
            found.items.map((hit) => ({
              kind: hit.kind ?? "note",
              ref: hit.ref,
              provider: hit.provider ?? "notes",
              account: hit.account ?? hit.folder_id ?? INTERNAL_NOTES,
              ...(hit.url ? { url: hit.url } : {}),
              title: hit.title,
              timestamp: hit.updated_at,
              text: hit.excerpt,
              ...(hit.author === undefined ? {} : { from: { name: hit.author, ref: null } }),
              foundBy: hit.found_by,
            })),
          )
          const read = chosen ?? [
            ...[
              INTERNAL_NOTES,
              ...(await store.notes.folders()).map(({ id }) => id),
              ...(await store.notes.documentsAccounts()).map(({ id }) => id),
              ...[await store.notes.addedAccount()].flatMap((added) => (added ? [added.id] : [])),
            ].map((account) => ({ provider: "notes", account })),
            ...(await importAccounts(store)).map(({ provider, account }) => ({ provider, account })),
          ]
          accounts.push(...read.map(({ provider, account }) => ({ resource, provider, account })))
        } else if (resource === "events") {
          const read = scope?.events ?? (await calendarAccounts(store))
          if (!read.length) continue
          const found = await searchEvents(store, request.text, {
            limit: depth,
            accounts: read,
            embedders,
            timeLimitMs: laneTime(),
            ...(command === undefined ? {} : { command }),
            ...(request.env === undefined ? {} : { env: request.env }),
            ...(request.exact ? { exact: true } : {}),
            ...(request.quick ? { quick: true } : {}),
            ...(discover ? { discover: true } : {}),
            ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
          hasMore ||= found.hasMore
          events = quickly(found.by, found.meaning_skipped)
          for (const hit of found.items) if (hit.meaning_score !== undefined) cosines.set(hit.ref, hit.meaning_score)
          const sides = await store.calendar.sides(found.items.map((hit) => Number(hit.ref.slice("event:".length))))
          eventHits = found.items.map((hit): SearchAllRecordItem => {
            const side = sides.get(Number(hit.ref.slice("event:".length)))
            return {
              kind: side?.call ? "call" : "event",
              ref: hit.ref,
              provider: hit.provider ?? "calendar",
              account: hit.account ?? "",
              ...(hit.url ? { url: hit.url } : {}),
              title: hit.title,
              timestamp: hit.starts_at ?? hit.updated_at,
              text: hit.excerpt,
              ...(side?.from ? { from: { name: side.from.name, ref: side.from.ref }, senderIsMe: side.from.me } : {}),
              foundBy: hit.found_by,
            }
          })
          lists.push(eventHits)
          accounts.push(...read.map(({ provider, account }) => ({ resource, provider, account })))
        } else if (resource === "crm") {
          const { words, anyWord, without } = contentWords(titleWords(request.text), discover)
          const chosen = scope?.crm
          // memo's, tg's and the MCP's search all pass no viewers: each copy's own rule decides, as a CRM CLI's does.
          const viewers = request.crmViewers ?? (await copyViewers(store))
          const found = await store.deals.find({
            words,
            anyWord: anyWord || discover,
            without,
            ...(request.exact ? { exact: true } : {}),
            ...(request.crmKinds === undefined ? {} : { kinds: request.crmKinds }),
            ...(request.crmActivities === false ? { activities: false } : {}),
            viewers,
            limit: Math.min(depth, 500),
            ...(chosen === undefined ? {} : { accounts: chosen }),
          })
          hasMore ||= found.hasMore
          const titled = /(?:^|[\s(+])title:/u.test(request.text)
          const byWords: SearchAllRecordItem[] = found.items
            .filter((deal) => !titled || deal.matched.includes("title"))
            .map((deal) => ({
              kind: deal.kind,
              ref: deal.ref,
              provider: deal.account?.provider ?? "crm",
              account: deal.account?.account ?? INTERNAL_NOTES,
              title: deal.title,
              timestamp: deal.updatedAt,
              text: deal.summary,
              foundBy: deal.matched.includes("title") ? ["title"] : ["words"],
              ...(deal.corrections ? { match: "corrected" as const, corrections: deal.corrections } : {}),
            }))
          const plain = titled ? undefined : meaningWordsOf(discover ? questionText(request.text) : request.text)
          let near: Awaited<ReturnType<typeof nearestCrmActivities>> | undefined
          let meaningSkipped: string | undefined
          if (request.crmActivities === false) meaningSkipped = "the profile may not read activities"
          else if (request.exact) meaningSkipped = "--exact searches words as written"
          else if (request.quick) meaningSkipped = QUICK_WORDS_ONLY
          else if (plain === undefined) meaningSkipped = "the query names a title, which meaning cannot follow"
          else
            try {
              near = await nearestCrmActivities(store, plain, {
                limit: Math.min(depth, 500),
                accounts: chosen,
                viewers,
                embedders,
                ...(request.crmKinds === undefined ? {} : { kinds: request.crmKinds }),
                ...(command === undefined ? {} : { command }),
                ...(request.env === undefined ? {} : { env: request.env }),
              })
            } catch (error) {
              if (!skipsMeaning(error)) throw error
              meaningSkipped = error.message
            }
          crm = {
            by: near === undefined ? "words" : "words and meaning",
            ...(meaningSkipped === undefined ? {} : { meaningSkipped }),
            ...(near === undefined &&
            plain !== undefined &&
            !request.exact &&
            !request.quick &&
            request.crmActivities !== false
              ? { needsVectors: true as const }
              : {}),
          }
          if (near === undefined) lists.push(byWords)
          else {
            const byMeaning = await Promise.all(
              near.map(async ({ ref, kind, account: at, subject, body, score }) => {
                const deal = await store.deals.get(ref)
                const hit: SearchAllRecordItem = {
                  kind,
                  ref,
                  provider: at.provider,
                  account: at.account,
                  title: deal.title,
                  timestamp: deal.updatedAt,
                  text: excerpt([subject, body].filter(Boolean).join("\n"), request.text, 240, {
                    whole: WHOLE_HIT_CHARS,
                  }),
                  foundBy: ["meaning"],
                }
                return { hit, score }
              }),
            )
            lists.push(fusedLane(byWords, byMeaning, discover, cosines))
          }
          if (request.crmFiles !== false) {
            const files = await store.crmFiles.find({
              words,
              anyWord: anyWord || discover,
              without,
              ...(request.exact ? { exact: true } : {}),
              ...(request.quick ? { respell: false } : {}),
              ...(chosen === undefined ? {} : { accounts: chosen }),
              viewers,
              limit: Math.min(depth, 500),
            })
            hasMore ||= files.hasMore
            lists.push(
              files.items.map((hit) => ({
                kind: "crm_file" as const,
                ref: `crmfile:${hit.file.externalId}`,
                provider: hit.account.provider,
                account: hit.account.account,
                title: hit.file.name,
                timestamp: new Date(hit.file.downloadedAt).toISOString(),
                text: hit.excerpt,
                foundBy: ["words"],
              })),
            )
          }
          const read = chosen ?? [...(await crmAccounts(store)), { provider: "crm", account: INTERNAL_NOTES }]
          for (const { provider, account } of read) accounts.push({ resource, provider, account })
        } else if (resource === "tracker") {
          // The registry says which providers are trackers; reading every account's rows would show hits the listed
          // accounts do not account for.
          const read = scope?.tracker ?? (await trackerAccounts(store))
          if (!read.length) continue
          const found = await trackerLane(store, {
            text: request.text,
            accounts: read,
            depth,
            discover,
            cosines,
            embedders,
            ...(request.exact ? { exact: true } : {}),
            ...(request.quick ? { quick: true } : {}),
            ...(command === undefined ? {} : { command }),
            ...(request.env === undefined ? {} : { env: request.env }),
          })
          hasMore ||= found.hasMore
          tracker = found.tracker && quickly(found.tracker.by, found.tracker.meaningSkipped)
          lists.push(found.hits)
          for (const { provider, account } of read) accounts.push({ resource, provider, account })
        } else if (resource === "code") {
          const found = await codeLane(store, { ...request, accounts: scope?.code, depth, discover, cosines })
          if (!found) continue
          code = found.code
          hasMore ||= found.hasMore
          lists.push(found.hits)
          accounts.push(...found.read.map((one) => ({ resource, ...one })))
        } else if (resource === "business") {
          const found = await searchBusiness(store, request, {
            discover,
            window: depth,
            accounts: scope?.business,
            cosines,
            embedders,
            command,
          })
          hasMore ||= found.hasMore
          business = quickly(found.by, found.meaningSkipped)
          lists.push(found.items)
          for (const { provider, account } of found.read) accounts.push({ resource, provider, account })
        } else if (isRecordLane(resource)) {
          const found = await searchRecordLane(store, resource, {
            text: request.text,
            words: () => contentWords(titleWords(request.text, RECORD_WORDS_ONLY), discover),
            window: depth,
            embedders,
            timeLimitMs: laneTime(),
            ...(request.quick ? { quick: true } : {}),
            ...(request.exact ? { exact: true } : {}),
            ...(command === undefined ? {} : { command }),
            ...(request.env === undefined ? {} : { env: request.env }),
          })
          hasMore ||= found.hasMore
          for (const [ref, cosine] of found.cosines ?? []) cosines.set(ref, cosine)
          if (found.report) lanes[found.report.field] = quickly(found.report.by, found.report.meaningSkipped)
          lists.push(found.items)
          for (const { provider, account } of found.read) accounts.push({ resource, provider, account })
        } else if (resource === "meetings") {
          const found = await meetingLane(store, account, {
            // A question finds passages that hold some of its words, as every other source does.
            text: (discover ? questionLookup(request.text, true) : undefined) ?? request.text,
            ...(discover ? { question: true } : {}),
            meaningWords: meaningWordsOf(discover ? questionText(request.text) : request.text),
            embedders,
            ...(command === undefined ? {} : { command }),
            ...(request.env === undefined ? {} : { env: request.env }),
            window: depth,
            ...(scope?.meetings === undefined ? {} : { accounts: scope.meetings }),
            ...(request.meetingScopes === undefined ? {} : { scopes: request.meetingScopes }),
            ...(request.meetingsAsked ? { asked: true } : {}),
            ...(request.exact ? { exact: true } : {}),
            ...(request.quick ? { quick: true } : {}),
            ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
          for (const one of found.skipped) skipped.push(one)
          if (!found.read.length) continue
          hasMore ||= found.hasMore
          meetings = found.coverage
          for (const [ref, cosine] of found.cosines) cosines.set(ref, Math.max(cosine, cosines.get(ref) ?? cosine))
          for (const { id } of found.read) meetingAccountsRead.add(id)
          lists.push(found.items)
          for (const { provider, account } of found.read) accounts.push({ resource, provider, account })
        } else {
          lists.push(await messagesOf(resource))
          const mine = [...personHits, ...(await inPersonRecords(resource))]
          personHits = [...new Map(mine.map((item) => [item.ref, item])).values()]
        }
        searched.push(resource)
      } catch (error) {
        if (!skippable(error)) throw error
        skipped.push({ resource, code: error.code, reason: error.message, ...refusal(error, request.text) })
      }
    }
    // Last, so the lanes the page is built from never wait for it; a failure leaves the page as it is.
    if (ownLane(request, offset, searched) && messageAccounts?.length)
      try {
        const inside = { text: `from:me ${request.text}`, accounts: messageAccounts }
        // Twice the slots: the first ones are often on the page already.
        ownHits = (await messagesOf("messages", inside, ownCosines)).slice(0, 2 * OWN_HITS)
      } catch (error) {
        if (!(error instanceof CliError)) throw error
      }
    await reranking?.settled()
  } finally {
    await reranking?.close()
    if (embedders !== held) await embedders.close()
  }

  // Meetings say their own: each account's coverage names the meetings not indexed yet.
  const waiting = Object.entries(await store.searchIndex.notIndexed()).filter(
    ([kind]) => kind !== "meetings" && searched.includes(kind as SearchedResource),
  )
  const notIndexed = waiting.length
    ? {
        rows: waiting.reduce((sum, [, n]) => sum + (n ?? 0), 0),
        by: Object.fromEntries(waiting) as NotIndexed,
        command: [command, "store migrate"].filter(Boolean).join(" "),
      }
    : undefined
  const scores = new Map<string, number>()
  const merged = newerFirst(
    oneList(await withMeetingDocuments(store, lists, meetingAccountsRead), cosines, !discover, request.text, scores),
  )
  const found = new Map(merged.map((item) => [item.ref, item]))
  const top = personHits.map((item) => found.get(item.ref) ?? item)
  const refs = new Set(top.map(({ ref }) => ref))
  // The person's hits go first; a named period moves a hit past only the one right above it.
  let ordered = insidePeriodFirst([...top, ...merged.filter(({ ref }) => !refs.has(ref))], period)
  let harder: HarderResult | undefined
  if (request.harder) {
    const asking = {
      ...request.harder,
      env: request.env ?? process.env,
      now: request.now ?? Date.now(),
      ...(command === undefined ? {} : { command }),
    }
    // The model reads the question as typed, not escaped for the query parser.
    const done = await reorderHarder(asked.text, ordered, { ...asking, laterPage: offset > 0 })
    ordered = done.items
    harder = done.harder
  }
  const oneChat = coverage?.chat !== undefined
  const cut = pageOf(ordered, { offset, limit: request.limit, defaultPage: request.defaultPage })
  const next = cut.next
  // Meaning ranks every record, so a neighbour past the page is no sign of more: only a hit by words or title is.
  // In one chat meaning's neighbours are few, so the next page lists every one.
  const matched = (item: SearchAllItem) => oneChat || (item.foundBy?.some((by) => by !== "meaning") ?? true)
  const more = ordered.slice(next).some(matched) || (hasMore && ordered.slice(offset, next).every(matched))
  const { backend: _backend, server: _server, harder: _harder, later: _later, ...local } = asked
  const lone = coverage?.chat !== undefined && coverage.accounts.length === 1 ? coverage.accounts[0] : undefined
  const periods =
    request.quick || request.periods === false
      ? undefined
      : await heldPeriodsOf(store, {
          text: request.text,
          zone: timezoneOf(request.timezone),
          now: request.now ?? Date.now(),
          period,
          accounts,
          found: offset ? 1 : ordered.filter(matched).length,
          shown: offset ? 1 : ordered.length,
          hitFrom: ordered.slice(offset, window),
          targeted: request.source !== undefined,
          ...(lone && coverage?.chat ? { chat: { ...lone, chatId: coverage.chat } } : {}),
        })
  const unmatched = []
  // A lane the deadline left unread says nothing of a word, in this run or in the one per word.
  const timedOut = (left: typeof skipped) => left.some(({ code }) => code === "timeout")
  if (!ordered.length && !offset && !discover && !request.quick && !timedOut(skipped))
    for (const word of strictWords(request.text)) {
      const one: SearchAllRequest = { ...local, text: word, limit: 1, only: searched, periods: false, later: false }
      const alone = await searchAll(store, account, one, undefined, undefined, undefined, held)
      if (!alone.items.length && !timedOut(alone.skipped)) unmatched.push(word)
    }
  const page = await withDirections(store, withOwnSlots(cut, ownHits, ownCosines, scores))
  const besidePage =
    !request.quick && offset === 0 && cut.items.length >= request.limit && only.some((one) => one !== "events")
  const also = besidePage ? eventBelow(eventHits, page, request.text) : undefined
  return {
    query: asked.text,
    // Quick search reads words alone and writes nothing; the later lookups' cost on a cold cache was never measured.
    items:
      request.later !== false && !request.quick
        ? await withLater(store.searchIndex.later(), page, request.now ?? Date.now())
        : page,
    hasMore: more,
    ...(more && next <= MAX_SEARCH_OFFSET ? { nextOffset: next } : {}),
    searched,
    accounts,
    skipped: holdsWords(request.text) ? skipped : skipped.filter(told(request.named ?? asked.only ?? [])),
    ...(notes === undefined ? {} : { notes }),
    ...(events === undefined ? {} : { events }),
    ...lanes,
    ...(business === undefined ? {} : { business }),
    ...(tracker === undefined ? {} : { tracker }),
    ...(code === undefined ? {} : { code }),
    ...(crm === undefined ? {} : { crm }),
    ...(by.messages === undefined ? {} : { messages: by.messages }),
    ...reranking?.found(),
    ...(by.mail === undefined ? {} : { mail: by.mail }),
    ...(server === undefined ? {} : { server }),
    ...(coverage === undefined ? {} : { coverage }),
    ...(unmatched.length ? { unmatched } : {}),
    ...(meetings === undefined ? {} : { meetings }),
    ...(harder === undefined ? {} : { harder }),
    ...(notIndexed === undefined ? {} : { notIndexed }),
    ...(periods === undefined ? {} : { periods }),
    ...periodRead(period, request.text, timezoneOf(request.timezone)),
    ...(also === undefined ? {} : { also }),
  }
}
