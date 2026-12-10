import { type ContentAuthor, contentAuthorIdentity, contentAuthorIdentitySql } from "../../domain/content.js"
import type { TrackerUser } from "../../domain/tracker.js"
import type { CacheDatabase } from "../driver.js"
import type { PersonFacts } from "../types.js"
import { saveAccountPeople } from "./account-people.js"
import type { ContentPerson } from "./content.js"
import { drainInvolvementQueue } from "./involvement-queue.js"
import type { StoreContext } from "./open.js"
import type { TrackerPerson } from "./tracker.js"
import { letWaitersIn, writeBatch } from "./transaction.js"

/** Set by store version 93 and deleted once the tracker users and code actors stored before it are people. */
export const SOURCE_PEOPLE_TO_FILL = "source_people_to_fill"

const trackerUserFacts = (user: TrackerUser): PersonFacts => ({
  id: user.externalId,
  name: user.name,
  username: user.handle ?? null,
  // GitHub names an app's account `<name>[bot]`; a tracker user has no other mark of one.
  isBot: /\[bot\]$/.test(user.handle ?? user.name),
  email: user.email ?? null,
})

/**
 * A tracker's users as identities its account has seen. Linking one queues the issues it took part in (trigger
 * `involvement_identity_link_ai`). Runs in the caller's write.
 */
export const ownTrackerUsers = (
  context: StoreContext,
  accountId: number,
  provider: string,
  users: readonly TrackerUser[],
): void => {
  const live = users.filter((user) => user.deleted !== true)
  if (live.length > 0) saveAccountPeople(context, accountId, provider, live.map(trackerUserFacts))
}

/**
 * A content site's authors as identities its account has seen. Linking one queues the posts they wrote (trigger
 * `involvement_identity_link_ai`). Runs in the caller's write.
 */
export const ownContentAuthors = (
  context: StoreContext,
  key: { id: number; provider: string; account: string },
  authors: readonly ContentAuthor[],
): void => {
  if (authors.length > 0)
    saveAccountPeople(
      context,
      key.id,
      key.provider,
      authors.map((author) => ({
        id: contentAuthorIdentity(key.account, author.externalId),
        name: author.name,
        username: author.slug ?? null,
        email: author.email ?? null,
      })),
    )
}

/** An account's code actors with a provider id (users and bots) that no identity stands for yet, past `after`. */
const unownedActors = (database: CacheDatabase, accountId: number, provider: string, after: number, limit: number) =>
  database
    .prepare(
      "SELECT ci.id, ci.external_id, ci.kind, ci.login, ci.name, ci.email FROM code_identities ci " +
        "WHERE ci.account_id = ? AND ci.id > ? AND ci.kind IN ('user', 'bot') AND NOT EXISTS (SELECT 1 FROM identities i " +
        "WHERE i.provider = ? AND i.external_id = ci.external_id) ORDER BY ci.id LIMIT ?",
    )
    .all(accountId, after, provider, limit)

const actorFacts = (row: Record<string, unknown>): PersonFacts => {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null)
  return {
    id: String(row.external_id),
    name: text(row.name) ?? text(row.login),
    username: text(row.login),
    isBot: row.kind === "bot",
    email: text(row.email),
  }
}

/**
 * The code actors a write stored past `after` (a `code_identities` id), as identities the account has seen. Linking
 * one queues the changes it took part in (trigger `involvement_identity_link_ai`). Runs in the caller's write.
 */
export const ownCodeActors = (context: StoreContext, accountId: number, provider: string, after: number): number => {
  const rows = unownedActors(context.database, accountId, provider, after, -1)
  if (rows.length > 0) saveAccountPeople(context, accountId, provider, rows.map(actorFacts))
  return rows.length
}

export const lastCodeIdentity = (database: CacheDatabase): number =>
  Number(database.prepare("SELECT coalesce(max(id), 0) AS id FROM code_identities").get()?.id ?? 0)

const BATCH = 100

/** Subjects one write of the fill recomputes: a short hold of the lock while the store opens. */
const DRAIN = 2_000

/**
 * Makes people of the tracker users and code actors a store held before version 93, in short writes, then queues
 * every issue and change of those accounts once and recomputes them all before the open returns: an older build
 * that writes next would drop the rows of a subject still queued, and never make them again. A failure keeps the key
 * for the next open, which starts over, and only warns.
 */
export const fillSourcePeople = (context: StoreContext, warn: (line: string) => void): number => {
  const { database } = context
  if (!database.prepare("SELECT 1 AS found FROM store_settings WHERE key = ?").get(SOURCE_PEOPLE_TO_FILL)) return 0
  let filled = 0
  try {
    const trackers = database
      .prepare(
        "SELECT a.id, a.provider FROM accounts a WHERE EXISTS (SELECT 1 FROM tracker_items t WHERE t.account_id = a.id)",
      )
      .all()
    const users = database.prepare(
      "SELECT id, data FROM tracker_items WHERE account_id = ? AND kind = 'user' AND deleted_at IS NULL AND id > ? " +
        "ORDER BY id LIMIT ?",
    )
    const unqueued = <T>(body: () => T) =>
      writeBatch(database, () => {
        const result = body()
        // The queue is filled once below: the link trigger's rows here would only be drained twice.
        database.exec("DELETE FROM involvement_pending WHERE indexable_type IN ('tracker_item', 'code_change')")
        return result
      })
    for (const account of trackers) {
      let after = 0
      for (;;) {
        const page = users.all(Number(account.id), after, BATCH)
        if (page.length === 0) break
        unqueued(() =>
          ownTrackerUsers(
            context,
            Number(account.id),
            String(account.provider),
            page.map((row) => JSON.parse(String(row.data)) as TrackerUser),
          ),
        )
        filled += page.length
        after = Number(page.at(-1)?.id)
        letWaitersIn()
      }
    }
    const coders = database
      .prepare(
        "SELECT a.id, a.provider FROM accounts a WHERE EXISTS (SELECT 1 FROM code_identities ci WHERE ci.account_id = a.id)",
      )
      .all()
    for (const account of coders) {
      let after = 0
      for (;;) {
        const page = unownedActors(database, Number(account.id), String(account.provider), after, BATCH)
        if (page.length === 0) break
        unqueued(() => saveAccountPeople(context, Number(account.id), String(account.provider), page.map(actorFacts)))
        filled += page.length
        after = Number(page.at(-1)?.id)
        letWaitersIn()
      }
    }
    writeBatch(database, () => {
      for (const { id } of trackers)
        database
          .prepare(
            "INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items " +
              "WHERE account_id = ? AND kind = 'issue'",
          )
          .run(Number(id))
      for (const { id } of coders)
        database
          .prepare(
            "INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', id FROM code_changes " +
              "WHERE account_id = ?",
          )
          .run(Number(id))
    })
    while (writeBatch(database, () => drainInvolvementQueue(database, DRAIN)) > 0) letWaitersIn()
    writeBatch(database, () => database.prepare("DELETE FROM store_settings WHERE key = ?").run(SOURCE_PEOPLE_TO_FILL))
  } catch (error) {
    warn(
      `could not make people of the stored tracker users and code actors; the next open tries again: ${String(error)}`,
    )
  }
  return filled
}

interface SourceRows {
  /** The table of the source's people, as `u`, and what else picks them from it. */
  table: string
  where: string
  /** Their e-mail address as SQL over `u`. */
  email: string
  /** Their own identity's id as SQL over `u` and its account `a`. */
  own: string
}

/** Set by store version 94 and deleted once the content authors stored before it are people. */
export const CONTENT_PEOPLE_TO_FILL = "content_people_to_fill"

/**
 * Makes people of the content authors a store held before version 94, then recomputes the posts of their accounts
 * before the open returns, as `fillSourcePeople` does and for its reason. A site has few authors, so one write each.
 */
export const fillContentPeople = (context: StoreContext, warn: (line: string) => void): number => {
  const { database } = context
  if (!database.prepare("SELECT 1 AS found FROM store_settings WHERE key = ?").get(CONTENT_PEOPLE_TO_FILL)) return 0
  let filled = 0
  try {
    const sites = database
      .prepare(
        "SELECT a.id, a.provider, a.external_id FROM accounts a " +
          "WHERE EXISTS (SELECT 1 FROM content_authors u WHERE u.account_id = a.id)",
      )
      .all()
    const authors = database.prepare("SELECT data FROM content_authors WHERE account_id = ? AND deleted_at IS NULL")
    const queue = database.prepare(
      "INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'post', id FROM content_posts " +
        "WHERE account_id = ?",
    )
    for (const site of sites)
      writeBatch(database, () => {
        const id = Number(site.id)
        const page = authors.all(id).map((row) => JSON.parse(String(row.data)) as ContentAuthor)
        ownContentAuthors(context, { id, provider: String(site.provider), account: String(site.external_id) }, page)
        queue.run(id)
        filled += page.length
      })
    while (writeBatch(database, () => drainInvolvementQueue(database, DRAIN)) > 0) letWaitersIn()
    writeBatch(database, () => database.prepare("DELETE FROM store_settings WHERE key = ?").run(CONTENT_PEOPLE_TO_FILL))
  } catch (error) {
    warn(`could not make people of the stored content authors; the next open tries again: ${String(error)}`)
  }
  return filled
}

const personOfRows = (
  database: CacheDatabase,
  { table, where }: SourceRows,
  accountId: number,
  ids: readonly string[],
  join: string,
) =>
  database
    .prepare(
      `SELECT u.external_id AS id, p.id AS person, p.name AS name FROM ${table} u ${join} ` +
        "JOIN identity_links l ON l.identity_id = i.id JOIN persons p ON p.id = l.person_id " +
        `WHERE u.account_id = ?${where} AND u.external_id IN (${ids.map(() => "?").join(", ")}) ` +
        // Two persons behind one address say nothing about which one this user is.
        "GROUP BY u.external_id HAVING count(DISTINCT p.id) = 1 ORDER BY u.external_id",
    )
    .all(accountId, ...ids)
    .map((row) => ({
      id: String(row.id),
      person: `person:${String(row.person)}`,
      name: row.name == null ? null : String(row.name),
    }))

/** The persons behind a source's people: the person's own identity first, then one with their e-mail. */
const sourcePeople = (database: CacheDatabase, rows: SourceRows, accountId: number, ids: readonly string[]) => {
  if (ids.length === 0) return []
  const own = personOfRows(
    database,
    rows,
    accountId,
    ids,
    `JOIN accounts a ON a.id = u.account_id JOIN identities i ON i.provider = a.provider AND i.external_id = ${rows.own}`,
  )
  const found = new Set(own.map((one) => one.id))
  const rest = ids.filter((id) => !found.has(id))
  const byMail =
    rest.length === 0
      ? []
      : // identities.email is stored lower case, so the plain match goes through its index.
        personOfRows(database, rows, accountId, rest, `JOIN identities i ON i.email = lower(trim(${rows.email}))`)
  return [...own, ...byMail].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export const trackerPeople = (database: CacheDatabase, accountId: number, users: readonly string[]): TrackerPerson[] =>
  sourcePeople(
    database,
    {
      table: "tracker_items",
      where: " AND u.kind = 'user'",
      email: "json_extract(u.data, '$.email')",
      own: "u.external_id",
    },
    accountId,
    users,
  ).map(({ id, ...rest }) => ({ user: id, ...rest }))

export const contentPeople = (
  database: CacheDatabase,
  accountId: number,
  authors: readonly string[],
): ContentPerson[] =>
  sourcePeople(
    database,
    {
      table: "content_authors",
      where: "",
      email: "u.email",
      own: contentAuthorIdentitySql("a.external_id", "u.external_id"),
    },
    accountId,
    authors,
  ).map(({ id, ...rest }) => ({ author: id, ...rest }))
