import { CliError } from "@wirecat/cli-base"
import type { Contact, Id, Page, PersonAlias, Provider } from "../../domain/models.js"
import type { ContactKind } from "../../domain/person-kinds.js"
import { e164Of } from "../../domain/phones.js"
import type { IdentityInput } from "../../meetings/index.js"
import type { PeopleLookup } from "../../resolve.js"
import type { CacheDatabase } from "../driver.js"
import { fold } from "../normalize.js"
import type { AccountKey, PersonFacts } from "../types.js"
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, type SQL, sql } from "./drizzle/core.js"
import { folded } from "./folded.js"
import { holdingText } from "./note-index.js"
import type { Orm, StoreContext } from "./open.js"
import { PEER_KIND } from "./peer-kind.js"
import { resolvePersonLinks } from "./person-resolution.js"
import { bound } from "./query-filter.js"
import {
  accountIdentities,
  accounts,
  aliases,
  chatMembers,
  chats,
  identities,
  identityLinkEvents,
  identityLinks,
  identityRevisions,
  messages,
  persons,
  senderBotIdentities,
} from "./schema.js"
import { trigramPart } from "./trigram-match.js"
import { toIso } from "./values.js"
import { isShortQuery, startsAWord } from "./word-start.js"

type Facts = Omit<PersonFacts, "id" | "name"> & {
  metadata?: IdentityInput["metadata"]
  /** The messenger's marks, given only by a full profile read (a member list): its name and username are then the whole truth. */
  marks?: Record<string, boolean>
  /**
   * The name is one message's word (its sender, a reaction, a vote, a meeting label), not the people list's or the
   * profile's; `own message` when the owner may be the one named (their own message, a meeting participant).
   */
  nameFrom?: "message" | "own message"
}

interface Profile {
  name: string | null
  username: string | null
  marks?: string | null
}

export interface SavedIdentity {
  pk: number
  /** The profile differs from an earlier one written. */
  revised: boolean
}

/** The source's every phone and address as a JSON patch of `metadata`; `undefined` when it gave no list. */
const contactsOf = ({ phones, emails }: Facts): string | undefined => {
  if (phones === undefined && emails === undefined) return undefined
  const clean = (values: string[], lower: boolean) => [
    ...new Set(values.map((one) => (lower ? one.trim().toLowerCase() : one.trim())).filter((one) => one !== "")),
  ]
  return JSON.stringify({
    ...(phones === undefined ? {} : { phones: clean(phones, false) }),
    ...(emails === undefined ? {} : { emails: clean(emails, true) }),
  })
}

/** Marks an identity whose name came from the people list or a profile, so a message's name no longer replaces it. */
const NAMED_BY_PROFILE = JSON.stringify({ nameFrom: "profile" })

const flag = (value: boolean | null | undefined) => (value === undefined || value === null ? null : Number(value))

const prepare = (orm: Orm) => ({
  find: orm
    .select({
      pk: identities.id,
      name: identities.name,
      username: identities.username,
      isBot: identities.bot,
      description: identities.description,
      phone: identities.phone,
      updatedAt: identities.updatedAt,
      personId: identityLinks.personId,
      profileNamed: sql<number>`coalesce(json_extract(${identities.metadata}, '$.nameFrom') = 'profile', 0)`,
      onOwner: persons.owner,
    })
    .from(identities)
    .leftJoin(identityLinks, eq(identityLinks.identityId, identities.id))
    .leftJoin(persons, eq(persons.id, identityLinks.personId))
    .where(
      and(
        eq(identities.provider, sql.placeholder("provider")),
        eq(identities.externalId, sql.placeholder("externalId")),
      ),
    )
    .prepare(),
  seen: orm
    .insert(accountIdentities)
    .values({
      accountId: sql.placeholder("accountId"),
      identityId: sql.placeholder("identityId"),
      createdAt: sql.placeholder("createdAt"),
      updatedAt: sql.placeholder("createdAt"),
    })
    .onConflictDoNothing()
    .prepare(),
  lastRevision: orm
    .select({
      pk: identityRevisions.id,
      name: identityRevisions.name,
      username: identityRevisions.username,
      marks: identityRevisions.marks,
    })
    .from(identityRevisions)
    .where(eq(identityRevisions.identityId, sql.placeholder("identityId")))
    .orderBy(desc(identityRevisions.createdAt), desc(identityRevisions.id))
    .limit(1)
    .prepare(),
  ownAccount: orm
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(eq(accounts.provider, sql.placeholder("provider")), eq(accounts.externalId, sql.placeholder("externalId"))),
    )
    .limit(1)
    .prepare(),
})

// Built once per store: both run for every message saved, and building a Drizzle query costs more than running it.
const prepared = new WeakMap<Orm, ReturnType<typeof prepare>>()
const statementsOf = (orm: Orm) => {
  const statements = prepared.get(orm) ?? prepare(orm)
  prepared.set(orm, statements)
  return statements
}

const writeRevision = (orm: Orm, identityPk: number, { name, username, marks }: Profile, capturedAt: number) =>
  Number(
    orm
      .insert(identityRevisions)
      .values({ identityId: identityPk, name, username, marks: marks ?? null, createdAt: capturedAt })
      .returning({ pk: identityRevisions.id })
      .get()?.pk,
  )

/**
 * Writes a revision when the profile differs from the last one written; `before`, dated, goes first when there is
 * none yet. A revision written without marks gets them filled in rather than a second row: learning them is not a
 * change, and member history would report one.
 */
const revise = (orm: Orm, identity: number, next: Profile, at: number, before?: Profile & { at: number }): boolean => {
  let last = statementsOf(orm).lastRevision.get({ identityId: identity })
  if (!last && before) last = { ...before, marks: null, pk: writeRevision(orm, identity, before, before.at) }
  const marks = next.marks ?? last?.marks ?? null
  if (last && last.name === next.name && last.username === next.username) {
    if (last.marks === marks) return false
    if (last.marks === null) {
      orm.update(identityRevisions).set({ marks }).where(eq(identityRevisions.id, last.pk)).run()
      return false
    }
  }
  writeRevision(orm, identity, { ...next, marks }, at)
  return last !== undefined
}

/**
 * A new identity's own person, as ingest gives every identity; one already linked keeps its person, and a sender
 * bot's has none.
 */
export const ensurePerson = (orm: Orm, identity: number, name: string | null, at: number): void => {
  if (
    orm.select({ id: identityLinks.identityId }).from(identityLinks).where(eq(identityLinks.identityId, identity)).get()
  )
    return
  if (
    orm
      .select({ id: senderBotIdentities.identityId })
      .from(senderBotIdentities)
      .where(eq(senderBotIdentities.identityId, identity))
      .get()
  )
    return
  const person = Number(
    orm.insert(persons).values({ name, createdAt: at, updatedAt: at }).returning({ pk: persons.id }).get()?.pk,
  )
  orm
    .insert(identityLinks)
    .values({
      identityId: identity,
      personId: person,
      method: "initial",
      confidence: 1,
      createdAt: at,
      updatedAt: at,
      author: "ingest",
    })
    .run()
  orm
    .insert(identityLinkEvents)
    .values({
      identityId: identity,
      fromPersonId: null,
      toPersonId: person,
      method: "initial",
      createdAt: at,
      author: "ingest",
    })
    .run()
}

/** Every new identity gets its own person; linking two is a later, recorded act. */
export const identityOf = (
  context: StoreContext,
  provider: Provider,
  nativeId: Id,
  name: string | null,
  facts: Facts = {},
): number => saveIdentity(context, provider, nativeId, name, facts).pk

/** A single word (`Slava`) is shared by too many to keep from others, and the name rules never merge on one. */
const isOwnersName = (database: CacheDatabase, name: string): boolean => {
  const wanted = fold(name.trim())
  if (!/\s/u.test(wanted)) return false
  return database
    .prepare(
      "SELECT p.name FROM persons p WHERE p.owner = 1 AND p.name IS NOT NULL UNION SELECT i.name FROM persons p " +
        "JOIN identity_links l ON l.person_id = p.id JOIN identities i ON i.id = l.identity_id " +
        "WHERE p.owner = 1 AND i.name IS NOT NULL",
    )
    .all()
    .some((row) => fold(String(row.name).trim()) === wanted)
}

/**
 * A message's sender name is that one message's word, and a source can carry a stale or wrong one: it never replaces
 * a name the people list or a profile gave, and never gives anyone but the owner the owner's own name.
 */
const messageNameHolds = (
  { orm, database }: StoreContext,
  provider: Provider,
  nativeId: Id,
  name: string,
  own: boolean,
  found?: { profileNamed: number; onOwner: number | null },
): boolean => {
  if (found?.profileNamed) return false
  if (own || found?.onOwner === 1) return true
  if (statementsOf(orm).ownAccount.get({ provider, externalId: nativeId })) return true
  return !isOwnersName(database, name)
}

const saveIdentity = (
  context: StoreContext,
  provider: Provider,
  nativeId: Id,
  given: string | null,
  facts: Facts,
  resolveLinks = true,
  associatePerson = true,
): SavedIdentity => {
  const { orm, now, database } = context
  const found = statementsOf(orm).find.get({ provider, externalId: nativeId })
  const marks = facts.marks ? JSON.stringify(facts.marks) : undefined
  const fromMessage = facts.nameFrom !== undefined
  const refused =
    fromMessage &&
    given !== null &&
    given !== found?.name &&
    !messageNameHolds(context, provider, nativeId, given, facts.nameFrom === "own message", found)
  const name = refused ? (found?.name ?? null) : given
  const profileNamed = !fromMessage && name !== null
  if (found) {
    if (profileNamed && !found.profileNamed)
      database
        .prepare("UPDATE identities SET metadata = json_patch(coalesce(metadata, '{}'), ?) WHERE id = ?")
        .run(NAMED_BY_PROFILE, found.pk)
    if (associatePerson && found.personId === null) ensurePerson(orm, found.pk, found.name, now())
    const changed = {
      name: name ?? found.name,
      username: facts.username ?? found.username,
      bot: flag(facts.isBot) ?? found.isBot,
      description: facts.description ?? found.description,
      phone: facts.phone ?? found.phone,
    }
    // Only on a real change: the search trigger rewrites the index row on every update of `name`.
    if (
      changed.name !== found.name ||
      changed.username !== found.username ||
      changed.bot !== found.isBot ||
      changed.description !== found.description ||
      changed.phone !== found.phone
    ) {
      orm
        .update(identities)
        .set({ ...changed, nameFolded: folded(changed.name), updatedAt: now() })
        .where(eq(identities.id, found.pk))
        .run()
    }
    const contacts = contactsOf(facts)
    if (contacts !== undefined)
      database
        .prepare(
          "UPDATE identities SET metadata = json_patch(coalesce(metadata, '{}'), ?) WHERE id = ? " +
            "AND json_patch(coalesce(metadata, '{}'), ?) IS NOT coalesce(metadata, '{}')",
        )
        .run(contacts, found.pk, contacts)
    const renamed = changed.name !== found.name || changed.username !== found.username
    if (renamed && resolveLinks) resolvePersonLinks(database, [changed.name, changed.username])
    if (marks === undefined && !renamed) return { pk: found.pk, revised: false }
    const next = marks === undefined ? changed : { name, username: facts.username ?? null, marks }
    // An identity saved by id alone had no name yet, which is no name of theirs: member history and past names skip it.
    const known = found.name !== null || found.username !== null
    const before = renamed && known ? { name: found.name, username: found.username, at: found.updatedAt } : undefined
    return { pk: found.pk, revised: revise(orm, found.pk, next, now(), before) }
  }
  const at = now()
  const identity = Number(
    orm
      .insert(identities)
      .values({
        provider,
        externalId: nativeId,
        name,
        nameFolded: folded(name),
        metadata:
          facts.metadata == null && contactsOf(facts) === undefined && !profileNamed
            ? null
            : JSON.stringify({
                ...facts.metadata,
                ...JSON.parse(contactsOf(facts) ?? "{}"),
                ...(profileNamed ? JSON.parse(NAMED_BY_PROFILE) : {}),
              }),
        username: facts.username ?? null,
        bot: flag(facts.isBot),
        description: facts.description ?? null,
        phone: facts.phone ?? null,
        createdAt: at,
        updatedAt: at,
      })
      .returning({ pk: identities.id })
      .get()?.pk,
  )
  if (associatePerson) ensurePerson(orm, identity, name, at)
  if (marks !== undefined) revise(orm, identity, { name, username: facts.username ?? null, marks }, at)
  if (resolveLinks) resolvePersonLinks(database, [name, facts.username])
  return { pk: identity, revised: false }
}

/** An identity as `accountKey` saw it — recorded as seen by that account, so reads stay per account. */
export const identityPk = (
  context: StoreContext,
  accountKey: number,
  provider: Provider,
  nativeId: Id,
  name: string | null,
  facts: Facts = {},
): number => seenIdentity(context, accountKey, provider, nativeId, name, facts).pk

export const seenIdentity = (
  context: StoreContext,
  accountKey: number,
  provider: Provider,
  nativeId: Id,
  name: string | null,
  facts: Facts = {},
): SavedIdentity => {
  const saved = saveIdentity(context, provider, nativeId, name, facts)
  statementsOf(context.orm).seen.run({ accountId: accountKey, identityId: saved.pk, createdAt: context.now() })
  return saved
}

const ESCAPED = (column: string) => `replace(replace(${column}, '%', '%25'), '/', '%2F')`

export const people = (
  { orm, database }: StoreContext,
  provider: Provider,
  { account, accounts: native }: { account?: Id; accounts?: Id[] },
): PeopleLookup => {
  const within = native ?? (account === undefined ? undefined : [account])
  const seenBy =
    within &&
    orm
      .select({ pk: accountIdentities.identityId })
      .from(accountIdentities)
      .innerJoin(accounts, eq(accounts.id, accountIdentities.accountId))
      .where(and(eq(accounts.provider, provider), inArray(accounts.externalId, within)))
  // A records import never records its people as seen: they are its live person records' contact identities, whose
  // ids `crmIdentityId` writes as `<account>/contact/<external id>`, `%` and `/` escaped.
  const imported =
    within &&
    sql`${identities.externalId} IN (SELECT ${sql.raw(ESCAPED("a.external_id"))} || '/contact/' || ${sql.raw(ESCAPED("r.external_id"))}
      FROM records r JOIN accounts a ON a.id = r.account_id WHERE a.provider = ${provider}
        AND a.external_id IN (SELECT value FROM json_each(${JSON.stringify(within)}))
        AND r.type = 'person' AND r.deleted_at IS NULL)`
  const everyone: Contact[] = orm
    .select({ id: identities.externalId, name: identities.name, username: identities.username })
    .from(identities)
    .where(and(eq(identities.provider, provider), seenBy ? or(inArray(identities.id, seenBy), imported) : undefined))
    .all()
    .map((row) => ({ ...row, description: null, lastMessagedAt: null }))
  if (account !== undefined) {
    const aliases = database
      .prepare(
        "SELECT i.external_id AS id, ca.name AS alias FROM aliases ca JOIN identities i ON i.id=ca.aliasable_id AND ca.aliasable_type='identity' AND ca.display=1 JOIN accounts a ON a.id=ca.account_id WHERE a.provider=? AND a.external_id=?",
      )
      .all(provider, account)
    for (const row of aliases) {
      const person = everyone.find((one) => one.id === row.id)
      if (person && row.alias != null) {
        person.alias = String(row.alias)
        person.displayName = person.alias
      }
    }
  }
  const byId = new Map(everyone.map((person) => [person.id, person]))
  return { provider, get: (id) => byId.get(id), all: () => everyone }
}

/** A contact: someone other than the account itself, in one of its one-to-one chats. */
export interface ContactFilter {
  /** Part of the name, the @username or the local alias; one or two characters match the start of a word. */
  query?: string
  /** Three characters or more of one of the owner's private notes about them, anywhere, in any letter case. */
  notes?: string
  /** A part of their address, in any letter case. */
  email?: string
  /** A part of their phone, digits only compared. */
  phone?: string
  kind?: ContactKind
  notKinds?: ContactKind[]
}

const DIGITS = (column: string) =>
  `replace(replace(replace(replace(replace(coalesce(${column}, ''), '+', ''), ' ', ''), '-', ''), '(', ''), ')', '')`

const startingContacts = (database: CacheDatabase, accountKey: number, typed: string): number[] =>
  database
    .prepare(
      "SELECT i.id, i.name, i.username, a.name AS alias FROM account_identities ai JOIN identities i ON i.id = ai.identity_id " +
        "LEFT JOIN aliases a ON a.aliasable_type = 'identity' AND a.display = 1 AND a.account_id = ai.account_id " +
        "AND a.aliasable_id = i.id WHERE ai.account_id = ?",
    )
    .all(accountKey)
    .filter((row) => startsAWord(typed, [row.name, row.username, row.alias]))
    .map((row) => Number(row.id))

/**
 * Their private chat when it records no members, named by their id as `chatsWith` reads it: neither a Telegram sync
 * nor `tg import` writes a dialog's members, so without this no Telegram contact has a private chat.
 */
const unrecordedDialog = (column: SQL, partnerId: SQL = sql`${identities.externalId}`) =>
  sql`SELECT ${column} FROM chats d WHERE d.account_id = ${accountIdentities.accountId}
        AND d.external_id = ${partnerId} AND d.kind = 'dialog'
        AND NOT EXISTS (SELECT 1 FROM chat_members dm WHERE dm.chat_id = d.id)`

/**
 * One kind per contact, first match wins. The dialog's marks count besides `identities.bot`: an import saves the chat
 * before any message, so nothing marks a bot's identity then. The people list's `automated` (a bot fact, a name such
 * as "Notifications") stands for a bot where the chat carries no mark.
 */
const contactKind = sql`(SELECT CASE
    WHEN peer = 'service' THEN 'service'
    WHEN ${identities.bot} = 1 OR peer = 'bot' OR worked = 'automated' THEN 'bot'
    WHEN worked = 'organization' THEN 'organization'
    ELSE 'person' END
  FROM (SELECT (SELECT ${sql.raw(PEER_KIND)} FROM chats c WHERE c.account_id = ${accountIdentities.accountId}
                  AND c.external_id = ${identities.externalId} AND c.kind = 'dialog'
                  AND NOT EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = c.id)) AS peer,
               (SELECT p.kind FROM identity_links l JOIN persons p ON p.id = l.person_id
                WHERE l.identity_id = ${identities.id}) AS worked))`

/**
 * The account's id is not always its own identity's (Slack's `T…:U…` against `U…`), so the owner is also whoever
 * sends the account's outgoing messages, and any identity on the owner's person.
 */
const notTheOwner = sql`NOT EXISTS (SELECT 1 FROM identity_links ol JOIN persons op ON op.id = ol.person_id
    WHERE ol.identity_id = ${identities.id} AND op.owner = 1)
  AND NOT EXISTS (SELECT 1 FROM messages om CROSS JOIN chats oc ON oc.id = om.chat_id
    WHERE om.sender_identity_id = ${identities.id} AND om.outgoing = 1 AND oc.account_id = ${accountIdentities.accountId})`

// The CROSS JOINs keep chat_members first, and the unary plus keeps aliases on their aliasable index: SQLite led by
// the account's index otherwise and read every chat or alias of the account for each contact (16.8 s on 22,000
// contacts and 3,000 chats, 12 ms after).
const contactsWhere = (
  database: CacheDatabase,
  accountKey: number,
  key: AccountKey,
  { query, notes, email, phone, kind, notKinds }: ContactFilter,
) => {
  const digits = phone?.replace(/\D/gu, "")
  if (phone !== undefined && !digits)
    throw new CliError("validation_error", `phone: takes digits, got "${phone}" — e.g. phone:+34 or phone:600`, {
      reason: "query.unknown-value",
    })
  const text = query?.trim()
  if (text === "")
    throw new CliError(
      "validation_error",
      "a contact search is empty — write the start of a name, or leave it out and read the list by name (--order name)",
      { reason: "query.short-text" },
    )
  const noted = notes === undefined ? undefined : holdingText(database, "note", "n.id", notes)
  return and(
    eq(accountIdentities.accountId, accountKey),
    ne(identities.externalId, key.account),
    notTheOwner,
    sql`(EXISTS (SELECT 1 FROM ${chatMembers} CROSS JOIN ${chats} ON ${chats.id} = ${chatMembers.chatId}
                 WHERE ${chatMembers.identityId} = ${identities.id} AND ${chats.accountId} = ${accountIdentities.accountId}
                   AND ${chats.kind} = 'dialog')
         OR EXISTS (${unrecordedDialog(sql`1`)}))`,
    kind === undefined ? undefined : sql`${contactKind} = ${kind}`,
    notKinds === undefined || notKinds.length === 0
      ? undefined
      : sql`${contactKind} NOT IN (SELECT value FROM json_each(${JSON.stringify(notKinds)}))`,
    text === undefined
      ? undefined
      : isShortQuery(text)
        ? sql`${identities.id} IN (SELECT value FROM json_each(${JSON.stringify(startingContacts(database, accountKey, text))}))`
        : sql`(${identities.id} IN (SELECT rowid FROM identities_fts WHERE identities_fts MATCH ${trigramPart(text)}) OR EXISTS (SELECT 1 FROM aliases ca WHERE ca.aliasable_type='identity' AND ca.display=1 AND +ca.account_id=${accountKey} AND ca.aliasable_id=${identities.id} AND instr(ca.name_folded, ${fold(text)}) > 0))`,
    notes === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM notes n WHERE n.notable_type='identity' AND n.notable_id=${identities.id} AND n.deleted_at IS NULL${noted ? sql` AND ${bound(noted)}` : sql``})`,
    email === undefined
      ? undefined
      : sql`instr(lower(coalesce(${identities.email}, '')), ${email.trim().toLowerCase()}) > 0`,
    digits === undefined ? undefined : sql`instr(${sql.raw(DIGITS("identities.phone"))}, ${digits}) > 0`,
  )
}

export const contacts = (
  { orm, database }: StoreContext,
  accountKey: number,
  key: AccountKey,
  { order, limit, offset = 0, ...filter }: { order: "recent" | "name"; limit: number; offset?: number } & ContactFilter,
): Page<Contact> => {
  // A store `refreshRecency` has not run over since its dialogs came in still orders them by when they last talked.
  const dialogAt = unrecordedDialog(sql`d.last_message_at`)
  const lastMessagedAt = sql<number | null>`coalesce(${accountIdentities.lastMessagedAt}, (${dialogAt}))`
  const byName = [
    sql`coalesce(${aliases.name}, ${identities.name}) IS NULL`,
    sql`coalesce(${aliases.name}, ${identities.name})`,
    identities.externalId,
  ]
  const rows = orm
    .select({
      alias: aliases.name,
      id: identities.externalId,
      name: identities.name,
      username: identities.username,
      description: identities.description,
      lastMessagedAt,
    })
    .from(accountIdentities)
    .innerJoin(identities, eq(identities.id, accountIdentities.identityId))
    .leftJoin(
      aliases,
      and(
        eq(aliases.aliasableId, identities.id),
        eq(aliases.aliasableType, "identity"),
        eq(aliases.display, 1),
        sql`+${aliases.accountId} = ${accountKey}`,
      ),
    )
    .where(contactsWhere(database, accountKey, key, filter))
    .orderBy(...(order === "recent" ? [sql`${lastMessagedAt} DESC NULLS LAST`] : []), ...byName)
    .limit(limit + 1)
    .offset(offset)
    .all()
  return {
    items: rows.slice(0, limit).map((row) =>
      (({ alias, ...rest }) => ({
        ...rest,
        lastMessagedAt: toIso(rest.lastMessagedAt),
        ...(alias === null ? {} : { alias, displayName: alias }),
      }))(row),
    ),
    hasMore: rows.length > limit,
  }
}

export const countContacts = (
  { orm, database }: StoreContext,
  accountKey: number,
  key: AccountKey,
  filter: ContactFilter,
): number =>
  Number(
    orm
      .select({ n: sql<number>`count(*)` })
      .from(accountIdentities)
      .innerJoin(identities, eq(identities.id, accountIdentities.identityId))
      .where(contactsWhere(database, accountKey, key, filter))
      .get()?.n,
  )

export const contactAliases = ({ orm }: StoreContext, accountKey: number): Map<Id, string> =>
  new Map(
    orm
      .select({ id: identities.externalId, alias: aliases.name })
      .from(aliases)
      .innerJoin(identities, eq(identities.id, aliases.aliasableId))
      .where(and(eq(aliases.aliasableType, "identity"), eq(aliases.display, 1), eq(aliases.accountId, accountKey)))
      .all()
      .map(({ id, alias }) => [id, alias] as const),
  )

export const refreshRecency = ({ orm }: StoreContext, accountKey: number): void => {
  orm
    .update(accountIdentities)
    .set({
      lastMessagedAt: sql`coalesce(
        (SELECT max(${chats.lastMessageAt}) FROM ${chatMembers} CROSS JOIN ${chats} ON ${chats.id} = ${chatMembers.chatId}
          WHERE ${chatMembers.identityId} = ${accountIdentities.identityId} AND ${chats.accountId} = ${accountIdentities.accountId}
            AND ${chats.kind} = 'dialog'),
        (${unrecordedDialog(sql`d.last_message_at`, sql`(SELECT external_id FROM identities WHERE id = ${accountIdentities.identityId})`)}))`,
    })
    .where(eq(accountIdentities.accountId, accountKey))
    .run()
}

/**
 * Every name and username the account's store recorded for one person: profile revisions, then the names on their
 * messages that no revision holds. Grouped by identity, never by name, so two people who shared one stay apart.
 */
export const namesOf = ({ orm }: StoreContext, accountKey: number, provider: Provider, nativeId: Id): PersonAlias[] => {
  const person = orm
    .select({ pk: identities.id })
    .from(identities)
    .innerJoin(accountIdentities, eq(accountIdentities.identityId, identities.id))
    .where(
      and(
        eq(identities.provider, provider),
        eq(identities.externalId, nativeId),
        eq(accountIdentities.accountId, accountKey),
      ),
    )
    .get()
  if (!person) return []
  const profile = new Map<string, PersonAlias>()
  const revisions = orm
    .select({ name: identityRevisions.name, username: identityRevisions.username, at: identityRevisions.createdAt })
    .from(identityRevisions)
    .where(eq(identityRevisions.identityId, person.pk))
    .orderBy(asc(identityRevisions.createdAt), asc(identityRevisions.id))
    .all()
  for (const { name, username, at } of revisions) {
    // A chat's member or partner is saved before their profile, by id alone: that is no name they had.
    if (name === null && username === null) continue
    const key = JSON.stringify([name, username])
    const seen = toIso(at) as string
    const known = profile.get(key)
    if (known) known.lastSeenAt = seen
    else profile.set(key, { ...aliasOf(name, username), firstSeenAt: seen, lastSeenAt: seen, source: "profile" })
  }
  const named = new Set(revisions.map(({ name }) => name))
  const fromMessages = orm
    .select({
      name: messages.senderName,
      first: sql<number>`min(${messages.sentAt})`,
      last: sql<number>`max(${messages.sentAt})`,
    })
    .from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .where(
      and(
        eq(messages.senderIdentityId, person.pk),
        eq(chats.accountId, accountKey),
        isNull(messages.deletedAt),
        isNotNull(messages.senderName),
      ),
    )
    .groupBy(messages.senderName)
    .orderBy(asc(sql`min(${messages.sentAt})`))
    .all()
    .filter(({ name }) => !named.has(name))
    .map(({ name, first, last }) => ({
      ...aliasOf(name, null),
      firstSeenAt: toIso(first) as string,
      lastSeenAt: toIso(last) as string,
      source: "messages" as const,
    }))
  return [...profile.values(), ...fromMessages]
}

const aliasOf = (name: string | null, username: string | null) => ({
  ...(name === null ? {} : { name }),
  ...(username === null ? {} : { username }),
})

/** Stable provider identity only; participant labels never resolve or merge other people. */
export const meetingIdentityPk = (context: StoreContext, accountId: number, identity: IdentityInput): number => {
  if (!identity.provider || !identity.externalId) throw new CliError("validation_error", "Invalid identity key")
  const associatePerson = identity.associatePerson === true
  const phone = identity.phone ? e164Of(identity.phone, undefined) : undefined
  const saved = saveIdentity(
    context,
    identity.provider,
    identity.externalId,
    identity.name,
    // A meeting's label is one call's word, like a message's; a participant may be the owner, unmarked.
    { metadata: identity.metadata, ...(phone ? { phone } : {}), nameFrom: "own message" },
    false,
    associatePerson,
  )
  if (associatePerson) statementsOf(context.orm).seen.run({ accountId, identityId: saved.pk, createdAt: context.now() })
  return saved.pk
}

export const phoneOf = ({ orm }: StoreContext, provider: Provider, nativeId: Id): string | null =>
  orm
    .select({ phone: identities.phone })
    .from(identities)
    .where(and(eq(identities.provider, provider), eq(identities.externalId, nativeId)))
    .get()?.phone ?? null
