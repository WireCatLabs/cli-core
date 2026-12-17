import { CliError } from "@wirecat/cli-base"
import {
  isNoReplyAddress,
  isNotificationAddress,
  isPersonLikeRoleAddress,
  isRoleAddress,
} from "../../domain/addresses.js"
import { displayName, isReadable, nameKey, noFallbacks, takeFallbacks } from "../../domain/display-names.js"
import { spellings, variantKey } from "../../domain/name-variants.js"
import {
  isAutomatedName,
  isCompanyName,
  type KindSignal,
  PERSON_KINDS,
  type PersonKind,
} from "../../domain/person-kinds.js"
import { outOfTime } from "../../search/lucene/types.js"
import { type CacheDatabase, isQueryOnly, type SqlValue } from "../driver.js"
import { fold } from "../normalize.js"
import { type DomainHolders, groupByDomain, holdersOf, type Sorted } from "./domain-organizations.js"
import { mergedAwaySql } from "./merged-persons.js"
import { ALWAYS_SHOWN, OWNER_WROTE_IN, type ShownBecause, shownReasons } from "./person-ties.js"
import {
  botsBack,
  hasLegacyBots,
  NEWSLETTER_ONLY,
  newsletterBotsMail,
  ownerPeopleOf,
  ruleBotsBack,
  ruleToBot,
  settleLegacyBots,
  settleNewsletterBots,
} from "./sender-bots.js"
import { LIST_ID, type Reach, type SenderSignal, senderSignalsOf, sentMailOf } from "./sender-signals.js"
import { SOURCE_STRANGER } from "./source-strangers.js"
import { mergedAssignees } from "./task-board.js"
import { hiddenTestPeople } from "./test-people.js"
import { assertOutsideWrite, letWaitersIn, read, writeBatch } from "./transaction.js"
import { trigramPart } from "./trigram-match.js"
import { idsIn, isShortQuery, startsAWord } from "./word-start.js"

export const PEOPLE_SORTS = ["interactions", "recent", "name", "tasks"] as const
export type PeopleSort = (typeof PEOPLE_SORTS)[number]

export interface PeopleListOptions {
  /** Part of a name or username; one or two characters match the start of a word. */
  query?: string
  /** One kind, `person` by default, or `all`. */
  kind?: PersonKind | "all"
  /**
   * The owner first, then `interactions`: most messages and mail from them; `recent`: newest contact; `name`; `tasks`:
   * how many tasks name them. Equal rows by name.
   */
  sort?: PeopleSort
  limit: number
  offset?: number
  /** Stops with a `timeout` once past this, checked between statements, as a search's other lanes stop. */
  timeLimitMs?: number
  /** Leaves out the untied people known only as a tracker's users or a code source's actors. */
  withoutSourceStrangers?: boolean
}

export interface ListedPerson {
  person: string
  /** As stored; `displayName` is what to show. */
  name: string | null
  displayName: string | null
  kind: PersonKind
  /** What decided the kind: the ties for a `person`, else the signal. */
  kindSignals: (ShownBecause | KindSignal)[]
  owner: boolean
  tasks: number
  /** The one to show beside the name: the phone, else the email, else `@username`. */
  contact: string | null
  username: string | null
  /** Where `username` comes from, `telegram` or `max`, so `@name` is shown as that messenger's. */
  usernameSource: string | null
  phone: string | null
  email: string | null
  /** Messages and mail this person sent, every account together. */
  messagesFrom: number
  /** The newest of their messages, their mail and their one-to-one chat's last message, as ISO time. */
  lastContact: string | null
  /** Why they are shown; empty for someone hidden by default. */
  ties: ShownBecause[]
  /** How their messages reached the owner (`senderSignalsOf`); `null` when nothing says. Worked out for the page. */
  reach: Reach | null
  /** What their mail and addresses show about who writes and how it reached the owner. Worked out for the page. */
  signals: SenderSignal[]
}

export interface PeopleList {
  items: ListedPerson[]
  hasMore: boolean
  /** The people of the kind asked over every page. */
  total: number
  /** How many of each kind match the query. */
  counts: Record<PersonKind, number>
}

export interface SimilarPerson extends ListedPerson {
  /** The same name once case, quotes, punctuation and word order are set aside: maybe the same person. */
  sameName: boolean
}

/** The names the owner gave a person's accounts, as `contacts list` shows them. */
const ALIASES_OF_PEOPLE =
  "identity_links l JOIN aliases a ON a.aliasable_type = 'identity' AND a.aliasable_id = l.identity_id AND a.display = 1"

const startingPeople = (database: CacheDatabase, forms: string[]): number[] =>
  database
    .prepare(
      "SELECT p.id AS person, p.name, NULL AS username FROM persons p WHERE p.name IS NOT NULL UNION ALL " +
        "SELECT l.person_id AS person, i.name, i.username FROM identity_links l JOIN identities i ON i.id = l.identity_id " +
        `UNION ALL SELECT l.person_id AS person, a.name, NULL AS username FROM ${ALIASES_OF_PEOPLE}`,
    )
    .all()
    .filter((row) => forms.some((form) => startsAWord(form, [row.name, row.username])))
    .map((row) => Number(row.person))

const matching = (database: CacheDatabase, query: string | undefined): { sql: string; params: SqlValue[] } => {
  if (query === undefined) return { sql: "", params: [] }
  const text = query.trim()
  if (text === "")
    throw new CliError(
      "validation_error",
      "a people search is empty — write the start of a name, or leave the search out and read the list by name",
      { reason: "query.short-text" },
    )
  const forms = [...new Set([text, ...spellings(text)])]
  if (isShortQuery(text)) {
    const found = idsIn("p.id", startingPeople(database, forms))
    return { sql: ` AND ${found.sql}`, params: [found.param] }
  }
  const pieces = forms.map(trigramPart).join(" OR ")
  // The trigram indexes fold case in every script; LIKE folded ASCII only, so «анна» missed «Анна».
  return {
    sql:
      " AND (p.id IN (SELECT l.person_id FROM identity_links l WHERE l.identity_id IN " +
      "(SELECT rowid FROM identities_fts WHERE identities_fts MATCH ?)) OR " +
      "p.id IN (SELECT rowid FROM person_names_fts WHERE person_names_fts MATCH ?) OR " +
      `p.id IN (SELECT l.person_id FROM ${ALIASES_OF_PEOPLE} WHERE instr(a.name_folded, ?) > 0))`,
    params: [pieces, pieces, fold(text)],
  }
}

const TASK_COUNTS =
  "WITH merged AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS now FROM json_each(?)) " +
  "SELECT coalesce(m.now, a.assignee_id) AS person, count(DISTINCT t.id) AS n FROM task_assignments a " +
  "JOIN tasks t ON t.id = a.task_id AND t.deleted_at IS NULL LEFT JOIN merged m ON m.id = a.assignee_id " +
  "WHERE a.assignee_type = 'person' GROUP BY 1"

/** The people a query covers: everyone, or the ones in its one JSON parameter. */
type Scope = readonly number[] | "all"

const IN_SCOPE = (scope: Scope, column: string) =>
  scope === "all" ? "1" : `${column} IN (SELECT value FROM json_each(?))`
const scopeParams = (scope: Scope): SqlValue[] => (scope === "all" ? [] : [JSON.stringify(scope)])
const SCOPED_IDENTITIES = (scope: Scope) =>
  `SELECT identity_id FROM identity_links WHERE ${IN_SCOPE(scope, "person_id")}`

const OF_SCOPE = (scope: Scope, column: string) =>
  `${column} ${scope === "all" ? "IS NOT NULL" : `IN (${SCOPED_IDENTITIES(scope)})`}`

/** Per identity, over `messages_by_sender_identity_id_outgoing_chat_id` alone: no message row is read. */
const IDENTITY_MESSAGE_COUNTS = (scope: Scope) =>
  `SELECT sender_identity_id AS identity, count(*) AS n FROM messages WHERE ${OF_SCOPE(scope, "sender_identity_id")} ` +
  "GROUP BY 1"

const IDENTITY_MAIL_COUNTS = (scope: Scope) =>
  `SELECT from_identity_id AS identity, count(*) AS n FROM emails WHERE ${OF_SCOPE(scope, "from_identity_id")} ` +
  "GROUP BY 1"

/** Who wrote in a private chat the owner wrote in too: a conversation, which no mail signal makes automated. */
const TWO_WAY =
  "SELECT DISTINCT s.sender_identity_id AS identity_id FROM messages s WHERE s.outgoing IS NOT 1 " +
  "AND s.sender_identity_id IS NOT NULL AND s.chat_id IN (SELECT c.id FROM chats c WHERE c.kind = 'dialog' " +
  `AND ${OWNER_WROTE_IN("c.id")})`

const MAIL_COUNTS = (scope: Scope) =>
  "SELECT person, count(*) AS n, sum(bulk) AS bulk, sum(auto) AS auto, sum(null_return) AS null_return, " +
  "sum(bulk OR listed) AS listed FROM (SELECT l.person_id AS person, EXISTS (SELECT 1 FROM email_mailboxes m " +
  "JOIN mailboxes b ON b.id = m.mailbox_id WHERE m.email_id = e.id AND b.kind = 'bulk') AS bulk, " +
  "json_extract(e.headers, '$.\"auto-submitted\"') IS NOT NULL AS auto, " +
  "json_extract(e.headers, '$.\"null-return-path\"') IS 1 AS null_return, " +
  `${LIST_ID} IS NOT NULL OR json_extract(e.headers, '$."list-unsubscribe"') IS 1 ` +
  "OR json_extract(e.headers, '$.\"list-unsubscribe-post\"') IS 1 OR json_extract(e.headers, '$.\"feedback-id\"') IS 1 " +
  "OR json_extract(e.headers, '$.precedence') IN ('bulk', 'junk') AS listed " +
  "FROM emails e JOIN identity_links l ON l.identity_id = e.from_identity_id " +
  `WHERE e.outgoing IS NOT 1 AND e.deleted_at IS NULL AND ${IN_SCOPE(scope, "l.person_id")}) GROUP BY 1`

const IDENTITIES = (scope: Scope) =>
  "SELECT l.person_id AS person, i.id, i.provider, i.external_id, i.name, i.username, i.phone, i.email, i.bot " +
  `FROM identity_links l JOIN identities i ON i.id = l.identity_id WHERE ${IN_SCOPE(scope, "l.person_id")} ORDER BY i.id`

/** Few identities have these; one pass each beats a lookup per identity. */
const NEVER_REPLIED = "SELECT identity_id FROM account_identities WHERE mail_signals LIKE '%bulk_never_replied%'"
const OWNED = "SELECT identity_id FROM organization_identities"

const LAST_CONTACTS = (identities: string) =>
  `SELECT l.person_id AS person, max(t) AS at FROM (` +
  `SELECT sender_identity_id AS identity, max(sent_at) AS t FROM messages WHERE sender_identity_id IN (${identities}) ` +
  "AND deleted_at IS NULL GROUP BY 1 UNION ALL " +
  `SELECT from_identity_id, max(coalesce(sent_at, received_at)) FROM emails WHERE from_identity_id IN (${identities}) ` +
  "AND deleted_at IS NULL GROUP BY 1 UNION ALL " +
  `SELECT identity_id, max(last_messaged_at) FROM account_identities WHERE identity_id IN (${identities}) GROUP BY 1` +
  ") x JOIN identity_links l ON l.identity_id = x.identity GROUP BY 1"

/** Everything a person's kind and row are made from, gathered once for every person. */
interface Facts {
  name: string | null
  username: string | null
  usernameSource: string | null
  phone: string | null
  email: string | null
  emails: string[]
  bot: boolean
  neverReplied: boolean
  organization: boolean
  twoWay: boolean
  /** Messages its identities wrote. */
  messages: number
  identities: number
  /** Identities a program holds by their own mark: the platform's bot flag, a no-reply or notification address. */
  programIdentities: number
  /** Identities of a messenger, a CRM or another source than mail. */
  notMail: number
}

const perIdentity = (database: CacheDatabase, sql: string, params: SqlValue[]): Map<number, number> =>
  new Map(
    database
      .prepare(sql)
      .all(...params)
      .map((row) => [Number(row.identity), Number(row.n)]),
  )

/**
 * The name comes from the oldest identity that has one. The phone, address and username come from the identity that
 * wrote the most and has one (the owner's rule, 2026-11-11): an old mail contact's address is no way to reach someone
 * who writes in a messenger every day. On a tie, or when nobody wrote, the oldest identity wins, as for the name.
 */
const factsOf = (database: CacheDatabase, scope: Scope): Map<number, Facts> => {
  const facts = new Map<number, Facts>()
  const text = (value: unknown) => (value == null || value === "" ? null : String(value))
  const ids = (sql: string) =>
    new Set(
      database
        .prepare(sql)
        .all()
        .map((row) => Number(row.identity_id)),
    )
  const neverReplied = ids(NEVER_REPLIED)
  const owned = ids(OWNED)
  const twoWay = ids(TWO_WAY)
  const messages = perIdentity(database, IDENTITY_MESSAGE_COUNTS(scope), scopeParams(scope))
  const mail = perIdentity(database, IDENTITY_MAIL_COUNTS(scope), scopeParams(scope))
  const rows = new Map<number, { row: Record<string, unknown>; written: number }[]>()
  for (const row of database.prepare(IDENTITIES(scope)).all(...scopeParams(scope))) {
    const person = Number(row.person)
    const id = Number(row.id)
    const held = rows.get(person) ?? []
    held.push({ row, written: (messages.get(id) ?? 0) + (mail.get(id) ?? 0) })
    rows.set(person, held)
  }
  for (const [person, held] of rows) {
    const one: Facts = {
      name: null,
      username: null,
      usernameSource: null,
      phone: null,
      email: null,
      emails: [],
      bot: false,
      neverReplied: false,
      organization: false,
      twoWay: false,
      messages: 0,
      identities: held.length,
      programIdentities: 0,
      notMail: 0,
    }
    const source = (row: Record<string, unknown>) => ({
      provider: String(row.provider),
      id: String(row.external_id),
      name: text(row.name),
      username: text(row.username),
      phone: text(row.phone),
      email: text(row.email),
    })
    for (const { row } of held) {
      const identity = Number(row.id)
      const email = text(row.email) ?? (row.provider === "email" ? text(row.external_id) : null)
      if (email !== null) one.emails.push(email)
      if (one.name === null) one.name = takeFallbacks(noFallbacks(), source(row)).name
      one.bot ||= Number(row.bot) === 1
      one.neverReplied ||= neverReplied.has(identity)
      one.organization ||= owned.has(identity)
      one.twoWay ||= twoWay.has(identity)
      one.messages += messages.get(identity) ?? 0
      if (row.provider !== "email") one.notMail += 1
      if (Number(row.bot) === 1 || (email !== null && (isNoReplyAddress(email) || isNotificationAddress(email))))
        one.programIdentities += 1
    }
    const contact = noFallbacks()
    // Stable: equal counts keep the identities' stored order.
    for (const { row } of [...held].sort((a, b) => b.written - a.written)) {
      const hadUsername = contact.username !== null
      takeFallbacks(contact, source(row))
      if (!hadUsername && contact.username !== null) one.usernameSource = String(row.provider)
    }
    one.username = contact.username
    one.phone = contact.phone
    one.email = contact.email
    facts.set(person, one)
  }
  return facts
}

const countsOf = (database: CacheDatabase, sql: string, ...params: SqlValue[]): Map<number, number> =>
  new Map(
    database
      .prepare(sql)
      .all(...params)
      .map((row) => [Number(row.person), Number(row.n)]),
  )

const lastContacts = (database: CacheDatabase, scope: Scope): Map<number, number> =>
  new Map(
    database
      .prepare(LAST_CONTACTS(SCOPED_IDENTITIES(scope)))
      .all(...scopeParams(scope), ...scopeParams(scope), ...scopeParams(scope))
      .filter((row) => row.at != null)
      .map((row) => [Number(row.person), Number(row.at)]),
  )

interface Candidate {
  id: number
  name: string | null
  owner: boolean
}

interface Classified extends Omit<ListedPerson, "lastContact" | "reach" | "signals"> {
  id: number
  /** What the rules do with this person when the kind is kept: give their identities to a sender bot. */
  move?: "bot"
  /** The bot's reason: the kind signals, or `NEWSLETTER_ONLY`, which a 1-to-1 mail gives back. */
  botReason?: string
  /** Worked out once: a collator over 50,000 names takes most of a list's time. */
  nameOrder: string
  emails: string[]
  twoWay: boolean
}

interface MailCounts {
  n: number
  bulk: number
  /** Mail with an `Auto-Submitted` its own domain signed, and mail with an empty Return-Path (`mailHeadersOf`). */
  auto: number
  nullReturn: number
  /** Mail a list sent, as a mail's own reach reads it: List-Id, List-Unsubscribe, Feedback-ID, bulk Precedence. */
  listed: number
}

/** One misfiled letter is no newsletter. */
const BULK_MIN = 3

/**
 * A program writes: enough to move a sender to a bot. A name or a bulk mailbox alone does not; a sender all of whose
 * mail a list sent becomes a bot by `NEWSLETTER_ONLY` instead, which a 1-to-1 mail gives back.
 */
const PROGRAM_SIGNALS: readonly KindSignal[] = [
  "bot",
  "no-reply",
  "notification-address",
  "auto-submitted",
  "null-return-path",
  "bulk-never-replied",
]

/** The first rule that holds; the list's contract in the people-clients-digests plan names the same order. */
const kindOf = (
  shown: string | null,
  facts: Facts | undefined,
  ties: ShownBecause[],
  mail: MailCounts | undefined,
  test: boolean,
  keptByOwner = false,
  newsletterOnly = false,
): { kind: PersonKind; signals: (ShownBecause | KindSignal)[] } => {
  if (test) return { kind: "test", signals: ["test-data"] }
  const emails = facts?.emails ?? []
  const automated: KindSignal[] = [
    ...(newsletterOnly ? ([NEWSLETTER_ONLY] as const) : []),
    ...(facts?.bot ? (["bot"] as const) : []),
    ...(emails.some(isNoReplyAddress) ? (["no-reply"] as const) : []),
    ...(emails.some(isNotificationAddress) ? (["notification-address"] as const) : []),
    ...(mail !== undefined && mail.n >= BULK_MIN && mail.bulk * 2 > mail.n ? (["bulk-mail"] as const) : []),
    ...(facts?.neverReplied ? (["bulk-never-replied"] as const) : []),
    ...(isAutomatedName(shown) ? (["automated-name"] as const) : []),
    // A guess from headers never outweighs mail the owner wrote them.
    ...(mail !== undefined && !ties.includes("mail") && mail.auto * 2 > mail.n ? (["auto-submitted"] as const) : []),
    ...(mail !== undefined && !ties.includes("mail") && mail.nullReturn * 2 > mail.n
      ? (["null-return-path"] as const)
      : []),
  ]
  const always = ties.filter((tie) => (ALWAYS_SHOWN as readonly string[]).includes(tie))
  if (always.length > 0) return { kind: "person", signals: ties }
  // One mailbox's newsletter signal must not hide someone the owner talks to in a private chat.
  if (!keptByOwner && automated.length > 0 && (facts?.bot || !facts?.twoWay))
    return { kind: "automated", signals: automated }
  const organization: KindSignal[] = [
    ...(facts?.organization ? (["organization"] as const) : []),
    ...(emails.length > 0 && emails.every((one) => isRoleAddress(one) && !isPersonLikeRoleAddress(one))
      ? (["role-address"] as const)
      : []),
    ...(isCompanyName(shown) ? (["company-name"] as const) : []),
  ]
  if (organization.length > 0) return { kind: "organization", signals: organization }
  if (!isReadable(shown)) return { kind: "unsorted", signals: ["no-name"] }
  if (ties.length === 0) return { kind: "stranger", signals: ["no-tie"] }
  return { kind: "person", signals: ties }
}

/**
 * A program's signal the owner never wrote against, on a person whose every identity is the program's: a person who
 * also has a human's identity linked stays a person with the mark.
 */
const isProgram = (
  { kind, signals }: { kind: PersonKind; signals: (ShownBecause | KindSignal)[] },
  facts: Facts | undefined,
  ties: ShownBecause[],
): boolean =>
  kind === "automated" &&
  facts !== undefined &&
  signals.some((signal) => (PROGRAM_SIGNALS as readonly string[]).includes(signal)) &&
  (facts.bot || (!facts.twoWay && !ties.includes("mail"))) &&
  (facts.identities === 1 || facts.programIdentities === facts.identities)

/**
 * The owner ruled on 2026-11-25 that a sender who only sends a newsletter is a bot, a human author too: all their mail
 * came as a list's, and they and the owner never exchanged a word. Any tie keeps them a person.
 */
const mayBeNewsletterOnly = (facts: Facts | undefined, ties: ShownBecause[], mail: MailCounts | undefined) =>
  facts !== undefined &&
  mail !== undefined &&
  ties.length === 0 &&
  !facts.bot &&
  !facts.twoWay &&
  facts.messages === 0 &&
  facts.notMail === 0 &&
  mail.n > 0 &&
  mail.listed === mail.n

/** A candidate whose mail came through a discussion list writes to a group, not to subscribers. */
const newsletterOnlyOf = (database: CacheDatabase, candidates: readonly number[]): Set<number> => {
  const sent = sentMailOf(database, candidates)
  return new Set(candidates.filter((id) => (sent.get(id) ?? []).every((one) => !one.discussionList)))
}

const deadlines = new WeakMap<CacheDatabase, { until: number; limitMs: number }>()

const inTime = (database: CacheDatabase): void => {
  const deadline = deadlines.get(database)
  if (deadline !== undefined && Date.now() > deadline.until) outOfTime(deadline.limitMs)
}

const timed = <T>(database: CacheDatabase, limitMs: number | undefined, work: () => T): T => {
  if (limitMs === undefined) return work()
  deadlines.set(database, { until: Date.now() + limitMs, limitMs })
  try {
    return work()
  } finally {
    deadlines.delete(database)
  }
}

/** Each person with their kind, contact and counts; the last contact is added for the page alone. */
const classified = (
  database: CacheDatabase,
  people: readonly Candidate[],
  scope: Scope,
  reasons = shownReasons(database, scope === "all" ? undefined : scope),
): Classified[] => {
  inTime(database)
  const facts = factsOf(database, scope)
  inTime(database)
  const test = hiddenTestPeople(database)
  const ownerPeople = ownerPeopleOf(database)
  const tasks = countsOf(database, TASK_COUNTS, mergedAssignees(database))
  inTime(database)
  const mail = new Map(
    database
      .prepare(MAIL_COUNTS(scope))
      .all(...scopeParams(scope))
      .map((row) => [
        Number(row.person),
        {
          n: Number(row.n),
          bulk: Number(row.bulk),
          auto: Number(row.auto),
          nullReturn: Number(row.null_return),
          listed: Number(row.listed),
        },
      ]),
  )
  inTime(database)
  const newsletters = newsletterOnlyOf(
    database,
    people.flatMap(({ id, owner }) =>
      !owner &&
      !ownerPeople.has(id) &&
      !test.has(id) &&
      mayBeNewsletterOnly(facts.get(id), reasons.get(id) ?? [], mail.get(id))
        ? [id]
        : [],
    ),
  )
  return people.map(({ id, name, owner }) => {
    const own = facts.get(id)
    const contact = { username: own?.username ?? null, phone: own?.phone ?? null, email: own?.email ?? null }
    const shown = displayName(name, { ...contact, name: own?.name ?? null })
    const ties = reasons.get(id) ?? []
    const kept = ownerPeople.has(id)
    const worked = kindOf(shown, own, ties, mail.get(id), test.has(id), kept, newsletters.has(id))
    const program = !kept && !owner && worked.kind !== "test" && isProgram(worked, own, ties)
    const botReason = program
      ? worked.signals.filter((signal) => signal !== NEWSLETTER_ONLY).join(", ")
      : newsletters.has(id)
        ? NEWSLETTER_ONLY
        : undefined
    return {
      id,
      ...(botReason === undefined ? {} : { move: "bot" as const, botReason }),
      nameOrder: nameOrderOf(shown),
      person: `person:${id}`,
      name,
      displayName: shown,
      kind: worked.kind,
      kindSignals: worked.signals,
      owner,
      tasks: tasks.get(id) ?? 0,
      contact:
        contact.phone ?? contact.email ?? (contact.username === null ? null : `@${contact.username.replace(/^@/, "")}`),
      ...contact,
      usernameSource: own?.usernameSource ?? null,
      messagesFrom: (own?.messages ?? 0) + (mail.get(id)?.n ?? 0),
      ties,
      emails: own?.emails ?? [],
      twoWay: own?.twoWay ?? false,
    }
  })
}

const withLastContact = (
  database: CacheDatabase,
  people: Classified[],
  known?: Map<number, number>,
): ListedPerson[] => {
  const at =
    known ??
    lastContacts(
      database,
      people.map(({ id }) => id),
    )
  inTime(database)
  const sent = sentMailOf(
    database,
    people.map(({ id }) => id),
  )
  return people.map(({ id, nameOrder: _, emails, twoWay, move: __, botReason: ___, ...person }) => {
    const time = at.get(id)
    const { ties } = person
    return {
      ...person,
      lastContact: time === undefined ? null : new Date(time).toISOString(),
      ...senderSignalsOf(sent.get(id) ?? [], {
        addresses: emails,
        ownerWrote: twoWay || ties.includes("mail"),
        chatted: ties.includes("chat") || ties.includes("small-group"),
      }),
    }
  })
}

/** Sorted as read, case and accents aside; a name with nothing to read goes last. */
const nameOrderOf = (shown: string | null) => `${isReadable(shown) ? 0 : 1}${fold(shown ?? "")}`

const byName = (a: Classified, b: Classified) =>
  a.nameOrder < b.nameOrder ? -1 : a.nameOrder > b.nameOrder ? 1 : a.id - b.id

/**
 * Bump when what decides a kind, a name's order or a count changes in code (the word lists, `BULK_MIN`, the ties):
 * every stored one is worked out again on the next list.
 */
const KIND_RULES = "11"
const RULES_KEY = "people.kind_rules"
/** Past this many people to work out, one pass over everyone beats a lookup per person. */
const WHOLE_PASS = 20_000
/**
 * People one read of the kind pass works out at most. The pass holds every fact of the people it reads at once: all
 * 131,000 of a synthetic store in one read kept 340 MB of heap and lifted the process by 420 MB; 5,000 a read kept
 * 53 MB and lifted it by 220 MB, in 11 s instead of 6 s (cli-testing `performance/store/serve-memory`).
 */
export const PASS_CHUNK = 5_000
/** People one write keeps at most: storing a kind is one row each. */
export const PERSONS_PER_WRITE = 500
/**
 * Rows one write of kept kinds may change. A person moved onto a bot clears the type of each of their mails through a
 * trigger, so a newsletter sender with years of mail costs thousands of rows and a write counts those, not people. One
 * sender over the budget goes alone.
 */
const KEPT_ROWS_PER_WRITE = 5_000
/** People one write works out under the lock when the store is too busy for a read without it: under 50 ms on 30,000. */
const SLICE_UNDER_LOCK = 200
/** Rows one write marks for working out again after the rules changed: one column of each, by key. */
const FORGET_PER_WRITE = 2_000
const TRIES = 3

const dataVersion = (database: CacheDatabase): number =>
  Number(Object.values(database.prepare("PRAGMA data_version").get() ?? {})[0])

const rulesOf = (database: CacheDatabase): string | undefined => {
  const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(RULES_KEY)
  return row === undefined ? undefined : String(row.value)
}

const candidateOf = (row: Record<string, unknown>): Candidate => ({
  id: Number(row.id),
  name: row.name == null ? null : String(row.name),
  owner: Number(row.owner) === 1,
})

/** Stored for a person a merge emptied, so a list leaves them out without asking each person. */
const MERGED = "merged"

interface Worked extends Omit<Classified, "kind"> {
  kind: PersonKind | typeof MERGED
  lastContact: number | undefined
}

/** The people the triggers left without a kind, worked out; `undefined` for none. `most` takes the first so many. */
const workOut = (database: CacheDatabase, most?: number): Worked[] | undefined => {
  const rows = database
    .prepare(
      `SELECT id, name, owner, ${mergedAwaySql("p")} AS merged FROM persons p WHERE kind IS NULL` +
        (most === undefined ? "" : ` ORDER BY id LIMIT ${most}`),
    )
    .all()
  if (rows.length === 0) return undefined
  const merged = new Set(rows.filter((row) => Number(row.merged) === 1).map((row) => Number(row.id)))
  const stale = rows.map(candidateOf)
  const scope: Scope = stale.length > WHOLE_PASS ? "all" : stale.map(({ id }) => id)
  const contacts = lastContacts(database, scope)
  const worked = classified(database, stale, scope).map(
    (person): Worked => ({
      ...person,
      kind: merged.has(person.id) ? MERGED : person.kind,
      lastContact: contacts.get(person.id),
    }),
  )
  return worked
}

/** Groups people with their bots and organizations, and stores what was worked out of them. The caller holds the lock. */
const keep = (database: CacheDatabase, worked: Worked[], holders: DomainHolders | undefined, at: number): void => {
  const bots: Sorted[] = []
  for (const person of worked)
    if (person.move === "bot" && person.kind !== MERGED) {
      bots.push({
        id: ruleToBot(database, person.id, person.botReason ?? person.kindSignals.join(", "), at),
        displayName: person.displayName,
        holds: true,
        bot: true,
      })
      person.kind = MERGED
    }
  const keptAsPeople = ownerPeopleOf(database)
  groupByDomain(
    database,
    [
      ...bots,
      ...worked
        .filter((person) => !person.owner && person.kind !== MERGED && person.kind !== "test")
        .map((person) => ({
          id: person.id,
          displayName: person.displayName,
          holds:
            !keptAsPeople.has(person.id) &&
            person.kind === "organization" &&
            person.kindSignals.includes("role-address"),
        })),
    ],
    at,
    holders,
  )
  const row = database.prepare(
    "UPDATE persons SET kind = ?, name_order = ?, messages_from = ?, task_count = ?, last_contact = ? WHERE id = ?",
  )
  for (const person of worked)
    row.run(person.kind, person.nameOrder, person.messagesFrom, person.tasks, person.lastContact ?? null, person.id)
}

const current = (database: CacheDatabase): boolean =>
  rulesOf(database) === KIND_RULES &&
  database.prepare("SELECT 1 FROM persons WHERE kind IS NULL LIMIT 1").get() === undefined

/**
 * New rules make every stored kind stale: cleared in parts, then the rules noted. A run cut in between clears them
 * again, which is cheap; the people pass then works on the cleared ones as on any a sync leaves.
 */
const forgetKinds = (database: CacheDatabase): void => {
  const clear = database.prepare(
    "UPDATE persons SET kind = NULL WHERE id IN (SELECT id FROM persons WHERE id > ? ORDER BY id LIMIT ?) RETURNING id",
  )
  for (let after = 0; ; letWaitersIn()) {
    const ids = writeBatch(database, () => clear.all(after, FORGET_PER_WRITE).map((row) => Number(row.id)))
    if (ids.length === 0) break
    after = ids.reduce((top, id) => Math.max(top, id), after)
  }
  writeBatch(database, () =>
    database
      .prepare(
        "INSERT INTO store_settings (key, value, at) VALUES (?, ?, ?) " +
          "ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at",
      )
      .run(RULES_KEY, KIND_RULES, Date.now()),
  )
}

/**
 * Keeps what was worked out in parts, one write each, each only while no other process wrote since it was read: such a
 * write may change what decides the kind of someone not kept yet, and the triggers cannot clear a kind that is still
 * clear. Answers how many parts were kept and whether that was all; the people left keep no kind.
 */
const keepInParts = (database: CacheDatabase, worked: Worked[], holders: DomainHolders, before: number) => {
  const parts = partsOf(worked)
  for (const [n, part] of parts.entries()) {
    if (n > 0) letWaitersIn()
    const kept = writeBatch(database, () => {
      if (dataVersion(database) !== before) return false
      keep(database, part, holders, Date.now())
      return true
    })
    if (!kept) return { kept: n, all: false }
  }
  return { kept: parts.length, all: true }
}

/**
 * On a store other processes write to all the time, a read of the whole pass is outdated before its first write. Then
 * each write works out and keeps a few people under the lock, which always gets through: a short hold each.
 */
const staleCount = (database: CacheDatabase): number =>
  Number(database.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n)

const keepUnderLock = (database: CacheDatabase): boolean => {
  const most = staleCount(database)
  for (let slice = 0; slice < most; slice++) {
    if (slice > 0) letWaitersIn()
    const more = writeBatch(database, () => {
      const [part] = partsOf(workOut(database, SLICE_UNDER_LOCK) ?? [])
      if (part !== undefined) keep(database, part, undefined, Date.now())
      return part !== undefined
    })
    if (!more) return true
  }
  return current(database)
}

/** A move onto a bot writes the bot, its identity, the link it leaves and the log, besides the mail. */
const BOT_MOVE_ROWS = 10

const rowsOf = (person: Worked): number => (person.move === "bot" ? BOT_MOVE_ROWS + person.messagesFrom : 1)

const partsOf = (worked: readonly Worked[]): Worked[][] => {
  const parts: Worked[][] = []
  let part: Worked[] = []
  let rows = 0
  for (const person of worked) {
    const cost = rowsOf(person)
    if (part.length > 0 && (part.length === PERSONS_PER_WRITE || rows + cost > KEPT_ROWS_PER_WRITE)) {
      parts.push(part)
      part = []
      rows = 0
    }
    part.push(person)
    rows += cost
  }
  if (part.length > 0) parts.push(part)
  return parts
}

/**
 * Works out and keeps the kind, name order and counts of every person whose stored ones the triggers cleared.
 * The work reads the whole store and runs without the write lock, `chunk` people per read; what it found is kept in
 * short writes, so an import that leaves tens of thousands of people to work out never holds the lock for seconds. A
 * read that another process's write outdates before anything is kept gives way to small slices worked out under the
 * lock. Answers whether every stored one is current.
 */
export const storeKinds = (database: CacheDatabase, { chunk = PASS_CHUNK }: { chunk?: number } = {}): boolean => {
  if (isQueryOnly(database)) return current(database)
  assertOutsideWrite(database)
  // A 1.0 build keeps the kinds of the people it sorts onto a bot, so nothing else would bring their bot here.
  if (hasLegacyBots(database)) writeBatch(database, () => settleLegacyBots(database, Date.now()))
  const mail = read(database, () => newsletterBotsMail(database))
  if (mail !== undefined) writeBatch(database, () => settleNewsletterBots(database, mail, Date.now()))
  if (current(database)) return true
  if (rulesOf(database) !== KIND_RULES) forgetKinds(database)
  const back = read(database, () => botsBack(database))
  if (back.length > 0) writeBatch(database, () => ruleBotsBack(database, back, Date.now()))
  // A chunk kept whole takes its people out of the stale ones; the bound only stops a store that never settles.
  const chunks = Math.ceil(staleCount(database) / chunk) + TRIES
  for (let attempt = 0, round = 0; attempt < TRIES && round < chunks; round++) {
    const before = dataVersion(database)
    const found = read(database, () => {
      const worked = workOut(database, chunk)
      return worked === undefined ? undefined : { worked, holders: holdersOf(database) }
    })
    if (found === undefined) return true
    const { kept, all } = keepInParts(database, found.worked, found.holders, before)
    if (all) continue
    if (kept === 0) break
    attempt++
  }
  return keepUnderLock(database)
}

const STORED_ORDER: Record<PeopleSort, string> = {
  interactions: "p.messages_from DESC, ",
  tasks: "p.task_count DESC, ",
  recent: "coalesce(p.last_contact, 0) DESC, ",
  name: "",
}

const noCounts = (): Record<PersonKind, number> =>
  Object.fromEntries(PERSON_KINDS.map((one) => [one, 0])) as Record<PersonKind, number>

const storedCounts = (database: CacheDatabase, filter: { sql: string; params: SqlValue[] }) => {
  const counts = noCounts()
  for (const row of database
    .prepare(`SELECT p.kind, count(*) AS n FROM persons p WHERE p.kind <> '${MERGED}'${filter.sql} GROUP BY 1`)
    .all(...filter.params))
    if ((PERSON_KINDS as readonly unknown[]).includes(row.kind)) counts[row.kind as PersonKind] = Number(row.n)
  return counts
}

/** Everyone but test data, which `all` leaves out as every list does. */
const allOf = (counts: Record<PersonKind, number>): number =>
  Object.entries(counts).reduce((sum, [kind, n]) => (kind === "test" ? sum : sum + n), 0)

const checked = (database: CacheDatabase, options: PeopleListOptions) => {
  const { kind = "person", sort = "interactions" } = options
  if (kind !== "all" && !PERSON_KINDS.includes(kind))
    throw new CliError("validation_error", `a person's kind is one of ${PERSON_KINDS.join(", ")} or all, got "${kind}"`)
  if (!PEOPLE_SORTS.includes(sort))
    throw new CliError("validation_error", `people sort by ${PEOPLE_SORTS.join(", ")}, got "${sort}"`)
  const filter = matching(database, options.query)
  if (options.withoutSourceStrangers) filter.sql += ` AND NOT ${SOURCE_STRANGER("p")}`
  return { kind, sort, filter }
}

/** How many people of each kind match the query, every kind at once. */
export const countPeople = (database: CacheDatabase, query?: string): Record<PersonKind, number> => {
  const filter = matching(database, query)
  return storeKinds(database) ? storedCounts(database, filter) : listInMemory(database, { limit: 0, query }).counts
}

/** People of one kind, the owner first, in the order asked; `counts` says how many each kind holds. */
export const listPeople = (database: CacheDatabase, options: PeopleListOptions): PeopleList => {
  const { kind, sort, filter } = checked(database, options)
  if (!storeKinds(database)) return timed(database, options.timeLimitMs, () => listInMemory(database, options))
  const { limit, offset = 0 } = options
  return timed(database, options.timeLimitMs, () =>
    read(database, () => {
      const counts = storedCounts(database, filter)
      const total = kind === "all" ? allOf(counts) : counts[kind]
      const rows = database
        .prepare(
          `SELECT p.id, p.name, p.owner, p.last_contact FROM persons p WHERE p.kind ${kind === "all" ? "NOT IN (?, ?)" : "= ?"}` +
            `${filter.sql} ORDER BY p.owner DESC, ${STORED_ORDER[sort]}p.name_order, p.id LIMIT ? OFFSET ?`,
        )
        .all(...(kind === "all" ? [MERGED, "test"] : [kind]), ...filter.params, limit, offset)
      const page = rows.map(candidateOf)
      const contacts = new Map(
        rows.filter((row) => row.last_contact != null).map((row) => [Number(row.id), Number(row.last_contact)]),
      )
      return {
        items: withLastContact(
          database,
          classified(
            database,
            page,
            page.map(({ id }) => id),
          ),
          contacts,
        ),
        hasMore: total > offset + limit,
        total,
        counts,
      }
    }),
  )
}

/** The list worked out for every person on the call, for a read-only store whose stored kinds are not current. */
const listInMemory = (database: CacheDatabase, options: PeopleListOptions): PeopleList => {
  const { kind, sort, filter } = checked(database, options)
  const { limit, offset = 0 } = options
  const candidates = database
    .prepare(`SELECT p.id, p.name, p.owner FROM persons p WHERE NOT ${mergedAwaySql("p")}${filter.sql}`)
    .all(...filter.params)
    .map(candidateOf)
  inTime(database)
  // A search reads only the people it found; a whole list reads everyone once rather than per person.
  const everyone = classified(
    database,
    candidates,
    options.query === undefined ? "all" : candidates.map(({ id }) => id),
  )
  const counts = noCounts()
  for (const person of everyone) counts[person.kind] += 1
  const chosen = everyone.filter((person) => (kind === "all" ? person.kind !== "test" : person.kind === kind))
  // The newest contact of every person reads every message; only this order needs it.
  const recent = sort === "recent" ? lastContacts(database, "all") : undefined
  inTime(database)
  const order: (a: Classified, b: Classified) => number =
    sort === "name"
      ? byName
      : sort === "tasks"
        ? (a, b) => b.tasks - a.tasks || byName(a, b)
        : sort === "recent"
          ? (a, b) => (recent?.get(b.id) ?? 0) - (recent?.get(a.id) ?? 0) || byName(a, b)
          : (a, b) => b.messagesFrom - a.messagesFrom || byName(a, b)
  const sorted = chosen.sort((a, b) => Number(b.owner) - Number(a.owner) || order(a, b))
  return {
    items: withLastContact(database, sorted.slice(offset, offset + limit), recent),
    hasMore: sorted.length > offset + limit,
    total: sorted.length,
    counts,
  }
}

const words = (key: string | null): string[] => (key === null ? [] : key.split(" "))

/**
 * Every typed word starts a word of the name, in any order: «iv pet» finds Petrov Ivan. Script and spelling aside,
 * so «Светлана» finds Svetlana (BUG-678).
 */
const startsEach = (typed: string[], name: string | null) => {
  const own = words(variantKey(name))
  return typed.every((word) => own.some((one) => one.startsWith(word)))
}

/**
 * People whose name, or a name of one of their identities, has a word starting with each typed word, for a form
 * that adds a person: the same name first (maybe a duplicate), then those with a tie to the owner, then by name.
 */
export const similarPeople = (database: CacheDatabase, typed: string, limit: number): SimilarPerson[] => {
  const key = variantKey(typed)
  const wanted = words(key)
  const longest = words(nameKey(typed)).reduce((a, b) => (b.length > a.length ? b : a), "")
  if (longest === "") return []
  const named = new Map<number, string[]>()
  const note = (person: number, name: unknown) => {
    if (typeof name === "string") named.set(person, [...(named.get(person) ?? []), name])
  }
  // A person added by hand has no identity to search; there are few, and SQLite folds only ASCII case.
  for (const row of database
    .prepare(
      "SELECT p.id, p.name FROM persons p WHERE p.name IS NOT NULL " +
        `AND NOT EXISTS (SELECT 1 FROM identity_links l WHERE l.person_id = p.id) AND NOT ${mergedAwaySql("p")}`,
    )
    .all())
    note(Number(row.id), row.name)
  const identityRows = !isShortQuery(longest)
    ? database
        .prepare(
          "SELECT l.person_id AS person, i.name, i.username FROM identities_fts f JOIN identities i ON i.id = f.rowid " +
            "JOIN identity_links l ON l.identity_id = i.id WHERE identities_fts MATCH ?",
        )
        .all(spellings(longest).map(trigramPart).join(" OR "))
    : database
        .prepare(
          "SELECT l.person_id AS person, i.name, i.username FROM identities i " +
            "JOIN identity_links l ON l.identity_id = i.id WHERE i.name_folded LIKE ? ESCAPE '\\'",
        )
        .all(`%${fold(longest).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
  for (const row of identityRows) {
    note(Number(row.person), row.name)
    note(Number(row.person), row.username)
  }
  const found = [...named]
    .filter(([, names]) => names.some((name) => startsEach(wanted, name)))
    .map(([person, names]) => ({
      person,
      name: names[0] ?? "",
      same: names.some((name) => variantKey(name) === key),
    }))
  if (found.length === 0) return []
  const ties = shownReasons(database)
  const chosen = found
    .sort(
      (a, b) =>
        Number(b.same) - Number(a.same) ||
        Number(ties.has(b.person)) - Number(ties.has(a.person)) ||
        a.name.localeCompare(b.name) ||
        a.person - b.person,
    )
    .slice(0, limit)
  const sameName = new Map(chosen.map(({ person, same }) => [person, same]))
  const people = database
    .prepare("SELECT id, name, owner FROM persons WHERE id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify([...sameName.keys()]))
    .map((row) => ({
      id: Number(row.id),
      name: row.name == null ? null : String(row.name),
      owner: Number(row.owner) === 1,
    }))
  const byId = new Map(people.map((person) => [person.id, person]))
  const ordered = [...sameName.keys()].flatMap((id) => byId.get(id) ?? [])
  const rows = classified(database, ordered, [...sameName.keys()], ties).filter(
    ({ kind, move }) => kind !== "test" && move === undefined,
  )
  const same = rows.map(({ id }) => sameName.get(id) === true)
  return withLastContact(database, rows).map((person, at) => ({ ...person, sameName: same[at] === true }))
}
