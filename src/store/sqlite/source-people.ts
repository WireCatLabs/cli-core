import type { TrackerUser } from "../../domain/tracker.js"
import type { CacheDatabase } from "../driver.js"
import type { PersonFacts } from "../types.js"
import { saveAccountPeople } from "./account-people.js"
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
