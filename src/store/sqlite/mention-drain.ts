import {
  findLinks,
  findMentions,
  MENTION_KINDS,
  MENTION_VERSIONS,
  type MentionKind,
  oneTrackedLinkPerSite,
  telegramTarget,
  trackerKeyCandidates,
} from "../../domain/mentions.js"
import { findNames, findUnknownNames, type KnownPerson, nameIndex } from "../../domain/person-names.js"
import { createStemmer } from "../../search/stem.js"
import type { CacheDatabase, CacheStatement } from "../driver.js"
import { mentionField, mentionText } from "./lucene-fields.js"
import { currentPerson } from "./merged-persons.js"
import { storePhoneCountries } from "./phone-countries.js"
import { placeOf } from "./place-key.js"

/** Mentions a store write finds before it commits: an older binary may have queued thousands. */
export const DRAIN_ON_WRITE = 500
const METHOD = "rules"

type Decision = { status: unknown; target_type: unknown; target_id: unknown; author: unknown }

/**
 * The stored Telegram chat or account a `t.me` link names, as a rules decision; nothing for any other link. Never a
 * chat of another messenger that happens to share the username.
 */
export const telegramLink = (database: CacheDatabase) => {
  const chat = database.prepare(
    "SELECT 'linked' AS status, 'chat' AS target_type, c.id AS target_id, 'rules' AS author FROM chats c " +
      "JOIN accounts a ON a.id = c.account_id WHERE a.provider = 'telegram' " +
      "AND ((? IS NOT NULL AND lower(c.username) = lower(?)) OR c.external_id = ?) ORDER BY c.id LIMIT 1",
  )
  const account = database.prepare(
    "SELECT 'linked' AS status, 'identity' AS target_type, id AS target_id, 'rules' AS author FROM identities " +
      "WHERE provider = 'telegram' AND lower(username) = lower(?) ORDER BY id LIMIT 1",
  )
  return (value: string): Decision | undefined => {
    const target = telegramTarget(value)
    if (!target) return undefined
    const username = "username" in target ? target.username : null
    return (chat.get(username, username, "chatId" in target ? target.chatId : null) ??
      (username ? account.get(username) : undefined)) as Decision | undefined
  }
}

/**
 * What a new mention starts as when nothing was decided where it was written: dismissed if its value was
 * dismissed anywhere, linked when the value already has an original — an identity a person or an organization owns for a phone
 * or an address, the stored document for a document id, the place for a confirmed address.
 */
const originalOf = (database: CacheDatabase) => {
  const dismissed = database.prepare(
    "SELECT status, NULL AS target_type, NULL AS target_id, author FROM mentions " +
      "WHERE kind = ? AND value = ? AND status = 'dismissed' LIMIT 1",
  )
  const identity = database.prepare(
    "SELECT 'linked' AS status, 'identity' AS target_type, i.id AS target_id, 'rules' AS author FROM identities i " +
      "WHERE i.provider = ? AND i.external_id = ? AND (EXISTS (SELECT 1 FROM identity_links l WHERE l.identity_id = i.id) " +
      "OR EXISTS (SELECT 1 FROM organization_identities o WHERE o.identity_id = i.id))",
  )
  const telegram = telegramLink(database)
  const document = database.prepare(
    "SELECT 'linked' AS status, 'document' AS target_type, id AS target_id, 'rules' AS author FROM documents " +
      "WHERE json_extract(front_matter, '$.fileId') = ? AND deleted_at IS NULL ORDER BY id LIMIT 1",
  )
  const place = placeOf(database)
  const byKind: Partial<Record<MentionKind, (value: string) => unknown>> = {
    phone: (value) => identity.get("phone", value),
    email: (value) => identity.get("email", value),
    document: (value) => document.get(value),
    url: telegram,
    place: (value) => {
      const id = place(value)
      return id === undefined ? undefined : { status: "linked", target_type: "place", target_id: id, author: "rules" }
    },
  }
  return (kind: MentionKind, value: string, issue?: () => number | undefined): Decision | undefined => {
    const decided = dismissed.get(kind, value) as Decision | undefined
    if (decided || kind !== "tracker-key") return decided ?? (byKind[kind]?.(value) as Decision | undefined)
    const id = issue?.()
    return id === undefined
      ? undefined
      : { status: "linked", target_type: "tracker_item", target_id: id, author: METHOD }
  }
}

const SCOPE_OF: Partial<Record<SourceType, string>> = {
  message:
    "SELECT coalesce(c.scope, a.scope) AS scope FROM messages m JOIN chats c ON c.id = m.chat_id " +
    "JOIN accounts a ON a.id = m.account_id WHERE m.id = ?",
  attachment:
    "SELECT coalesce(c.scope, a.scope) AS scope FROM attachments t JOIN messages m ON m.id = t.attachable_id " +
    "JOIN chats c ON c.id = m.chat_id JOIN accounts a ON a.id = m.account_id " +
    "WHERE t.id = ? AND t.attachable_type = 'message'",
  document: "SELECT a.scope FROM documents d JOIN accounts a ON a.id = d.account_id WHERE d.id = ?",
  email: "SELECT a.scope FROM emails e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?",
  tracker_item: "SELECT a.scope FROM tracker_items t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?",
}

export const TEAM_KEYS =
  "SELECT DISTINCT key_folded AS key FROM tracker_items " +
  "WHERE account_id = ? AND kind = 'team' AND deleted_at IS NULL AND out_of_scope_at IS NULL AND key_folded IS NOT NULL"

/** `kind = 'issue'` is written out, or SQLite cannot use the partial index on `key_folded`. */
export const ISSUE_OF_KEY =
  "SELECT id FROM tracker_items WHERE account_id = ? AND kind = 'issue' AND key_folded = ? AND deleted_at IS NULL " +
  "AND out_of_scope_at IS NULL"

/**
 * Issue keys as tracker accounts hold them: a key is written only when a team of an account of the text's scope has
 * its team key, and links to the one live issue with it in those accounts; two issues, in two accounts, link neither
 * (WC-DATA-6). A text with no scope, a note, is read against every tracker account. Read when first asked: a store
 * with no tracker pays nothing.
 */
export const trackerKeys = (database: CacheDatabase) => {
  let accounts: { id: number; scope: string; teams: Set<string> }[] | undefined
  const teams = database.prepare(TEAM_KEYS)
  const issue = database.prepare(ISSUE_OF_KEY)
  const holding = (scope: string | null, team: string) => {
    accounts ??= database
      .prepare(
        "SELECT a.id, a.scope FROM accounts a WHERE EXISTS " +
          "(SELECT 1 FROM tracker_items t WHERE t.account_id = a.id AND t.kind = 'team')",
      )
      .all()
      .map((row) => ({
        id: Number(row.id),
        scope: String(row.scope),
        teams: new Set(teams.all(Number(row.id)).map((one) => String(one.key))),
      }))
    return accounts.filter((one) => (scope === null || one.scope === scope) && one.teams.has(team))
  }
  return {
    known: (scope: string | null, team: string) => holding(scope, team).length > 0,
    issue: (scope: string | null, team: string, key: string): number | undefined => {
      const ids = holding(scope, team).flatMap((one) => issue.all(one.id, key).map((row) => Number(row.id)))
      return ids.length === 1 ? ids[0] : undefined
    },
  }
}

/**
 * People whose names are looked for: not the owner, and only people met in a messenger, a meeting or a confirmed
 * phone. Thousands of persons can exist only as an e-mail sender, and their names look mostly like companies and
 * mailing lists. An account's own identity is the owner's, even when the store has not linked it yet. The owner's
 * own name for a contact is that person's name too, and each word of it a name alone.
 */
export const knownPeople = (database: CacheDatabase): KnownPerson[] => {
  const own = "EXISTS (SELECT 1 FROM accounts a WHERE a.provider = i.provider AND a.external_id = i.external_id)"
  const rows = database
    .prepare(
      "WITH met AS (SELECT DISTINCT l.person_id AS id FROM identity_links l JOIN identities i ON i.id = l.identity_id " +
        `JOIN persons p ON p.id = l.person_id WHERE p.owner = 0 AND i.provider <> 'email' AND coalesce(i.bot, 0) = 0 ` +
        `AND NOT ${own}) ` +
        "SELECT p.id, p.name, 0 AS alias FROM persons p JOIN met ON met.id = p.id WHERE p.name IS NOT NULL " +
        "UNION SELECT l.person_id, i.name, 0 FROM identity_links l JOIN identities i ON i.id = l.identity_id " +
        `JOIN met ON met.id = l.person_id WHERE i.name IS NOT NULL AND i.provider <> 'email' AND NOT ${own} ` +
        "UNION SELECT a.aliasable_id, a.name, 1 FROM aliases a JOIN persons p ON p.id = a.aliasable_id " +
        "WHERE a.aliasable_type = 'person' AND p.owner = 0 " +
        "UNION SELECT l.person_id, a.name, 1 FROM aliases a JOIN identity_links l ON l.identity_id = a.aliasable_id " +
        "JOIN met ON met.id = l.person_id WHERE a.aliasable_type = 'identity'",
    )
    .all()
  const people = new Map<number, KnownPerson>()
  const owners = new Set(
    database
      .prepare("SELECT id FROM persons WHERE owner = 1")
      .all()
      .map((row) => Number(row.id)),
  )
  for (const row of rows) {
    // Only a person's own alias can sit on a merged-away person; it names whoever that person is now.
    const id = Number(row.alias) ? currentPerson(database, Number(row.id)) : Number(row.id)
    if (owners.has(id)) continue
    const person = people.get(id) ?? { id, names: [], aliases: [] }
    ;(Number(row.alias) ? (person.aliases as string[]) : person.names).push(String(row.name))
    people.set(id, person)
  }
  return [...people.values()]
}

// `outgoing` is a flag: 0, 1 or unknown.
const OUTGOING = ["outgoing = 0", "outgoing = 1", "outgoing IS NULL"]

/**
 * The chat's senders, one seek each in `messages_by_chat_id_outgoing_sender_identity_id` per `outgoing` value: reading
 * every message of a large chat took seconds, inside the write that saved a page of it.
 */
const SENDERS = OUTGOING.map(
  (outgoing, n) =>
    `s${n}(id) AS (SELECT -1 UNION ALL SELECT (SELECT min(sender_identity_id) FROM messages ` +
    `WHERE chat_id = ? AND ${outgoing} AND sender_identity_id > s${n}.id) FROM s${n} WHERE s${n}.id IS NOT NULL)`,
).join(", ")

/** Who wrote in a chat, as people: a name alone is linked by rule only to someone the chat already holds. */
export const participants = (database: CacheDatabase) => {
  const query = database.prepare(
    `WITH RECURSIVE ${SENDERS} SELECT DISTINCT l.person_id FROM identity_links l WHERE l.identity_id IN ` +
      `(${OUTGOING.map((_, n) => `SELECT id FROM s${n}`).join(" UNION ")})`,
  )
  const cached = new Map<number, Set<number>>()
  return (chat: number): Set<number> => {
    // Plain `?` once per sender walk: node:sqlite before Node 22.23 binds no numbered `?N` from a list of values.
    const known =
      cached.get(chat) ?? new Set(query.all(...OUTGOING.map(() => chat)).map((row) => Number(row.person_id)))
    cached.set(chat, known)
    return known
  }
}

// An issue's links follow its text, one per line, so a pull request's URL finds the issue by the `url` index.
const TRACKER_TEXT =
  "CASE kind WHEN 'comment' THEN body ELSE title || char(10) || coalesce(body, '') || coalesce((SELECT char(10) || " +
  "group_concat(json_extract(l.value, '$.url'), char(10)) FROM json_each(data, '$.links') l), '') END"

/** Where mentions are read from: a message's own text, its files and voice notes, documents, notes, mail and tracker items. */
export const SOURCES = {
  message: {
    count: "SELECT count(*) AS n FROM messages WHERE deleted_at IS NULL",
    page: "SELECT id, text, 'text' AS field, chat_id FROM messages WHERE id > ? AND deleted_at IS NULL ORDER BY id LIMIT ?",
    one: "SELECT text, 'text' AS field, chat_id FROM messages WHERE id = ? AND deleted_at IS NULL",
  },
  attachment: {
    count:
      "SELECT count(*) AS n FROM attachments a JOIN messages m ON m.id = a.attachable_id " +
      `WHERE a.attachable_type = 'message' AND coalesce(${mentionText("a")}, '') <> '' AND m.deleted_at IS NULL`,
    page:
      `SELECT a.id, ${mentionText("a")} AS text, ${mentionField("a")} AS field, ` +
      "m.chat_id FROM attachments a JOIN messages m ON m.id = a.attachable_id WHERE a.id > ? AND a.attachable_type = 'message' " +
      `AND coalesce(${mentionText("a")}, '') <> '' AND m.deleted_at IS NULL ORDER BY a.id LIMIT ?`,
    one:
      `SELECT ${mentionText("a")} AS text, ${mentionField("a")} AS field, ` +
      "m.chat_id FROM attachments a JOIN messages m ON m.id = a.attachable_id WHERE a.id = ? AND a.attachable_type = 'message' " +
      `AND ${mentionText("a")} IS NOT NULL AND m.deleted_at IS NULL`,
  },
  // Texts outside a chat: no one wrote them in a chat, so a name in them is never linked by rule.
  document: {
    count: "SELECT count(*) AS n FROM documents WHERE deleted_at IS NULL AND coalesce(body, '') <> ''",
    page:
      "SELECT id, body AS text, 'text' AS field, NULL AS chat_id FROM documents WHERE id > ? AND deleted_at IS NULL " +
      "AND coalesce(body, '') <> '' ORDER BY id LIMIT ?",
    one: "SELECT body AS text, 'text' AS field, NULL AS chat_id FROM documents WHERE id = ? AND deleted_at IS NULL",
  },
  note: {
    count: "SELECT count(*) AS n FROM notes WHERE deleted_at IS NULL AND coalesce(body, '') <> ''",
    page:
      "SELECT id, body AS text, 'text' AS field, NULL AS chat_id FROM notes WHERE id > ? AND deleted_at IS NULL " +
      "AND coalesce(body, '') <> '' ORDER BY id LIMIT ?",
    one: "SELECT body AS text, 'text' AS field, NULL AS chat_id FROM notes WHERE id = ? AND deleted_at IS NULL",
  },
  email: {
    count: "SELECT count(*) AS n FROM emails WHERE deleted_at IS NULL AND coalesce(body_text, '') <> ''",
    page:
      "SELECT id, body_text AS text, 'text' AS field, NULL AS chat_id FROM emails WHERE id > ? AND deleted_at IS NULL " +
      "AND coalesce(body_text, '') <> '' ORDER BY id LIMIT ?",
    one: "SELECT body_text AS text, 'text' AS field, NULL AS chat_id FROM emails WHERE id = ? AND deleted_at IS NULL",
  },
  // An issue's title and description, a comment's body. A deleted item keeps its mentions, as it may come back from
  // the trash with no new text; a reader skips deleted items.
  tracker_item: {
    count: "SELECT count(*) AS n FROM tracker_items WHERE kind IN ('issue', 'comment')",
    page:
      `SELECT id, ${TRACKER_TEXT} AS text, 'text' AS field, NULL AS chat_id FROM tracker_items ` +
      "WHERE id > ? AND kind IN ('issue', 'comment') ORDER BY id LIMIT ?",
    one: `SELECT ${TRACKER_TEXT} AS text, 'text' AS field, NULL AS chat_id FROM tracker_items WHERE id = ? AND kind IN ('issue', 'comment')`,
  },
} as const
export type SourceType = keyof typeof SOURCES
export const SOURCE_TYPES = Object.keys(SOURCES) as SourceType[]

/**
 * The kinds a source is read for, when not every kind: on a tracker's texts a phone, an address or a name would be
 * found in version numbers and in every signature (CODE.md, Mentions). Code texts add `code-ref` and `revision` here
 * once the code tables hold what they name.
 */
const KINDS_READ_BY_SOURCE: Partial<Record<SourceType, readonly MentionKind[]>> = {
  tracker_item: ["tracker-key", "url"],
}

const LINK_KINDS: readonly MentionKind[] = ["tracker-key", "url", "document"]

export const isReadFor = (type: SourceType, kind: MentionKind) => KINDS_READ_BY_SOURCE[type]?.includes(kind) ?? true

type Source = { text: string; field: string; chat: number }

export const writer = (database: CacheDatabase, now: number, kinds: readonly MentionKind[] | undefined) => {
  // Only the kinds this build finds: a later build's kinds stay when this one reads the text again.
  const scope = kinds ?? MENTION_KINDS
  // A source read for some kinds only keeps the rest, which a later build may read it for.
  const readFor = (type: SourceType) => scope.filter((kind) => isReadFor(type, kind))
  const only = (type: SourceType) =>
    ` AND kind IN (${readFor(type)
      .map(() => "?")
      .join(", ")})`
  const statements = new Map<SourceType, { existing: CacheStatement; remove: CacheStatement }>()
  const of = (type: SourceType) => {
    const made = statements.get(type) ?? {
      existing: database.prepare(
        "SELECT kind, value, start_offset, status, target_type, target_id, author, created_at FROM mentions " +
          `WHERE source_type = ? AND source_id = ?${only(type)}`,
      ),
      remove: database.prepare(`DELETE FROM mentions WHERE source_type = ? AND source_id = ?${only(type)}`),
    }
    statements.set(type, made)
    return made
  }
  // A decision on a number written without `+` was keyed on its old value; once `phone_countries` reads it as
  // +34…, its identity moves to the new value with it.
  const rekey = database.prepare(
    "UPDATE identities SET external_id = ? WHERE id = ? AND provider = 'phone' AND external_id = ? " +
      "AND NOT EXISTS (SELECT 1 FROM identities WHERE provider = 'phone' AND external_id = ?)",
  )
  // A place confirmed while its value was the street alone takes the city its address names, once read again.
  const rekeyPlace = database.prepare(
    "UPDATE places SET folded = ? WHERE id = ? AND folded = ? AND NOT EXISTS (SELECT 1 FROM places WHERE folded = ?)",
  )
  const insert = database.prepare(
    "INSERT OR IGNORE INTO mentions (kind, source_type, source_id, source_field, start_offset, end_offset, value, " +
      "domain, method, version, confidence, status, target_type, target_id, author, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const original = originalOf(database)
  const phoneCountries = storePhoneCountries(database)
  // Built when a text that is read for names comes: a tracker's save reads none.
  let index: ReturnType<typeof nameIndex> | undefined
  const names = () => (index ??= nameIndex(knownPeople(database), createStemmer()))
  const chatPeople = participants(database)
  const keys = trackerKeys(database)
  const scopes = Object.fromEntries(
    Object.entries(SCOPE_OF).map(([type, sql]) => [type, database.prepare(sql)]),
  ) as Partial<Record<SourceType, CacheStatement>>
  const found = (type: SourceType, pk: number, source: Source, read: readonly MentionKind[]) => {
    // What a key must not overlap depends on the source, not on this read: a relink that read only keys would
    // otherwise keep a key inside an address that a full read drops.
    const all = MENTION_KINDS.some((kind) => isReadFor(type, kind) && !LINK_KINDS.includes(kind))
    const ruled = (all ? findMentions(source.text, { phoneCountries }) : findLinks(source.text)).map((one) => ({
      ...one,
      decision: undefined as Decision | undefined,
      issue: undefined as (() => number | undefined) | undefined,
    }))
    const candidates = read.includes("tracker-key") ? trackerKeyCandidates(source.text) : []
    let scope: string | null | undefined
    const scopeOf = () => {
      if (scope === undefined) {
        const value = scopes[type]?.get(pk)?.scope
        scope = value == null ? null : String(value)
      }
      return scope
    }
    const issueKeys = candidates
      .filter(({ start, end }) => !ruled.some((one) => start < one.end && end > one.start))
      .filter(({ team }) => keys.known(scopeOf(), team))
      .map(({ team, ...one }) => ({
        ...one,
        kind: "tracker-key" as const,
        domain: null,
        confidence: 0.9,
        decision: undefined as Decision | undefined,
        issue: () => keys.issue(scopeOf(), team, one.value.toUpperCase()),
      }))
    if (!read.includes("person-name")) return [...ruled, ...issueKeys]
    const known = knownNames(source, names())
    // Known names first: the table keeps one name per place, and an unknown one must not take a known one's place.
    const unknown = findUnknownNames(source.text, names().stem, [...ruled, ...issueKeys, ...known]).map(
      ({ people: _, ...one }) => ({
        ...one,
        kind: "person-name" as const,
        domain: null,
        // A name is decided where it is written: a dismissed «Вера» elsewhere says nothing about this one.
        decision: { status: "found", target_type: null, target_id: null, author: null } as Decision,
      }),
    )
    return [...ruled, ...issueKeys, ...known, ...unknown]
  }
  const knownNames = (source: Source, index: ReturnType<typeof nameIndex>) =>
    findNames(source.text, index).map(({ people, ...one }) => {
      // One person can be a row per messenger until merged, so a name often fits several: the one who wrote
      // in this chat settles it, if only one did.
      const here = people.filter((one) => chatPeople(source.chat).has(one))
      const [person] = here
      const settled = here.length === 1 && person !== undefined
      return {
        ...one,
        kind: "person-name" as const,
        domain: null,
        decision: settled
          ? { status: "linked", target_type: "person", target_id: person, author: METHOD }
          : { status: "found", target_type: null, target_id: null, author: null },
      }
    })
  return (type: SourceType, pk: number, source: Source | null): number => {
    const read = readFor(type)
    const rows = of(type).existing.all(type, pk, ...read)
    const decided = rows.filter((row) => row.status !== "found" && row.author !== METHOD)
    const kept = new Map<string, (typeof decided)[number]>(decided.map((row) => [`${row.kind}\u0000${row.value}`, row]))
    const keptHere = new Map<string, (typeof decided)[number]>(
      decided.map((row) => [`${row.kind}\u0000${row.start_offset}`, row]),
    )
    // A row found again keeps when it was first found, so a rebuild does not make it new for `mentions list --new`.
    const firstFound = new Map(rows.map((row) => [`${row.kind}\u0000${row.start_offset}`, Number(row.created_at)]))
    of(type).remove.run(type, pk, ...read)
    if (source === null) return 0
    let written = 0
    const all = found(type, pk, source, read)
    for (const one of type === "email" ? oneTrackedLinkPerSite(all) : all) {
      if (!read.includes(one.kind)) continue
      const here = `${one.kind}\u0000${one.start}`
      const moved =
        (one.kind === "phone" || one.kind === "place") && !kept.has(`${one.kind}\u0000${one.value}`)
          ? keptHere.get(here)
          : undefined
      if (moved?.target_type === "identity")
        rekey.run(one.value, Number(moved.target_id), String(moved.value), one.value)
      if (moved?.target_type === "place")
        rekeyPlace.run(one.value, Number(moved.target_id), String(moved.value), one.value)
      const decision =
        kept.get(`${one.kind}\u0000${one.value}`) ??
        moved ??
        one.decision ??
        original(one.kind, one.value, "issue" in one ? one.issue : undefined)
      written += Number(
        insert.run(
          one.kind,
          type,
          pk,
          source.field,
          one.start,
          one.end,
          one.value,
          one.domain,
          METHOD,
          MENTION_VERSIONS[one.kind],
          one.confidence,
          decision ? String(decision.status) : "found",
          decision?.target_type == null ? null : String(decision.target_type),
          decision?.target_id == null ? null : Number(decision.target_id),
          decision?.author == null ? null : String(decision.author),
          firstFound.get(here) ?? now,
          now,
        ).changes,
      )
    }
    return written
  }
}

export const sourceOf = (row: Record<string, unknown> | undefined): Source | null =>
  row ? { text: String(row.text), field: String(row.field), chat: Number(row.chat_id) } : null

/** Finds the mentions of the texts a store write queued, inside that write's transaction. */
export const drainMentions = (database: CacheDatabase, now: number, limit = DRAIN_ON_WRITE): number => {
  const queued = database
    .prepare("SELECT source_type, source_id FROM mention_pending ORDER BY source_type, source_id LIMIT ?")
    .all(limit)
    .map((row) => ({ type: String(row.source_type), pk: Number(row.source_id) }))
  if (queued.length === 0) return 0
  const write = writer(database, now, undefined)
  const read = Object.fromEntries(SOURCE_TYPES.map((type) => [type, database.prepare(SOURCES[type].one)]))
  const dequeue = database.prepare("DELETE FROM mention_pending WHERE source_type = ? AND source_id = ?")
  for (const { type, pk } of queued) {
    const known = SOURCE_TYPES.find((one) => one === type)
    if (known) write(known, pk, sourceOf(read[known]?.get(pk)))
    dequeue.run(type, pk)
  }
  return queued.length
}

/**
 * Finds the mentions of tracker items a save wrote, inside its transaction. They have no queue of their own yet;
 * CODE.md's code mention queue, filled by triggers, takes them over with the code texts.
 */
export const writeTrackerItemMentions = (database: CacheDatabase, now: number, ids: readonly number[]): void => {
  if (ids.length === 0) return
  const write = writer(database, now, undefined)
  const read = database.prepare(SOURCES.tracker_item.one)
  for (const id of ids) write("tracker_item", id, sourceOf(read.get(id)))
}

/**
 * Reads again, for issue keys alone, the texts that wrote these keys: an issue synced after them links them, and a
 * second issue with the key in another account unlinks them.
 */
export const relinkTrackerKeys = (database: CacheDatabase, now: number, keys: readonly string[]): void => {
  if (keys.length === 0) return
  const write = writer(database, now, ["tracker-key"])
  const read = Object.fromEntries(SOURCE_TYPES.map((type) => [type, database.prepare(SOURCES[type].one)]))
  const texts = database.prepare(
    "SELECT DISTINCT source_type, source_id FROM mentions WHERE kind = 'tracker-key' AND value = ?",
  )
  for (const key of new Set(keys.map((one) => one.toLowerCase())))
    for (const row of texts.all(key)) {
      const type = SOURCE_TYPES.find((one) => one === row.source_type)
      if (type) write(type, Number(row.source_id), sourceOf(read[type]?.get(Number(row.source_id))))
    }
}
