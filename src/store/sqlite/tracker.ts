import { trimUrl } from "../../domain/google-documents.js"
import { normalizedValue } from "../../domain/mentions.js"
import {
  type StateType,
  type TrackerKind,
  type TrackerRecords,
  trackerBodyOf,
  trackerParentOf,
  trackerTitleOf,
} from "../../domain/tracker.js"
import { clauseIn, type QueryWord, type StoredWord, tokensOf, wordMatches } from "../../search/word-match.js"
import type { CacheDatabase } from "../driver.js"
import { fold, normalize } from "../normalize.js"
import type { AccountKey } from "../types.js"
import { accountPk, findAccountPk } from "./accounts.js"
import { excerptOf } from "./crm-files.js"
import { relinkTrackerKeys, writeTrackerItemMentions } from "./mention-drain.js"
import type { StoreContext } from "./open.js"
import { respelledWords } from "./respelled-query.js"
import { writeState } from "./sync.js"
import { titleTrigramsOver } from "./title-trigrams.js"
import {
  dropTrackerChunks,
  isChunkedTrackerKind,
  nearestTrackerItems,
  refreshTrackerChunks,
  trackerChunksLeft,
  trackerChunksToEmbed,
  trackerChunkWriter,
  trackerEmbedded,
} from "./tracker-chunks.js"
import { assertOutsideWrite, letWaitersIn, write } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"
import { wordQueryOf } from "./word-query.js"
import { SOURCE_WORDS } from "./words.js"

/** A live issue before a deleted one; `kind = 'issue'` is written out, or SQLite cannot use the partial index. */
export const ISSUE_BY_KEY =
  "FROM tracker_items t WHERE t.account_id = ? AND t.kind = 'issue' AND t.key_folded = upper(?) " +
  "ORDER BY t.deleted_at IS NOT NULL, t.out_of_scope_at IS NOT NULL LIMIT 1"

/** One stored tracker record with what the store keeps beside it. */
export interface TrackerItem<K extends TrackerKind = TrackerKind> {
  kind: K
  record: TrackerRecords[K]
  /** The tracker no longer lists it. */
  deletedAt: number | null
  /** Its container left the chosen ones (`TrackerStore.scopeOut`): lists and search skip it. */
  outOfScopeAt: number | null
  syncedAt: number
}

/** What `list` narrows to; an issue filter names the tracker's ids, as the records hold them. */
export interface TrackerFilter {
  /** A comment's issue, a milestone's project, an issue's, a state's or a label's team. */
  parent?: string
  /** Issues only; several ids match any of them, as a name every team's state has. */
  assignee?: string | readonly string[] | null
  project?: string | readonly string[]
  milestone?: string | readonly string[] | null
  /** Issues due on these days, both ends included (`YYYY-MM-DD`); `null`, the issues with no due date. */
  due?: { from?: string; to?: string } | null
  /** Rows whose name holds each of these, in any letter case. */
  named?: readonly string[]
  state?: string | readonly string[]
  /** Issues whose state is of one of these types. */
  stateTypes?: readonly StateType[]
  label?: string | readonly string[]
  /** Issues only; `null`, the issues in no sprint. */
  sprint?: string | readonly string[] | null
  /** Archived rows too; absent, only the live ones. */
  archived?: boolean
  /** Issues opened, last changed, or done or canceled in these times (ms, both ends included). */
  created?: TrackerWindow
  updated?: TrackerWindow
  closed?: TrackerWindow
  limit?: number
  offset?: number
}

export interface TrackerWindow {
  from?: number
  until?: number
}

const WINDOW_COLUMNS: Record<"created" | "updated" | "closed", string> = {
  created: "t.source_created_at",
  updated: "t.source_updated_at",
  closed: "coalesce(json_extract(t.data, '$.completedAt'), json_extract(t.data, '$.canceledAt'))",
}

export interface TrackerHit {
  account: AccountKey
  item: TrackerItem
  excerpt: string
}

export interface TrackerSearch {
  words: string[]
  anyWord?: boolean
  /** An item holding any of these, in any form a searched word would match, is left out. */
  without?: string[]
  exact?: boolean
  /** Absent: every tracker account's. */
  accounts?: AccountKey[]
  kinds?: readonly TrackerKind[]
  limit?: number
  offset?: number
  /** `false`: a word no row holds stays as typed, with no nearest spellings, for `search all --quick`. */
  respell?: boolean
}

/** An issue, a project or a comment found by meaning: the cosine of its nearest chunk. */
export interface TrackerNearest {
  account: AccountKey
  item: TrackerItem
  score: number
}

/** A tracker user joined to the one person the store knows by the same e-mail. */
export interface TrackerPerson {
  user: string
  person: string
  name: string | null
}

export interface TrackerStore {
  /**
   * Upserts records of one kind; a field a record leaves out keeps its stored value, and a record listed again after
   * the tracker stopped listing it comes back. A record the tracker calls `deleted` is marked deleted, and an issue
   * takes its comments with it. Answers how many changed: a row read again as it was stored is not counted. `state`
   * is the account's sync state saved in the same transaction, as a sync's cursor after the page.
   */
  save<K extends TrackerKind>(
    key: AccountKey,
    kind: K,
    records: readonly TrackerRecords[K][],
    now: number,
    state?: Record<string, string>,
  ): Promise<number>
  /**
   * After a complete list of the kind's ids: marks deleted every stored one the list lacks that has not been synced
   * since `before`, so a row saved while the list was read is never taken for a deleted one, and the comments of an
   * issue it marks. Answers how many of the kind. `state` is saved in the same transaction; a dry run writes nothing.
   * `scope`: only the rows of that container (`TrackerSourceTraits.scoped`), the list being of it alone.
   */
  removeUnlisted(
    key: AccountKey,
    kind: TrackerKind,
    listed: readonly string[],
    before: number,
    now: number,
    options?: { dryRun?: boolean; state?: Record<string, string>; scope?: string },
  ): Promise<number>
  get<K extends TrackerKind>(key: AccountKey, kind: K, externalId: string): Promise<TrackerItem<K> | undefined>
  /** An issue by its readable key (`ENG-12`), in any letter case. */
  issueByKey(key: AccountKey, issueKey: string): Promise<TrackerItem<"issue"> | undefined>
  /**
   * Live issues whose key ends with one of `endings` in any letter case (`#806`, `-12`, `/app#806`), or whose own
   * web address is `url`; at most `limit`, so a caller can tell one from several.
   */
  issuesLoosely(
    key: AccountKey,
    named: { endings?: readonly string[]; url?: string },
    limit: number,
  ): Promise<TrackerItem<"issue">[]>
  /**
   * Live issues whose links or text hold the URL (a pull request's, a commit's), compared as `url` mentions store it:
   * tracking parameters and the fragment dropped. Absent `accounts`: every tracker account's.
   */
  issuesByUrl(
    url: string,
    accounts?: readonly AccountKey[],
  ): Promise<{ account: AccountKey; item: TrackerItem<"issue"> }[]>
  /** Live rows of a kind, newest change first; deleted ones never. */
  list<K extends TrackerKind>(
    key: AccountKey,
    kind: K,
    filter?: TrackerFilter,
  ): Promise<{ items: TrackerItem<K>[]; hasMore: boolean }>
  /**
   * Issues, projects and comments by their words. `capped`: the index offered more rows than are read for one search,
   * so a later row holding the words may be left out; `hasMore` is set while the page found any.
   */
  find(search: TrackerSearch): Promise<{ items: TrackerHit[]; hasMore: boolean; capped?: true }>
  /**
   * Marks the rows of `kinds` in each container of `out` as out of scope, and clears the mark of every row whose
   * container is not in `out` any more, with `state` in the same transaction. Lists, search, `issuesByUrl` and
   * meaning skip a marked row; `get` and `issueByKey` still answer it, with `outOfScopeAt`. Answers how many changed.
   */
  scopeOut(
    key: AccountKey,
    kinds: readonly TrackerKind[],
    out: readonly string[],
    now: number,
    state?: Record<string, string>,
  ): Promise<number>
  /** Live rows of the kind, archived ones included; with `scope`, of that container only. */
  count(key: AccountKey, kind: TrackerKind, scope?: string): Promise<number>
  /** The tracker users among `users` whose e-mail, in any letter case, an identity linked to one person has. */
  people(key: AccountKey, users: readonly string[]): Promise<TrackerPerson[]>
  /**
   * Before embedding: drops the chunks of issues, projects and comments the tracker no longer lists, and cuts those
   * of live ones saved before they were searched by meaning. `save` and `removeUnlisted` keep the rest in step.
   */
  refreshChunks(options?: { until?: () => boolean }): Promise<{ dropped: number; added: number; left: boolean }>
  /** Live issues', projects' and comments' chunks with no vector of `model`, by hash from `after`, with their text. */
  chunksToEmbed(model: string, options: { after?: string; limit: number }): Promise<{ hash: string; text: string }[]>
  /** How many chunks `chunksToEmbed` would still give, at most. */
  chunksLeft(model: string): Promise<number>
  /** Whether a live item of these accounts has a vector of `model`. */
  embedded(model: string, accounts: readonly AccountKey[]): Promise<boolean>
  /**
   * Live issues, projects and comments of these accounts nearest in meaning to `query`, archived ones too, each by its
   * best chunk, best first. Vectors are unit length.
   */
  nearest(
    model: string,
    query: Float32Array,
    options: { limit: number; accounts: readonly AccountKey[] },
  ): Promise<TrackerNearest[]>
}

const MOST = 500

/** The rows of one container: a team is its own, a comment its issue's, the rest their `team`'s (`parent_id`). */
const inScope = (kind: TrackerKind) =>
  kind === "team"
    ? " AND external_id = ?"
    : kind === "comment"
      ? " AND parent_id IN (SELECT external_id FROM tracker_items WHERE account_id = ? AND kind = 'issue' AND parent_id = ?)"
      : " AND parent_id = ?"

const scopeParams = (kind: TrackerKind, accountId: number, scope: string) =>
  kind === "comment" ? [accountId, scope] : [scope]
/** How many rows the index may offer one search; each is read and its words checked. */
const CANDIDATES = 2_000
const PAGE = 200
/** Items one write of a sync marks gone or out of scope. */
const UNLISTED_BATCH = 500
const SCOPE_BATCH = 1_000

type Row = Record<string, unknown>

const itemOf = <K extends TrackerKind>(row: Row): TrackerItem<K> => ({
  kind: String(row.kind) as K,
  record: JSON.parse(String(row.data)) as TrackerRecords[K],
  deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
  outOfScopeAt: row.out_of_scope_at == null ? null : Number(row.out_of_scope_at),
  syncedAt: Number(row.synced_at),
})

const COLUMNS = "t.kind, t.data, t.deleted_at, t.out_of_scope_at, t.synced_at"

const definedOnly = (record: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined))

/** `store rebuild`: the normalized copies follow the current normalizer, then the word index is filled again. */
export const resetTrackerItemWords = (database: CacheDatabase): number => {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tracker_item_words'").get()) return 0
  return write(database, () => {
    const update = database.prepare("UPDATE tracker_items SET normalized_text = ? WHERE id = ?")
    for (const row of database.prepare("SELECT id, title, body, normalized_text FROM tracker_items").all()) {
      const normalized = normalize([row.title, row.body].filter(Boolean).join("\n"))
      if (normalized !== row.normalized_text) update.run(normalized, Number(row.id))
    }
    database.exec("INSERT INTO tracker_item_words (tracker_item_words) VALUES ('delete-all')")
    const { changes } = database
      .prepare(
        "INSERT INTO tracker_item_words (rowid, normalized_text) SELECT id, normalized_text FROM tracker_items " +
          "WHERE normalized_text <> ''",
      )
      .run()
    return Number(changes)
  })
}

const keyOf = (data: unknown): string | undefined =>
  data == null ? undefined : (JSON.parse(String(data)) as { key?: string }).key

const linksOf = (data: unknown): string =>
  data == null ? "" : JSON.stringify((JSON.parse(String(data)) as { links?: unknown }).links ?? null)

/**
 * Issues whose links or text hold a URL, by the `url` mentions their save wrote: `mentions (kind, value)` gives the
 * rows, so no tracker row is read but the ones found.
 */
export const ISSUES_BY_URL =
  "SELECT DISTINCT t.id FROM mentions mn JOIN tracker_items t ON t.id = mn.source_id " +
  "WHERE mn.kind = 'url' AND mn.value = ? AND mn.source_type = 'tracker_item' AND t.kind = 'issue' " +
  "AND t.deleted_at IS NULL AND t.out_of_scope_at IS NULL ORDER BY t.id"

const ISSUE_FIELDS = {
  assignee: "assignee",
  project: "project",
  milestone: "milestone",
  state: "state",
  sprint: "sprint",
} as const

/**
 * Marks the live comments of these issues deleted with them; a comment of a trashed issue is only archived in Linear,
 * and would stay found under an issue that is gone.
 */
const deleteComments = (database: CacheDatabase, accountId: number, issues: readonly string[], now: number) => {
  if (!issues.length) return
  const ids = database
    .prepare(
      "UPDATE tracker_items SET deleted_at = ? WHERE account_id = ? AND kind = 'comment' AND deleted_at IS NULL " +
        "AND parent_id IN (SELECT value FROM json_each(?)) RETURNING id",
    )
    .all(now, accountId, JSON.stringify(issues))
    .map((row) => Number(row.id))
  dropTrackerChunks(database, ids)
}

export const trackerStoreOver = (context: StoreContext): TrackerStore => {
  const { database } = context

  const saveStates = (accountId: number, state: Record<string, string> = {}) => {
    for (const [name, value] of Object.entries(state)) writeState(context, accountId, name, value)
  }

  const save = <K extends TrackerKind>(
    key: AccountKey,
    kind: K,
    records: readonly TrackerRecords[K][],
    now: number,
    state?: Record<string, string>,
  ) =>
    write(database, () => {
      const accountId = accountPk(context, key)
      const stored = database.prepare(
        "SELECT data, title, body, deleted_at FROM tracker_items WHERE account_id = ? AND kind = ? AND external_id = ?",
      )
      const issueDeletedAt = database.prepare(
        "SELECT deleted_at FROM tracker_items WHERE account_id = ? AND kind = 'issue' AND external_id = ?",
      )
      const reviveComments = database.prepare(
        "UPDATE tracker_items SET deleted_at = NULL WHERE account_id = ? AND kind = 'comment' AND parent_id = ? " +
          "AND deleted_at = ?",
      )
      let changed = 0
      const scope = database.prepare("SELECT scope FROM accounts WHERE id = ?").get(accountId)?.scope
      const chunked = isChunkedTrackerKind(kind)
      const chunk = trackerChunkWriter(database)
      const released: string[] = []
      const texts: number[] = []
      const keys: string[] = []
      const comments = database.prepare(
        "SELECT id, title, body, coalesce(source_updated_at, synced_at) AS at FROM tracker_items " +
          "WHERE account_id = ? AND kind = 'comment' AND parent_id = ? AND deleted_at IS NULL",
      )
      const upsert = database.prepare(
        "INSERT INTO tracker_items (account_id, kind, external_id, parent_id, title, title_folded, body, " +
          "normalized_text, data, source_created_at, source_updated_at, archived_at, deleted_at, synced_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id, kind, external_id) DO UPDATE SET parent_id = excluded.parent_id, " +
          "title = excluded.title, title_folded = excluded.title_folded, body = excluded.body, " +
          "normalized_text = excluded.normalized_text, data = excluded.data, " +
          "source_created_at = excluded.source_created_at, source_updated_at = excluded.source_updated_at, " +
          "archived_at = excluded.archived_at, deleted_at = CASE WHEN excluded.deleted_at IS NULL THEN NULL " +
          "ELSE coalesce(tracker_items.deleted_at, excluded.deleted_at) END, synced_at = excluded.synced_at " +
          "RETURNING id, deleted_at",
      )
      for (const record of records) {
        const before = stored.get(accountId, kind, record.externalId)
        // A field the tracker left out of this read keeps what the store knew: a read never erases by omission.
        const merged = {
          ...(before ? (JSON.parse(String(before.data)) as object) : {}),
          ...definedOnly(record),
        } as unknown as TrackerRecords[K]
        const title = trackerTitleOf(kind, merged)
        const body = trackerBodyOf(kind, merged) ?? null
        const data = JSON.stringify(merged)
        // A comment saved under a deleted issue goes with it: Linear lists it as archived, not deleted.
        const parentGone =
          kind === "comment"
            ? issueDeletedAt.get(accountId, (merged as TrackerRecords["comment"]).issue ?? null)?.deleted_at
            : undefined
        const deletedAt = merged.deleted === true ? now : parentGone == null ? null : Number(parentGone)
        const saved = upsert.get(
          accountId,
          kind,
          merged.externalId,
          trackerParentOf(kind, merged) ?? null,
          title,
          fold(title),
          body,
          normalize([title, body].filter(Boolean).join("\n")),
          data,
          merged.createdAt ?? null,
          merged.updatedAt ?? null,
          merged.archivedAt ?? null,
          deletedAt,
          now,
        )
        const gone = saved?.deleted_at != null
        if (!before || before.data !== data || (before.deleted_at != null) !== gone) changed += 1
        if (
          (kind === "issue" || kind === "comment") &&
          (before?.title !== title || (before?.body ?? null) !== body || linksOf(before?.data) !== linksOf(data))
        )
          texts.push(Number(saved?.id))
        // A key whose issue appears, goes or is renamed may now name one issue, or none.
        if (
          kind === "issue" &&
          (keyOf(before?.data) !== (merged as TrackerRecords["issue"]).key || (before?.deleted_at != null) !== gone)
        )
          for (const one of [keyOf(before?.data), (merged as TrackerRecords["issue"]).key]) if (one) keys.push(one)
        if (gone) {
          if (before?.deleted_at == null) {
            if (chunked) dropTrackerChunks(database, [Number(saved?.id)])
            if (kind === "issue") deleteComments(database, accountId, [merged.externalId], Number(saved?.deleted_at))
          }
          continue
        }
        if (kind === "issue" && before?.deleted_at != null)
          reviveComments.run(accountId, merged.externalId, Number(before.deleted_at))
        // Most rows of a sync come back with the text they had; their chunks stay, and only a revived row needs new.
        const same = before?.deleted_at == null && before?.title === title && (before?.body ?? null) === body
        // A comment is embedded after its issue's key and title, so a new, revived, renamed or moved issue cuts its
        // comments again.
        if (
          kind === "issue" &&
          (before?.deleted_at !== null ||
            before.title !== title ||
            keyOf(before.data) !== (merged as TrackerRecords["issue"]).key)
        )
          for (const row of comments.all(accountId, merged.externalId)) {
            const freed = chunk(
              {
                id: Number(row.id),
                accountId,
                kind: "comment",
                title: String(row.title),
                body: row.body == null ? null : String(row.body),
                parent: merged.externalId,
                occurredAt: Number(row.at),
                scope: scope == null ? null : String(scope),
              },
              now,
            )
            for (const hash of freed?.released ?? []) released.push(hash)
          }
        if (!chunked || same) continue
        const freed = chunk(
          {
            id: Number(saved?.id),
            accountId,
            kind,
            title,
            body,
            parent: trackerParentOf(kind, merged) ?? null,
            occurredAt: merged.updatedAt ?? now,
            scope: scope == null ? null : String(scope),
          },
          now,
        )
        for (const hash of freed?.released ?? []) released.push(hash)
      }
      dropUnusedVectors(database, released)
      writeTrackerItemMentions(database, now, texts)
      relinkTrackerKeys(database, now, keys)
      saveStates(accountId, state)
      return changed
    })

  /**
   * Linear moves no `updatedAt` when an issue leaves the trash, so the id pass listing a deleted row again is the
   * only sign it is back. A comment stays deleted while its issue is: Linear lists a trashed issue's comments.
   */
  /** The deleted items among `listed`: one seek per listed id, so read before the write that restores them. */
  const deletedAmong = (accountId: number, kind: TrackerKind, listed: readonly string[]): Row[] =>
    database
      .prepare(
        "SELECT t.id, t.external_id, t.deleted_at, t.key_folded FROM tracker_items t WHERE t.account_id = ? AND t.kind = ? " +
          "AND t.deleted_at IS NOT NULL AND t.external_id IN (SELECT value FROM json_each(?)) " +
          "AND (t.kind <> 'comment' OR NOT EXISTS (SELECT 1 FROM tracker_items i WHERE i.account_id = t.account_id " +
          "AND i.kind = 'issue' AND i.external_id = t.parent_id AND i.deleted_at IS NOT NULL))",
      )
      .all(accountId, kind, JSON.stringify(listed))

  const restoreListed = (accountId: number, kind: TrackerKind, found: Row[], now: number) => {
    const restore = database.prepare(
      "UPDATE tracker_items SET deleted_at = NULL, data = CASE WHEN json_extract(data, '$.deleted') IS NULL " +
        "THEN data ELSE json_set(data, '$.deleted', json('false')) END WHERE id = ? AND deleted_at = ? RETURNING id",
    )
    const comments = database.prepare(
      "UPDATE tracker_items SET deleted_at = NULL WHERE account_id = ? AND kind = 'comment' AND parent_id = ? " +
        "AND deleted_at = ?",
    )
    const restored = found.filter((row) => restore.get(Number(row.id), Number(row.deleted_at)))
    if (kind === "issue")
      for (const row of restored) comments.run(accountId, String(row.external_id), Number(row.deleted_at))
    relinkTrackerKeys(
      database,
      now,
      restored.flatMap((row) => (row.key_folded ? [String(row.key_folded)] : [])),
    )
  }

  const removeUnlisted = (
    key: AccountKey,
    kind: TrackerKind,
    listed: readonly string[],
    before: number,
    now: number,
    { dryRun = false, state, scope }: { dryRun?: boolean; state?: Record<string, string>; scope?: string } = {},
  ) => {
    const found = findAccountPk(context, key)
    if (found === undefined && (dryRun || !state)) return 0
    const keep = new Set(listed)
    // The account's live items of the kind are read without the lock: a large account's whole list read inside the
    // write held it for as long as the read took. Each batch checks its rows again under the lock.
    const unlisted =
      found === undefined
        ? []
        : database
            .prepare(
              "SELECT id, external_id FROM tracker_items WHERE account_id = ? AND kind = ? AND deleted_at IS NULL " +
                `AND synced_at < ?${scope === undefined ? "" : inScope(kind)}`,
            )
            .all(found, kind, before, ...(scope === undefined ? [] : scopeParams(kind, found, scope)))
            .filter((row) => !keep.has(String(row.external_id)))
            .map((row) => Number(row.id))
    if (dryRun) return unlisted.length
    assertOutsideWrite(database)
    const mark = database.prepare(
      "UPDATE tracker_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND synced_at < ? " +
        "RETURNING external_id, key_folded",
    )
    let removed = 0
    for (let at = 0; at < unlisted.length; at += UNLISTED_BATCH) {
      write(database, () => {
        const marked: number[] = []
        const issues: string[] = []
        const keys: string[] = []
        for (const id of unlisted.slice(at, at + UNLISTED_BATCH)) {
          const row = mark.get(now, id, before)
          if (!row) continue
          marked.push(id)
          if (kind === "issue") issues.push(String(row.external_id))
          if (kind === "issue" && row.key_folded) keys.push(String(row.key_folded))
        }
        if (isChunkedTrackerKind(kind)) dropTrackerChunks(database, marked)
        deleteComments(database, found as number, issues, now)
        relinkTrackerKeys(database, now, keys)
        removed += marked.length
      })
      letWaitersIn()
    }
    const back = found === undefined ? [] : deletedAmong(found, kind, listed)
    write(database, () => {
      const accountId = found ?? accountPk(context, key)
      restoreListed(accountId, kind, back, now)
      saveStates(accountId, state)
    })
    return removed
  }

  const scopeOut = (
    key: AccountKey,
    kinds: readonly TrackerKind[],
    out: readonly string[],
    now: number,
    state?: Record<string, string>,
  ) => {
    const found = findAccountPk(context, key)
    if (found === undefined && !state) return 0
    assertOutsideWrite(database)
    let count = 0
    // A container that leaves scope marks every item in it, and each sync reads the container again: the ids are read
    // without the lock, and each write marks at most `SCOPE_BATCH` of them, checked again under the lock.
    const inBatches = (sql: string, setTo: number | null, params: (string | number)[]) => {
      if (found === undefined) return
      const ids = database
        .prepare(`SELECT id FROM tracker_items WHERE ${sql}`)
        .all(...params)
        .map(({ id }) => Number(id))
      const step = database.prepare(
        `UPDATE tracker_items SET out_of_scope_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND ${sql}
          RETURNING kind, key_folded`,
      )
      for (let at = 0; at < ids.length; at += SCOPE_BATCH) {
        count += write(database, () => {
          const changed = step.all(setTo, JSON.stringify(ids.slice(at, at + SCOPE_BATCH)), ...params)
          relinkTrackerKeys(
            database,
            now,
            changed.flatMap((row) => (row.kind === "issue" && row.key_folded ? [String(row.key_folded)] : [])),
          )
          return changed.length
        })
        letWaitersIn()
      }
    }
    // Reads the marked rows through their partial index, so a sync with nothing out of scope reads none.
    inBatches(
      "account_id = ? AND out_of_scope_at IS NOT NULL AND " +
        "(kind NOT IN (SELECT value FROM json_each(?)) OR coalesce(CASE kind WHEN 'team' THEN external_id " +
        "WHEN 'comment' THEN (SELECT i.parent_id FROM tracker_items i WHERE i.account_id = " +
        "tracker_items.account_id AND i.kind = 'issue' AND i.external_id = tracker_items.parent_id) ELSE " +
        "parent_id END, '') NOT IN (SELECT value FROM json_each(?)))",
      null,
      [found as number, JSON.stringify(kinds), JSON.stringify(out)],
    )
    // Every sync, so a row written into a container after it left (`issues create`) is marked too.
    for (const kind of kinds)
      for (const scope of out)
        inBatches(`account_id = ? AND kind = ? AND out_of_scope_at IS NULL${inScope(kind)}`, now, [
          found as number,
          kind,
          ...scopeParams(kind, found as number, scope),
        ])
    write(database, () => saveStates(found ?? accountPk(context, key), state))
    return count
  }

  const list = <K extends TrackerKind>(key: AccountKey, kind: K, filter: TrackerFilter = {}) => {
    const accountId = findAccountPk(context, key)
    if (accountId === undefined) return { items: [] as TrackerItem<K>[], hasMore: false }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), MOST)
    const params: (string | number)[] = [accountId, kind]
    let sql =
      `SELECT ${COLUMNS} FROM tracker_items t WHERE t.account_id = ? AND t.kind = ? AND t.deleted_at IS NULL ` +
      "AND t.out_of_scope_at IS NULL"
    if (!filter.archived) sql += " AND t.archived_at IS NULL"
    if (filter.parent !== undefined) {
      sql += " AND t.parent_id = ?"
      params.push(filter.parent)
    }
    for (const [name, field] of Object.entries(ISSUE_FIELDS)) {
      const value = filter[name as keyof typeof ISSUE_FIELDS]
      if (value === undefined) continue
      if (value === null) sql += ` AND json_extract(t.data, '$.${field}') IS NULL`
      else {
        const ids = typeof value === "string" ? [value] : value
        sql += ids.length ? ` AND json_extract(t.data, '$.${field}') IN (${ids.map(() => "?").join(", ")})` : " AND 0"
        for (const id of ids) params.push(id)
      }
    }
    if (filter.due === null) sql += " AND json_extract(t.data, '$.dueDate') IS NULL"
    else if (filter.due) {
      const { from, to } = filter.due
      sql += " AND json_extract(t.data, '$.dueDate') IS NOT NULL"
      if (from !== undefined) {
        sql += " AND json_extract(t.data, '$.dueDate') >= ?"
        params.push(from)
      }
      if (to !== undefined) {
        sql += " AND json_extract(t.data, '$.dueDate') <= ?"
        params.push(to)
      }
    }
    for (const [name, column] of Object.entries(WINDOW_COLUMNS)) {
      const window = filter[name as keyof typeof WINDOW_COLUMNS]
      if (!window) continue
      sql += ` AND ${column} IS NOT NULL`
      if (window.from !== undefined) {
        sql += ` AND ${column} >= ?`
        params.push(window.from)
      }
      if (window.until !== undefined) {
        sql += ` AND ${column} <= ?`
        params.push(window.until)
      }
    }
    for (const part of filter.named ?? []) {
      sql += " AND instr(t.title_folded, ?) > 0"
      params.push(fold(part.trim()))
    }
    if (filter.label !== undefined) {
      const ids = typeof filter.label === "string" ? [filter.label] : filter.label
      sql += ids.length
        ? ` AND EXISTS (SELECT 1 FROM json_each(t.data, '$.labels') l WHERE l.value IN (${ids.map(() => "?").join(", ")}))`
        : " AND 0"
      for (const id of ids) params.push(id)
    }
    if (filter.stateTypes?.length) {
      sql +=
        " AND EXISTS (SELECT 1 FROM tracker_items s WHERE s.account_id = t.account_id AND s.kind = 'state' " +
        `AND s.external_id = json_extract(t.data, '$.state') AND json_extract(s.data, '$.type') IN (${filter.stateTypes
          .map(() => "?")
          .join(", ")}))`
      for (const type of filter.stateTypes) params.push(type)
    }
    sql += " ORDER BY coalesce(t.source_updated_at, t.synced_at) DESC, t.id DESC LIMIT ? OFFSET ?"
    params.push(limit + 1, filter.offset ?? 0)
    const rows = database.prepare(sql).all(...params)
    return { items: rows.slice(0, limit).map((row) => itemOf<K>(row)), hasMore: rows.length > limit }
  }

  const find = async ({
    words,
    anyWord = false,
    without = [],
    exact = false,
    accounts,
    kinds,
    limit,
    offset = 0,
    respell = true,
  }: TrackerSearch) => {
    const fixes = await respelledWords(context, words, SOURCE_WORDS.tracker, exact || !respell)
    const query = wordQueryOf(words, exact, fixes)
    if (!query) return { items: [], hasMore: false }
    const excluded = wordQueryOf(without, exact)?.clauses ?? []
    const most = Math.min(Math.max(limit ?? 100, 1), MOST)
    const scoped = accounts?.map((one) => findAccountPk(context, one)).filter((one) => one !== undefined) ?? []
    if (accounts !== undefined && !scoped.length) return { items: [], hasMore: false }
    const params: (string | number)[] = [query.match(anyWord)]
    let sql =
      "SELECT t.id FROM tracker_items t " +
      "JOIN (SELECT rowid, rank FROM tracker_item_words WHERE tracker_item_words MATCH ?) w ON w.rowid = t.id " +
      "WHERE t.deleted_at IS NULL AND t.out_of_scope_at IS NULL"
    if (accounts !== undefined) {
      sql += ` AND t.account_id IN (${scoped.map(() => "?").join(", ")})`
      for (const id of scoped) params.push(id)
    }
    if (kinds?.length) {
      sql += ` AND t.kind IN (${kinds.map(() => "?").join(", ")})`
      for (const kind of kinds) params.push(kind)
    }
    sql += " ORDER BY w.rank, t.source_updated_at DESC, t.id DESC LIMIT ?"
    // One read of the index for the ids, then the rows in pages: paging the ranked query by OFFSET ranks it again for
    // every page.
    const ids = database
      .prepare(sql)
      .all(...params, CANDIDATES + 1)
      .map(({ id }) => Number(id))
    const capped = ids.length > CANDIDATES
    const rowsOf = database.prepare(
      `SELECT ${COLUMNS}, t.id, t.account_id, t.title, t.body, a.provider, a.external_id AS account FROM tracker_items t ` +
        "JOIN accounts a ON a.id = t.account_id WHERE t.id IN (SELECT value FROM json_each(?))",
    )
    const wanted = offset + most + 1
    const found: { row: Row; held: StoredWord[]; hit: QueryWord[][]; score: number; at: number }[] = []
    let read = 0
    // Each candidate's own words decide. All words matched rank by the index alone, so the reading stops once the page
    // is full; some of them rank by how many matched first, over every candidate.
    for (let at = 0; at < Math.min(ids.length, CANDIDATES); at += PAGE) {
      if (!anyWord && found.length >= wanted) break
      const batch = ids.slice(at, Math.min(at + PAGE, CANDIDATES))
      const byId = new Map(rowsOf.all(JSON.stringify(batch)).map((row) => [Number(row.id), row]))
      for (const id of batch) {
        const row = byId.get(id)
        if (!row) continue
        read += 1
        const held = tokensOf([row.title, row.body].filter(Boolean).join("\n")).map((token) => ({
          token,
          literal: fold(token),
        }))
        if (excluded.some((clause) => clauseIn(clause, held, exact))) continue
        const hit = query.clauses.filter((clause) => clauseIn(clause, held, exact))
        if (anyWord ? hit.length > 0 : hit.length === query.clauses.length)
          found.push({ row, held, hit, score: hit.length, at: read })
        if (!anyWord && found.length >= wanted) break
      }
    }
    const known = new Set(found.map(({ row }) => Number(row.id)))
    // A piece inside a title word (`miner` in AsicMinerValue) comes after every hit the words found, as in notes.
    const titled =
      exact || (kinds?.length && !kinds.includes("issue"))
        ? []
        : (await titleTrigramsOver(context).holding("tracker_item", words.join(" ")))
            .map(({ id }) => id)
            .filter((id) => !known.has(id))
    const scope = new Set(scoped)
    const pieces = titled.length
      ? rowsOf
          .all(JSON.stringify(titled))
          .filter((row) => accounts === undefined || scope.has(Number(row.account_id)))
          .filter((row) => {
            const held = tokensOf([row.title, row.body].filter(Boolean).join("\n")).map((token) => ({
              token,
              literal: fold(token),
            }))
            return !excluded.some((clause) => clauseIn(clause, held, exact))
          })
          .sort((a, b) => titled.indexOf(Number(a.id)) - titled.indexOf(Number(b.id)))
          .map((row) => ({ row, held: [] as StoredWord[], hit: [] as QueryWord[][], score: 0, at: 0 }))
      : []
    const rows = [...found.sort((a, b) => b.score - a.score || a.at - b.at), ...pieces].slice(offset, wanted)
    return {
      items: rows.slice(0, most).map(({ row, held, hit }): TrackerHit => {
        const matched = held
          .filter((word) =>
            hit.some((clause) => clause.some((one) => one.some((probe) => wordMatches(probe, word, exact)))),
          )
          .map(({ token }) => token)
        return {
          account: { provider: String(row.provider), account: String(row.account) },
          item: itemOf(row),
          excerpt: excerptOf([row.title, row.body].filter(Boolean).join("\n"), [...words, ...matched]),
        }
      }),
      // A capped search may hold more past what was read; an empty page ends the paging.
      hasMore: rows.length > most || (capped && rows.length > 0),
      ...(capped ? { capped: true as const } : {}),
    }
  }

  const accountIdsOf = (accounts: readonly AccountKey[]) =>
    accounts.flatMap((one) => {
      const id = findAccountPk(context, one)
      return id === undefined ? [] : [{ id, key: { provider: one.provider, account: one.account } }]
    })

  const nearest = (model: string, query: Float32Array, limit: number, accounts: readonly AccountKey[]) => {
    const item = database.prepare(`SELECT ${COLUMNS} FROM tracker_items t WHERE t.id = ?`)
    return accountIdsOf(accounts)
      .flatMap(({ id, key }) =>
        nearestTrackerItems(database, model, query, { accountId: id, limit }).flatMap(({ owner, score }) => {
          const row = item.get(owner)
          return row ? [{ account: key, item: itemOf(row), score }] : []
        }),
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
  }

  return {
    save: async (key, kind, records, now, state) => save(key, kind, records, now, state),
    removeUnlisted: async (key, kind, listed, before, now, options) =>
      removeUnlisted(key, kind, listed, before, now, options),
    get: async <K extends TrackerKind>(key: AccountKey, kind: K, externalId: string) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined) return undefined
      const row = database
        .prepare(`SELECT ${COLUMNS} FROM tracker_items t WHERE t.account_id = ? AND t.kind = ? AND t.external_id = ?`)
        .get(accountId, kind, externalId)
      return row ? itemOf<K>(row) : undefined
    },
    issueByKey: async (key, issueKey) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined) return undefined
      const row = database.prepare(`SELECT ${COLUMNS} ${ISSUE_BY_KEY}`).get(accountId, issueKey)
      return row ? itemOf<"issue">(row) : undefined
    },
    issuesLoosely: async (key, { endings = [], url }, limit) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined || (endings.length === 0 && url === undefined)) return []
      const ends = endings.map(() => "substr(t.key_folded, -length(?)) = upper(?)")
      const where = [...ends, ...(url === undefined ? [] : ["lower(json_extract(t.data, '$.url')) = lower(?)"])].join(
        " OR ",
      )
      return database
        .prepare(
          `SELECT ${COLUMNS} FROM tracker_items t WHERE t.account_id = ? AND t.kind = 'issue' ` +
            `AND t.deleted_at IS NULL AND t.out_of_scope_at IS NULL AND (${where}) ORDER BY t.id LIMIT ?`,
        )
        .all(accountId, ...endings.flatMap((ending) => [ending, ending]), ...(url === undefined ? [] : [url]), limit)
        .map((row) => itemOf<"issue">(row))
    },
    issuesByUrl: async (url, accounts) => {
      const allowed = accounts && new Set(accountIdsOf(accounts).map(({ id }) => id))
      const item = database.prepare(
        `SELECT ${COLUMNS}, t.account_id, a.provider, a.external_id AS account FROM tracker_items t ` +
          "JOIN accounts a ON a.id = t.account_id WHERE t.id = ?",
      )
      return database
        .prepare(ISSUES_BY_URL)
        .all(normalizedValue(trimUrl(url.trim())))
        .flatMap(({ id }) => {
          const row = item.get(Number(id))
          if (!row || (allowed && !allowed.has(Number(row.account_id)))) return []
          return [
            { account: { provider: String(row.provider), account: String(row.account) }, item: itemOf<"issue">(row) },
          ]
        })
    },
    scopeOut: async (key, kinds, out, now, state) => scopeOut(key, kinds, out, now, state),
    list: async (key, kind, filter) => list(key, kind, filter),
    find: async (search) => find(search),
    count: async (key, kind, scope) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined) return 0
      return Number(
        database
          .prepare(
            "SELECT count(*) AS n FROM tracker_items WHERE account_id = ? AND kind = ? AND deleted_at IS NULL" +
              (scope === undefined ? "" : inScope(kind)),
          )
          .get(accountId, kind, ...(scope === undefined ? [] : scopeParams(kind, accountId, scope)))?.n ?? 0,
      )
    },
    people: async (key, users) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined || users.length === 0) return []
      return database
        .prepare(
          "SELECT u.external_id AS user, p.id AS person, p.name AS name FROM tracker_items u " +
            // identities.email is stored lower case, so the plain match goes through its index.
            "JOIN identities i ON i.email = lower(trim(json_extract(u.data, '$.email'))) " +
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
    },
    refreshChunks: async ({ until } = {}) => refreshTrackerChunks(database, context.now(), until),
    chunksToEmbed: async (model, options) => trackerChunksToEmbed(database, model, options, context.now()),
    chunksLeft: async (model) => trackerChunksLeft(database, model),
    embedded: async (model, accounts) =>
      trackerEmbedded(
        database,
        model,
        accountIdsOf(accounts).map(({ id }) => id),
      ),
    nearest: async (model, query, { limit, accounts }) => nearest(model, query, limit, accounts),
  }
}
