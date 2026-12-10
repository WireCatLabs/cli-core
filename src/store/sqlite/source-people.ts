import type { TrackerUser } from "../../domain/tracker.js"
import type { CacheDatabase } from "../driver.js"
import type { PersonFacts } from "../types.js"
import { saveAccountPeople } from "./account-people.js"
import type { StoreContext } from "./open.js"
import type { TrackerPerson } from "./tracker.js"
import { letWaitersIn, write } from "./transaction.js"

/** Set by store version 93 and deleted once the tracker users and code actors stored before it are people. */
export const SOURCE_PEOPLE_TO_FILL = "source_people_to_fill"

const trackerUserFacts = (user: TrackerUser): PersonFacts => ({
  id: user.externalId,
  name: user.name,
  username: user.handle ?? null,
  email: user.email ?? null,
})

const ITEMS_OF_USERS =
  "INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM (" +
  "SELECT CASE WHEN t.kind = 'issue' THEN t.id ELSE (SELECT p.id FROM tracker_items p WHERE p.account_id = " +
  "t.account_id AND p.kind = 'issue' AND p.external_id = t.parent_id) END AS id FROM tracker_items t " +
  "WHERE t.account_id = ? AND t.kind IN ('issue', 'comment') AND (" +
  ["creator", "assignee", "author"]
    .map((field) => `json_extract(t.data, '$.${field}') IN (SELECT value FROM json_each(?))`)
    .join(" OR ") +
  ")) WHERE id IS NOT NULL"

/**
 * A tracker's users as identities its account has seen. The issues and comments that name a user new to the store are
 * queued, since they were saved when no identity stood for it; with `requeue`, those of every user given.
 */
export const ownTrackerUsers = (
  context: StoreContext,
  accountId: number,
  provider: string,
  users: readonly TrackerUser[],
  { requeue = false }: { requeue?: boolean } = {},
): void => {
  const live = users.filter((user) => user.deleted !== true)
  if (live.length === 0) return
  const known = context.database.prepare("SELECT 1 FROM identities WHERE provider = ? AND external_id = ?")
  const fresh = requeue
    ? live.map((user) => user.externalId)
    : live.filter((user) => known.get(provider, user.externalId) === undefined).map((user) => user.externalId)
  saveAccountPeople(context, accountId, provider, live.map(trackerUserFacts))
  if (fresh.length === 0) return
  const ids = JSON.stringify(fresh)
  context.database.prepare(ITEMS_OF_USERS).run(accountId, ids, ids, ids)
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

/**
 * Makes people of the tracker users and code actors a store held before version 93: a short write per batch, each
 * recomputing what it queued as it commits (a batch's queue past `QUEUE_CAP` waits for the next write). A failure keeps
 * the key for the next open and only warns.
 */
export const fillSourcePeople = (context: StoreContext, warn: (line: string) => void): number => {
  const { database } = context
  if (!database.prepare("SELECT 1 AS found FROM store_settings WHERE key = ?").get(SOURCE_PEOPLE_TO_FILL)) return 0
  let filled = 0
  try {
    const trackers = database
      .prepare(
        "SELECT DISTINCT a.id, a.provider FROM accounts a JOIN tracker_items t ON t.account_id = a.id AND t.kind = 'user'",
      )
      .all()
    const users = database.prepare(
      "SELECT id, data FROM tracker_items WHERE account_id = ? AND kind = 'user' AND deleted_at IS NULL AND id > ? " +
        "ORDER BY id LIMIT ?",
    )
    for (const account of trackers) {
      let after = 0
      for (;;) {
        const page = users.all(Number(account.id), after, BATCH)
        if (page.length === 0) break
        write(database, () =>
          ownTrackerUsers(
            context,
            Number(account.id),
            String(account.provider),
            page.map((row) => JSON.parse(String(row.data)) as TrackerUser),
            { requeue: true },
          ),
        )
        filled += page.length
        after = Number(page.at(-1)?.id)
        letWaitersIn()
      }
    }
    const coders = database
      .prepare("SELECT DISTINCT a.id, a.provider FROM accounts a JOIN code_identities ci ON ci.account_id = a.id")
      .all()
    for (const account of coders) {
      let after = 0
      for (;;) {
        const page = unownedActors(database, Number(account.id), String(account.provider), after, BATCH)
        if (page.length === 0) break
        write(database, () =>
          saveAccountPeople(context, Number(account.id), String(account.provider), page.map(actorFacts)),
        )
        filled += page.length
        after = Number(page.at(-1)?.id)
        letWaitersIn()
      }
    }
    write(database, () => database.prepare("DELETE FROM store_settings WHERE key = ?").run(SOURCE_PEOPLE_TO_FILL))
  } catch (error) {
    warn(
      `could not make people of the stored tracker users and code actors; the next open tries again: ${String(error)}`,
    )
  }
  return filled
}

const personOfUsers = (database: CacheDatabase, accountId: number, users: readonly string[], join: string) =>
  database
    .prepare(
      `SELECT u.external_id AS user, p.id AS person, p.name AS name FROM tracker_items u ${join} ` +
        "JOIN identity_links l ON l.identity_id = i.id JOIN persons p ON p.id = l.person_id " +
        `WHERE u.account_id = ? AND u.kind = 'user' AND u.external_id IN (${users.map(() => "?").join(", ")}) ` +
        // Two persons behind one address say nothing about which one this user is.
        "GROUP BY u.external_id HAVING count(DISTINCT p.id) = 1 ORDER BY u.external_id",
    )
    .all(accountId, ...users)
    .map((row) => ({
      user: String(row.user),
      person: `person:${String(row.person)}`,
      name: row.name == null ? null : String(row.name),
    }))

/** The persons behind tracker users: the user's own identity first, then one with the user's e-mail. */
export const trackerPeople = (
  database: CacheDatabase,
  accountId: number,
  users: readonly string[],
): TrackerPerson[] => {
  if (users.length === 0) return []
  const own = personOfUsers(
    database,
    accountId,
    users,
    "JOIN accounts a ON a.id = u.account_id JOIN identities i ON i.provider = a.provider AND i.external_id = u.external_id",
  )
  const found = new Set(own.map((one) => one.user))
  const rest = users.filter((user) => !found.has(user))
  const byMail =
    rest.length === 0
      ? []
      : personOfUsers(
          database,
          accountId,
          rest,
          // identities.email is stored lower case, so the plain match goes through its index.
          "JOIN identities i ON i.email = lower(trim(json_extract(u.data, '$.email')))",
        )
  return [...own, ...byMail].sort((a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : 0))
}
