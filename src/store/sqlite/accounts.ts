import { CliError } from "@wirecat/cli-base"
import type { CacheDatabase } from "../driver.js"
import type { AccountKey, StoredAccount } from "../types.js"
import { and, asc, eq, sql } from "./drizzle/core.js"
import { pointerPairs } from "./entity-types.js"
import { forgetErasedLinks } from "./identity-link-rows.js"
import { forgetErasedSplits } from "./identity-split-proposals.js"
import { mergeSql } from "./merged-persons.js"
import type { StoreContext } from "./open.js"
import { accounts } from "./schema.js"
import { forgetErasedTestData } from "./test-people.js"
import { dropUnusedVectors } from "./vector-index.js"

/**
 * An account's row, made on first sight; a name only replaces what was known when there is one. `startScope` is the
 * scope a new row takes; an existing row keeps its own, so a CLI's default never undoes the owner's choice.
 */
export const accountPk = (
  { orm, now }: StoreContext,
  { provider, account, scope }: AccountKey,
  name: string | null = null,
  startScope?: StoredAccount["scope"],
) =>
  Number(
    orm
      .insert(accounts)
      .values({
        provider,
        externalId: account,
        name,
        scope: scope ?? startScope ?? "personal",
        createdAt: now(),
        updatedAt: now(),
      })
      .onConflictDoUpdate({
        target: [accounts.provider, accounts.externalId],
        set: {
          scope: scope ?? sql`${accounts.scope}`,
          name: sql`coalesce(excluded.name, ${accounts.name})`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .returning({ pk: accounts.id })
      .get()?.pk,
  )

export const findAccountPk = ({ orm }: StoreContext, { provider, account }: AccountKey): number | undefined =>
  orm
    .select({ pk: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.provider, provider), eq(accounts.externalId, account)))
    .get()?.pk

export const accountName = ({ orm }: StoreContext, { provider, account }: AccountKey): string | null =>
  orm
    .select({ name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.provider, provider), eq(accounts.externalId, account)))
    .get()?.name ?? null

export const heldAccounts = ({ orm }: StoreContext): AccountKey[] =>
  orm
    .select({ provider: accounts.provider, account: accounts.externalId })
    .from(accounts)
    .orderBy(asc(accounts.provider), asc(accounts.externalId))
    .all()

/** Every account with the store's id for it, by provider then external id. */
const STORED = {
  id: accounts.id,
  provider: accounts.provider,
  account: accounts.externalId,
  name: accounts.name,
  scope: accounts.scope,
}

export const storedAccounts = ({ orm }: StoreContext): StoredAccount[] =>
  orm.select(STORED).from(accounts).orderBy(asc(accounts.provider), asc(accounts.externalId)).all() as StoredAccount[]

/** One account by provider and external id, never created; a missing one is `not_found`. */
export const storedAccount = ({ orm }: StoreContext, { provider, account }: AccountKey): StoredAccount => {
  const found = orm
    .select(STORED)
    .from(accounts)
    .where(and(eq(accounts.provider, provider), eq(accounts.externalId, account)))
    .get()
  if (!found) throw new CliError("not_found", `no ${provider} account ${account} in the store`)
  return found as StoredAccount
}

/**
 * The owner's word on which side of his life an account is. Triggers move its conversation pieces and involvements;
 * the other search pieces copied the account's scope when they were cut, so they move here, and the word indexes of
 * its documents, mail and calendar events are queued to be built again. A chat with its own scope keeps it; memories
 * and facts carry the scope they were written with.
 */
export const setAccountScope = (
  context: StoreContext,
  key: AccountKey,
  scope: StoredAccount["scope"],
): StoredAccount => {
  const { database, now } = context
  const held = storedAccount(context, key)
  if (held.scope === scope) return held
  database.prepare("UPDATE accounts SET scope = ?, updated_at = ? WHERE id = ?").run(scope, now(), held.id)
  database
    .prepare(
      "UPDATE chunks SET scope = ? WHERE account_id = ? AND chunkable_type <> 'conversation' AND scope IN ('personal', 'work')",
    )
    .run(scope, held.id)
  for (const [type, ids] of [
    ["document", "SELECT id FROM documents WHERE account_id = ?"],
    ["email", "SELECT id FROM emails WHERE account_id = ?"],
    [
      "event",
      "SELECT DISTINCT ce.event_id AS id FROM calendar_entries ce JOIN calendars c ON c.id = ce.calendar_id " +
        "WHERE c.account_id = ? AND ce.event_id IS NOT NULL",
    ],
  ] as const)
    database
      .prepare(`INSERT OR IGNORE INTO ${type}_index_pending (indexable_type, id) SELECT '${type}', id FROM (${ids})`)
      .run(held.id)
  return { ...held, scope }
}

/**
 * The organization an account belongs to, such as a folder of a company's documents. An organization makes the account
 * `work` unless `scope` says otherwise, through `setAccountScope`; `null` takes the organization away and keeps the scope.
 */
export const setAccountOrganization = (
  context: StoreContext,
  key: AccountKey,
  organization: string | null,
  scope?: StoredAccount["scope"],
): StoredAccount & { organization: string | null } => {
  const held = storedAccount(context, key)
  const id =
    organization === null
      ? null
      : Number(
          context.database
            .prepare("SELECT id FROM organizations WHERE id = ? AND deleted_at IS NULL")
            .get(Number(/^(?:organization:)?([1-9]\d*)$/u.exec(organization.trim())?.[1]))?.id ?? Number.NaN,
        )
  if (Number.isNaN(id)) throw new CliError("not_found", `no organization ${organization}`)
  context.database
    .prepare("UPDATE accounts SET organization_id = ?, updated_at = ? WHERE id = ?")
    .run(id, context.now(), held.id)
  const after = setAccountScope(context, key, scope ?? (id === null ? held.scope : "work"))
  return { ...after, organization: id === null ? null : `organization:${id}` }
}

/**
 * Only `settings.path` is written, so a folder's `format` and a moved folder's `movedFrom` can never be lost here.
 * Settings that are not a JSON object hold nothing a reader understands, so they start again from `{}`.
 */
export const setAccountPath = (context: StoreContext, key: AccountKey, path: string | null): string | null => {
  const held = storedAccount(context, key)
  const settings = "CASE WHEN json_valid(settings) AND json_type(settings) = 'object' THEN settings ELSE '{}' END"
  context.database
    .prepare(
      path === null
        ? `UPDATE accounts SET settings = json_remove(${settings}, '$.path'), updated_at = ? WHERE id = ?`
        : `UPDATE accounts SET settings = json_set(${settings}, '$.path', ?), updated_at = ? WHERE id = ?`,
    )
    .run(...((path === null ? [context.now(), held.id] : [path, context.now(), held.id]) as never[]))
  return path
}

/** Identity and person rows a person's own record keeps, not evidence that anyone saw them. */
export const OWN = new Set(["identity_links", "identity_link_events", "identity_revisions"])

/**
 * Every row that points at `table`: foreign keys and `<name>_type` pointers, read from the store so a new one counts.
 * `among`, a subquery of ids, limits each arm to them, so each reads its index rather than its whole table.
 */
export const referencesTo = (
  database: CacheDatabase,
  table: "identities" | "persons",
  skip: Set<string>,
  among?: string,
): string => {
  const within = (column: string) => (among === undefined ? "" : ` ${column} IN (${among})`)
  const keys = database
    .prepare(
      `SELECT m.name AS tbl, f."from" AS col FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND f."table" = ?`,
    )
    .all(table)
    .filter((row) => !skip.has(String(row.tbl)))
    .map((row) => {
      const column = `"${String(row.col)}"`
      return `SELECT ${column} AS id FROM "${String(row.tbl)}"${among === undefined ? "" : ` WHERE${within(column)}`}`
    })
  const type = table === "identities" ? "identity" : "person"
  const pointers = pointerPairs(database)
    .filter(({ table: tbl }) => !skip.has(tbl))
    .map(
      ({ table: tbl, pointer }) =>
        `SELECT ${pointer}_id AS id FROM "${tbl}" WHERE ${pointer}_type = '${type}'` +
        (among === undefined ? "" : ` AND${within(`${pointer}_id`)}`),
    )
  return [...keys, ...pointers].join(" UNION ")
}

/** A person's own search chunk is cut from the person, so it never keeps them; it goes with them. */
const PERSON_OWN = new Set([...OWN, "chunks"])

/**
 * Whether the owner or an agent put the identity on the person: by its link, or by a move the link does not name (a
 * re-mapped import keeps its link's author). Any other author is a CLI, an import or a rule, which nobody decided.
 */
const decidedOn = (identity: string, person: string): string =>
  `EXISTS (SELECT 1 FROM identity_links d WHERE d.identity_id = ${identity} AND d.person_id = ${person}
    AND (d.author = 'owner' OR d.author LIKE 'agent:%'))
  OR EXISTS (SELECT 1 FROM identity_link_events v WHERE v.identity_id = ${identity} AND v.to_person_id = ${person}
    AND (v.author = 'owner' OR v.author LIKE 'agent:%'))`

export const unreferenced = (database: CacheDatabase, table: "identities"): Set<number> =>
  new Set(
    database
      .prepare(
        `SELECT id FROM ${table} WHERE id NOT IN (SELECT id FROM (${referencesTo(database, table, OWN)}) WHERE id IS NOT NULL)`,
      )
      .all()
      .map(({ id }) => Number(id)),
  )

/**
 * People only the purged account had seen go with it. An identity the owner or an agent put on its person, or one
 * still on the person ingest made for it, stays while the person is kept (the owner, a person something points at,
 * or one linked to an identity that stays) if the owner or an agent put any identity on that person. Otherwise an
 * identity stays only on the owner as the owner's first, or as the first identity of a person something points at
 * that would keep no other. Any other merge, by a name, an address or an account, goes, so an account imported again
 * with corrected names is matched afresh. An identity also stays while a person it was merged out of is pointed at,
 * so that person stays merged away and its references keep meaning the person it is now. A person the identity was
 * merged out of goes too, unless another identity's move or anything else still points at it.
 */
export const dropOrphanPeople = (database: CacheDatabase, unseenBefore: Set<number>) => {
  const orphans = [...unreferenced(database, "identities")].filter((id) => !unseenBefore.has(id))
  if (orphans.length === 0) return
  const ids = JSON.stringify(orphans)
  const personRefs = referencesTo(database, "persons", PERSON_OWN)
  const pointedAt = `p.id IN (SELECT id FROM (${personRefs}) WHERE id IS NOT NULL)`
  const othersStay = `EXISTS (SELECT 1 FROM identity_links o WHERE o.person_id = p.id
    AND o.identity_id NOT IN (SELECT value FROM json_each(?)))`
  const someoneDecided = `EXISTS (SELECT 1 FROM identity_links k WHERE k.person_id = p.id
    AND (${decidedOn("k.identity_id", "p.id")}))`
  const first = `l.identity_id = (SELECT f.identity_id FROM identity_links f WHERE f.person_id = p.id
    ORDER BY f.method = 'initial' DESC, f.created_at, f.identity_id LIMIT 1)`
  const kept = new Set(
    database
      .prepare(
        `SELECT DISTINCT l.identity_id AS id FROM identity_links l JOIN persons p ON p.id = l.person_id
          WHERE l.identity_id IN (SELECT value FROM json_each(?)) AND (
            ((l.method = 'initial' OR ${decidedOn("l.identity_id", "p.id")}) AND ${someoneDecided}
              AND (p.owner <> 0 OR ${pointedAt} OR ${othersStay}))
            OR (l.method = 'initial' AND p.owner <> 0)
            OR (${pointedAt} AND NOT ${othersStay} AND ${first})
            OR EXISTS (SELECT 1 FROM identity_link_events e WHERE e.identity_id = l.identity_id AND ${mergeSql("e")}
              AND e.from_person_id IN (SELECT id FROM (${personRefs}) WHERE id IS NOT NULL)))`,
      )
      .all(ids, ids, ids)
      .map(({ id }) => Number(id)),
  )
  const gone = JSON.stringify(orphans.filter((id) => !kept.has(id)))
  const persons = database
    .prepare(
      `SELECT person_id AS id FROM identity_links WHERE identity_id IN (SELECT value FROM json_each(?))
        UNION SELECT from_person_id FROM identity_link_events WHERE identity_id IN (SELECT value FROM json_each(?))
          AND from_person_id IS NOT NULL
        UNION SELECT from_person_id FROM sender_bot_moves WHERE identity_id IN (SELECT value FROM json_each(?))
          AND from_person_id IS NOT NULL`,
    )
    .all(gone, gone, gone)
    .map(({ id }) => Number(id))
  for (const table of ["identity_revisions", "identity_link_events", "identity_links"])
    database.prepare(`DELETE FROM ${table} WHERE identity_id IN (SELECT value FROM json_each(?))`).run(gone)
  database.prepare("DELETE FROM identities WHERE id IN (SELECT value FROM json_each(?))").run(gone)
  forgetErasedLinks(database)
  forgetErasedSplits(database)
  forgetErasedTestData(database)
  const erased = database
    .prepare(
      `DELETE FROM persons WHERE id IN (SELECT value FROM json_each(?)) AND owner = 0
        AND NOT EXISTS (SELECT 1 FROM identity_links l WHERE l.person_id = persons.id)
        AND CAST(id AS TEXT) NOT IN (SELECT json_extract(payload, '$.person') FROM proposed_actions
          WHERE kind = 'identity_split')
        AND id NOT IN (SELECT id FROM (${referencesTo(database, "persons", new Set(["identity_links", "chunks"]))}) WHERE id IS NOT NULL)
        RETURNING id`,
    )
    .all(JSON.stringify(persons))
    .map(({ id }) => Number(id))
  const released = database
    .prepare(
      "DELETE FROM chunks WHERE chunkable_type = 'person' AND chunkable_id IN (SELECT value FROM json_each(?)) " +
        "RETURNING content_hash AS hash",
    )
    .all(JSON.stringify(erased))
    .map(({ hash }) => String(hash))
  dropUnusedVectors(database, released)
}
