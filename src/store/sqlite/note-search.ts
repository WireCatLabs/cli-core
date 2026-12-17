import { CliError } from "@wirecat/cli-base"
import { tagOf } from "../../domain/tags.js"
import { type DayWindow, holdsDayInside, yearMarks } from "../../search/content-dates.js"
import { fuseRanked } from "../../search/fusion.js"
import {
  type Automaton,
  compileAutomaton,
  foldRegex,
  type MatchBudget,
  wildcardPattern,
} from "../../search/lucene/automaton.js"
import type { ResolvedNode, ResolvedPredicate } from "../../search/lucene/resolved.js"
import { isStemmed } from "../../search/lucene/resolved.js"
import { exhausted, outOfTime, QUERY_LIMITS, searchError } from "../../search/lucene/types.js"
import { type Stemmer, wordStart } from "../../search/stem.js"
import { type CacheDatabase, isQueryOnly, type SqlValue } from "../driver.js"
import { normalize } from "../normalize.js"
import { contextDocumentTime } from "./context-document-source.js"
import { type DocumentPictureStore, documentPicturesOver } from "./document-pictures.js"
import { ENRICHMENT_POSITION, enrichmentText } from "./enrichments.js"
import { linkKind } from "./link-kinds.js"
import { prefixOf } from "./lucene.js"
import {
  drainCorpus,
  drainNoteIndex,
  fillTrigrams,
  CORPORA as INDEXED,
  type NoteIndexState,
  noteIndexState,
  noteIndexText,
} from "./note-index.js"
import { documentOf, type Note, noteOf } from "./notes.js"
import type { StoreContext } from "./open.js"
import { respelledQuery } from "./respelled-query.js"
import { stemmerCache } from "./stems.js"
import { canonicalTagNamed } from "./tags.js"
import { read } from "./transaction.js"
import { indexPays, readsWhole, searchPartitions, searchVectors } from "./vector-search.js"
import { dot } from "./vectors.js"
import { SOURCE_WORDS } from "./words.js"

export interface NoteQuery {
  root: ResolvedNode
  limit: number
  offset?: number
  folderIds?: string[]
  /** With `folderIds`, the notes written in memo too, in the same ranked list. */
  withInternal?: boolean
  source?: Note["source"]
  /** Only these notes (`document:<id>`, `note:<id>`): checks a list found another way against the query. */
  refs?: string[]
  /** Newest first instead of best first. */
  newest?: boolean
  /** The store's stemmer, set when a leaf is stemmed. */
  stemmer?: Stemmer
  signal?: AbortSignal
  /** Shorter than `QUERY_LIMITS.milliseconds` when the run's deadline is nearer (`laneTimeLimit`). */
  timeLimitMs?: number
  /** `false`: a word no note holds stays as typed, with no nearest spellings, for `search all --quick`. */
  respell?: boolean
}

export interface NoteHit {
  ref: string
  note: Note
  /** bm25 of the words or stems; lower is better. `null` when ranked by time. */
  relevance: number | null
  /** Whether the note holds the exact forms, when the search was stemmed. */
  exact?: boolean
  /** The time `date:` read: a Drive document's edit time when the store has one, else when the store's copy changed. */
  at: string
}

/** The fields a note has. A message-only field (`from:`, `chat:`, …) is refused rather than matching nothing. */
export const NOTE_FIELDS = [
  "text",
  "exact",
  "body",
  "tag",
  "date",
  "in",
  "has",
  "title",
  "site",
  "lang",
  "author",
  "keyword",
  "source",
] as const

interface Fragment {
  sql: string
  params: SqlValue[]
  /** False when the SQL only narrows the candidates and a JS test decides. */
  exact: boolean
  fts?: string
  /** What the leaf finds in the word index when that is more than `fts`: the words it begins. */
  begins?: string
  stems?: string
}

const quoted = (value: string) => `"${value.replaceAll('"', '""')}"`
const bound = (sql: string, ...params: SqlValue[]): Fragment => ({ sql, params, exact: true })
const combine = (parts: Fragment[], operator: "AND" | "OR"): Fragment => ({
  sql: parts.length ? `(${parts.map(({ sql }) => sql).join(` ${operator} `)})` : operator === "AND" ? "1" : "0",
  params: parts.flatMap(({ params }) => params),
  exact: parts.every(({ exact }) => exact),
})
/**
 * Files in notes folders, the notes the owner wrote and calendar events: one query language, each in its own table
 * and index.
 */
export interface Corpus {
  type: "document" | "note" | "event" | "memory"
  /** What a hit is called in an error and in `in:` (`in:notes`, `in:events`). */
  noun: "note" | "event" | "memory"
  /** `noun`'s plural, when it is not `noun` + s. */
  nouns?: string
  fields: readonly string[]
  /** The rows as `n`, with the columns the query reads under one set of names; `at` is the time `date:` reads. */
  view: string
  words: string
  stems: string
  /** The rows a search may return at all, besides `deleted_at`. */
  live?: string
  /** The rows of these accounts, as a JSON list of ids. */
  inAccounts?: (ids: string) => Fragment
  /** The tagged rows; a document is also labelled through its folder or a subfolder of it. */
  tagged?: (tag: string) => Fragment
  /**
   * The table whose rows' own lines date them too (`content-dates.ts`): a bounded `date:` keeps a row whose last change
   * is outside it when a line inside it is dated within. An event is dated by its start alone.
   */
  datedLines?: "documents" | "notes"
}

const CORPORA: Corpus[] = [
  {
    type: "document",
    noun: "note",
    fields: NOTE_FIELDS,
    get view() {
      return `(SELECT n.id, n.account_id AS folder_id, n.external_id AS path, n.title, coalesce(n.body, '') AS text, n.metadata, ${contextDocumentTime()} AS at, n.deleted_at, n.kind FROM documents n)`
    },
    words: "document_words",
    stems: "document_stems",
    datedLines: "documents",
    // A folder (a Drive folder, a Notion workspace or database) is a catalog entry, not a document to open.
    live: "n.kind <> 'folder' AND coalesce(json_extract(n.metadata, '$.catalog.active'), 1)=1",
    inAccounts: (ids) => bound("n.folder_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))", ids),
    tagged: (tag) =>
      bound(
        "(n.id IN (SELECT g.taggable_id FROM taggings g JOIN resolved_tags t ON t.id=g.tag_id WHERE t.name = ? AND g.taggable_type = 'document') " +
          "OR n.folder_id IN (SELECT g.taggable_id FROM taggings g JOIN resolved_tags t ON t.id=g.tag_id WHERE t.name = ? AND g.taggable_type = 'account') " +
          "OR EXISTS (SELECT 1 FROM links l JOIN resolved_tags t ON t.id=l.to_id WHERE l.from_type = 'account' AND l.from_id = n.folder_id " +
          `AND l.kind = ${linkKind("labelled")} AND l.to_type = 'tag' AND t.name = ? AND substr(n.path, 1, length(l.anchor) + 1) = l.anchor || '/'))`,
        tag,
        tag,
        tag,
      ),
  },
  {
    type: "note",
    noun: "note",
    fields: NOTE_FIELDS,
    view: "(SELECT id, NULL AS folder_id, NULL AS path, title, body AS text, NULL AS metadata, updated_at AS at, deleted_at FROM notes)",
    words: "note_words",
    stems: "note_stems",
    datedLines: "notes",
    tagged: (tag) =>
      bound(
        "n.id IN (SELECT g.taggable_id FROM taggings g JOIN resolved_tags t ON t.id=g.tag_id WHERE t.name = ? AND g.taggable_type = 'note')",
        tag,
      ),
  },
]

export interface CorpusRow {
  type: Corpus["type"]
  id: number
  /** The time `date:` reads: a note's last change, an event's start. */
  at: number | null
  relevance: number | null
  exact?: boolean
  begins?: boolean
}

/** What one corpus is searched by; `accountIds` narrows a corpus that has accounts. */
export type CorpusQuery = Pick<
  NoteQuery,
  "root" | "limit" | "offset" | "newest" | "stemmer" | "signal" | "timeLimitMs"
> & {
  accountIds?: string[]
  ids?: number[]
  /** When the time limit started: one search of several corpora shares it. */
  startedAt?: number
}

const matchedRows = (context: StoreContext, query: NoteQuery): CorpusRow[] => {
  const chosen = CORPORA.filter(
    ({ type }) =>
      (query.source === undefined || (query.source === "file") === (type === "document")) &&
      (!query.folderIds?.length || query.withInternal === true || type === "document"),
  )
  const idsOf = (type: Corpus["type"]) =>
    query.refs?.flatMap((ref) => (ref.startsWith(`${type}:`) ? [Number(ref.slice(type.length + 1))] : []))
  const startedAt = context.now()
  const lists = chosen.map((corpus) => {
    const ids = idsOf(corpus.type)
    if (ids?.length === 0) return []
    return searchCorpus(
      context,
      { ...query, startedAt, ...(query.folderIds ? { accountIds: query.folderIds } : {}), ...(ids ? { ids } : {}) },
      corpus,
    )
  })
  if (query.newest) return lists.flat().sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.id - b.id)
  return fuseRanked(lists, (row) => ({
    exact: row.exact,
    begins: row.begins,
    ranked: row.relevance !== null,
    at: row.at ?? 0,
  }))
}

/**
 * The documents and notes of `keys`, by `document:<id>` or `note:<id>`: one query per table, however many there are.
 * A row that is gone is left out.
 */
const notesByKey = (database: CacheDatabase, keys: { type: string; id: number }[]): Map<string, Note> => {
  const found = new Map<string, Note>()
  for (const type of ["document", "note"]) {
    const ids = [...new Set(keys.flatMap((key) => (key.type === type ? [key.id] : [])))]
    if (!ids.length) continue
    const rows = database
      .prepare(`SELECT * FROM ${type}s WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as Record<string, unknown>[]
    for (const row of rows)
      found.set(`${type}:${row.id}`, type === "document" ? documentOf(row) : noteOf(row, database))
  }
  return found
}

/** Notes matching a parsed query, by the same language as messages: files and written notes, merged. */
export const searchNotes = (context: StoreContext, query: NoteQuery): { items: NoteHit[]; hasMore: boolean } => {
  const offset = query.offset ?? 0
  const rows = matchedRows(context, query)
  const page = rows.slice(offset, offset + query.limit)
  const notes = notesByKey(
    context.database,
    page.map((row) => ({ type: row.type === "document" ? "document" : "note", id: Number(row.id) })),
  )
  return {
    items: page.map((row) => {
      const note = notes.get(`${row.type === "document" ? "document" : "note"}:${row.id}`) as Note
      return {
        ref: note.ref,
        note,
        relevance: row.relevance,
        ...(row.exact === undefined ? {} : { exact: row.exact }),
        at: new Date(row.at ?? 0).toISOString(),
      }
    }),
    hasMore: rows.length > offset + query.limit,
  }
}

/** The refs of the newest `limit` notes matching a query, without reading the notes themselves. */
export const matchingNoteRefs = (
  context: StoreContext,
  query: Omit<NoteQuery, "offset" | "newest">,
): { refs: string[]; hasMore: boolean } => {
  const rows = matchedRows(context, { ...query, newest: true })
  return { refs: rows.slice(0, query.limit).map(({ type, id }) => `${type}:${id}`), hasMore: rows.length > query.limit }
}

/**
 * The rows dated inside the window by a line of their own, by id. SQL picks the rows holding a year of the window as
 * text, then their dates are read: 0.2–0.35 s for a quarter or a year on the owner's 1,534 documents (20.7 M
 * characters, read-only, 2026-12-17). One search asks it several times over, so the answer is kept until the table
 * changes.
 */
const datedRowIds = (
  database: CacheDatabase,
  corpus: Corpus,
  table: "documents" | "notes",
  window: DayWindow,
  check: () => void,
): number[] => {
  // Never a column after the body: reading `updated_at` would walk every body's overflow pages.
  const stamp = database
    .prepare(
      `SELECT count(*) AS c, max(id) AS i, (SELECT data_version FROM pragma_data_version) AS v, total_changes() AS t FROM ${table}`,
    )
    .get()
  const key = `${corpus.type} ${window.from} ${window.to} ${stamp?.c} ${stamp?.i} ${stamp?.v} ${stamp?.t}`
  const kept = datedCache.get(database)
  const known = kept?.get(key)
  if (known) return known
  const marks = yearMarks(window)
  const rows = database
    .prepare(
      `SELECT n.id, n.text FROM ${corpus.view} n WHERE n.deleted_at IS NULL AND (${marks.map(() => "instr(n.text, ?) > 0").join(" OR ")})`,
    )
    .all(...marks)
  const ids = rows.flatMap((row) => {
    check()
    return holdsDayInside(String(row.text ?? ""), window) ? [Number(row.id)] : []
  })
  // A few windows a process: the last search's, and the period page's own.
  const cache = kept ?? new Map<string, number[]>()
  if (cache.size >= 8) cache.clear()
  cache.set(key, ids)
  datedCache.set(database, cache)
  return ids
}

const datedCache = new WeakMap<CacheDatabase, Map<string, number[]>>()

export const searchCorpus = (context: StoreContext, query: CorpusQuery, corpus: Corpus): CorpusRow[] => {
  const { database } = context
  const wordMatch = (match: string): Fragment => ({
    sql: `n.id IN (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?)`,
    params: [`normalized_text : (${match})`],
    exact: true,
    fts: match,
  })
  const started = query.startedAt ?? context.now()
  const limitMs = query.timeLimitMs ?? QUERY_LIMITS.milliseconds
  const budget: MatchBudget = { work: 0 }
  let expansions = 0
  const check = () => {
    if (query.signal?.aborted)
      throw new CliError("validation_error", "search was aborted", { reason: "query.aborted", complete: false })
    if (context.now() - started > limitMs) outOfTime(limitMs)
  }
  const tests = new Map<ResolvedPredicate, (text: string) => boolean>()
  const fragments = new Map<ResolvedPredicate, Fragment>()
  const automaton = (pattern: string, node: ResolvedPredicate): Automaton => compileAutomaton(pattern, node.span)
  // SQLite's lower() folds ASCII only, and Bun cannot register a function that folds the rest, so titles fold here.
  let titles: { id: number; title: string }[] | undefined
  const foldedTitles = () =>
    (titles ??= database
      .prepare(`SELECT id, title FROM ${corpus.view} n WHERE n.title IS NOT NULL AND n.deleted_at IS NULL`)
      .all()
      .map((row) => ({ id: Number(row.id), title: normalize(String(row.title)) })))

  const leaf = (node: ResolvedPredicate, negated: boolean): Fragment => {
    const { field, operator, value } = node
    if (!corpus.fields.includes(field))
      searchError(
        "query.unsupported-field",
        node.span,
        `${field}: is not ${corpus.noun === "event" ? "an" : "a"} ${corpus.noun} field — ${corpus.nouns ?? `${corpus.noun}s`} take ${corpus.fields.join(", ")}`,
      )
    if ((field === "text" || field === "exact") && value === "") return bound("0")
    if (isStemmed(node)) {
      if (!query.stemmer) throw new Error("a stemmed leaf reached the notes search without the store's stemmer")
      const text = normalize(value)
      if (!/[\p{L}\p{N}]/u.test(text)) return bound("0")
      const stems = query.stemmer.phrases(value)
      const start = operator === "term" ? wordStart(text, node === query.root) : undefined
      const words = start ? `${quoted(text)} *` : quoted(text)
      return {
        sql: `n.id IN (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?)${stems ? ` OR n.id IN (SELECT rowid FROM ${corpus.stems} WHERE ${corpus.stems} MATCH ?)` : ""}`,
        params: [`normalized_text : (${words})`, ...(stems ? [`stems : (${stems})`] : [])],
        exact: true,
        fts: quoted(text),
        ...(start ? { begins: words } : {}),
        ...(stems ? { stems } : {}),
      }
    }
    if (field === "text" || field === "exact") {
      if (operator === "term" || operator === "phrase") {
        const text = normalize(value)
        const stems = query.stemmer?.phrases(value)
        return /[\p{L}\p{N}]/u.test(text) ? { ...wordMatch(quoted(text)), ...(stems ? { stems } : {}) } : bound("0")
      }
      const pattern = operator === "wildcard" ? wildcardPattern(normalize(value)) : foldRegex(value, node.span)
      const matcher = automaton(pattern, node)
      const prefix = prefixOf(pattern)
      const terms = database
        .prepare(
          `SELECT term FROM ${corpus.words}_vocab WHERE col='normalized_text'${prefix ? " AND term>=? AND term<=?" : ""} ORDER BY term LIMIT ?`,
        )
        .all(...(prefix ? [prefix, `${prefix}\u{10ffff}`] : []), QUERY_LIMITS.expansions + 1)
      expansions += terms.length
      if (expansions > QUERY_LIMITS.expansions) exhausted("term expansions")
      const matches = terms.flatMap(({ term }) => {
        check()
        return matcher.test(String(term), budget) ? [quoted(String(term))] : []
      })
      return matches.length ? wordMatch(matches.join(" OR ")) : bound("0")
    }
    if (field === "body") {
      if (operator === "term" || operator === "phrase") return bound("n.text = ?", value)
      const matcher = automaton(operator === "wildcard" ? wildcardPattern(value) : value, node)
      tests.set(node, (text) => matcher.test(text, budget))
      return { sql: "1", params: [], exact: false }
    }
    if (field === "tag" && operator === "wildcard") {
      const matcher = automaton(wildcardPattern(value.toLowerCase()), node)
      const names = database
        .prepare("SELECT DISTINCT name FROM resolved_tags")
        .all()
        .map(({ name }) => String(name))
        .filter((name) => matcher.test(name, budget))
      return combine(
        names.flatMap((name) => corpus.tagged?.(name) ?? []),
        "OR",
      )
    }
    if (field === "tag") {
      const tag = tagOf(value)
      if (tag === undefined) searchError("query.invalid-tag", node.span)
      // A label on a folder or subfolder labels every note under it, at any depth.
      return corpus.tagged?.(canonicalTagNamed(database, tag)?.name ?? tag) ?? bound("0")
    }
    if (field === "source")
      return bound(value.toLowerCase() === (corpus.type === "note" ? "internal" : "file") ? "1" : "0")
    if (field === "has") {
      // A document drive could not read is kept by its name alone; `-has:text` lists those.
      if (value.toLowerCase() !== "text")
        searchError("query.unknown-value", node.span, `has:${value} is a message field — notes take has:text`)
      return bound("length(trim(coalesce(n.text,''))) > 0")
    }
    if (field === "title" || field === "site" || field === "lang" || field === "author" || field === "keyword") {
      const wanted = normalize(value)
      if (wanted === "") return bound("0")
      const folded = (key: string) => `coalesce(json_extract(n.metadata, '$.folded.${key}'), '')`
      if (field === "keyword")
        return bound("EXISTS (SELECT 1 FROM json_each(n.metadata, '$.folded.keywords') WHERE value = ?)", wanted)
      if (field === "lang")
        return bound(`(${folded("language")} = ? OR ${folded("language")} LIKE ? || '-%')`, wanted, wanted)
      if (field === "title") {
        check()
        const ids = foldedTitles().flatMap(({ id, title }) => (title.includes(wanted) ? [id] : []))
        return bound(
          `(instr(${folded("title")}, ?) > 0 OR n.id IN (SELECT value FROM json_each(?)))`,
          wanted,
          JSON.stringify(ids),
        )
      }
      return bound(`instr(${folded(field)}, ?) > 0`, wanted)
    }
    if (field === "date") {
      const range = node.resolution?.date
      if (!range) searchError("query.invalid-ast", node.span)
      const own = combine(
        [
          ...(range.lower === undefined ? [] : [bound(`n.at ${range.lower_inclusive ? ">=" : ">"} ?`, range.lower)]),
          ...(range.upper === undefined ? [] : [bound(`n.at ${range.upper_inclusive ? "<=" : "<"} ?`, range.upper)]),
        ],
        "AND",
      )
      // A row edited after the window whose own lines are dated inside it: a Sheet of a quarter's payments, edited
      // later. Never under a NOT, which reads the row's own date alone: `-date:[Q3]` must not drop that Sheet.
      const window = node.resolution?.days
      if (!window || !corpus.datedLines || negated || range.upper === undefined) return own
      const ids = datedRowIds(database, corpus, corpus.datedLines, window, check)
      if (!ids.length) return own
      const later = bound(
        `n.at ${range.upper_inclusive ? ">" : ">="} ? AND n.id IN (SELECT value FROM json_each(?))`,
        range.upper,
        JSON.stringify(ids),
      )
      return combine([own, later], "OR")
    }
    return bound([corpus.noun, corpus.nouns ?? `${corpus.noun}s`].includes(value.toLowerCase()) ? "1" : "0")
  }

  const compile = (node: ResolvedNode, negated = false): Fragment => {
    if (node.kind === "predicate") {
      const fragment = leaf(node, negated)
      const wrapped = { ...fragment, sql: `(${fragment.sql})` }
      fragments.set(node, wrapped)
      return wrapped
    }
    const parts = node.clauses.map(({ occur, node }) => ({
      occur,
      part: compile(node, negated !== (occur === "must_not")),
    }))
    const must = parts.filter(({ occur }) => occur === "must").map(({ part }) => part)
    const should = parts.filter(({ occur }) => occur === "should").map(({ part }) => part)
    const not = parts
      .filter(({ occur }) => occur === "must_not")
      .map(({ part }) =>
        part.exact ? { ...part, sql: `NOT coalesce(${part.sql},0)` } : { sql: "1", params: [], exact: false },
      )
    return combine([must.length ? combine(must, "AND") : combine(should, "OR"), ...not], "AND")
  }
  const required = (node: ResolvedNode, index: "fts" | "stems" | "begins"): string | undefined => {
    if (node.kind === "predicate") {
      const fragment = fragments.get(node)
      return index === "begins" ? (fragment?.begins ?? fragment?.fts) : fragment?.[index]
    }
    const must = node.clauses.filter(({ occur }) => occur === "must")
    const parts = (must.length ? must : node.clauses.filter(({ occur }) => occur === "should")).map(({ node }) =>
      required(node, index),
    )
    if (must.length) {
      const known = parts.filter((part): part is string => part !== undefined)
      return known.length ? known.map((part) => `(${part})`).join(" AND ") : undefined
    }
    return parts.length && parts.every((part) => part !== undefined)
      ? parts.map((part) => `(${part})`).join(" OR ")
      : undefined
  }

  return read(database, () => {
    check()
    const expression = compile(query.root)
    const stemmed = [...fragments.keys()].some(isStemmed)
    const scope = combine(
      [
        bound("n.deleted_at IS NULL"),
        ...(corpus.live ? [bound(corpus.live)] : []),
        ...(query.accountIds?.length && corpus.inAccounts ? [corpus.inAccounts(JSON.stringify(query.accountIds))] : []),
        ...(query.ids ? [bound("n.id IN (SELECT value FROM json_each(?))", JSON.stringify(query.ids))] : []),
      ],
      "AND",
    )
    const where = combine([scope, expression], "AND")
    const ranking = query.newest ? undefined : required(query.root, stemmed ? "stems" : "fts")
    const exactTier = stemmed ? required(query.root, "fts") : undefined
    // Whole words, then the words they begin, then the other forms by their stems.
    const startTier = exactTier && required(query.root, "begins")
    const beginsTier = startTier !== exactTier ? startTier : undefined
    const ctes: string[] = []
    const cteParams: SqlValue[] = []
    if (ranking) {
      const table = stemmed ? corpus.stems : corpus.words
      ctes.push(
        `f(id, rank) AS MATERIALIZED (SELECT rowid, bm25(${table}, 1.0, 0.0) FROM ${table} WHERE ${table} MATCH ?)`,
      )
      cteParams.push(`${stemmed ? "stems" : "normalized_text"} : (${ranking})`)
    }
    if (exactTier) {
      ctes.push(`x(id) AS MATERIALIZED (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?)`)
      cteParams.push(`normalized_text : (${exactTier})`)
    }
    if (beginsTier) {
      ctes.push(`b(id) AS MATERIALIZED (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?)`)
      cteParams.push(`normalized_text : (${beginsTier})`)
    }
    const order = query.newest
      ? "n.at DESC, n.id"
      : `${exactTier ? "exact DESC, " : ""}${beginsTier ? "n.id IN (SELECT id FROM b) DESC, " : ""}${ranking ? "f.rank IS NULL, f.rank, " : ""}n.at DESC, n.id`
    const offset = query.offset ?? 0
    // With a JS test the SQL only names candidates: every leaf's SQL answer comes along, so the test sees it.
    const leaves = [...fragments.entries()].filter(([node]) => !tests.has(node))
    const projection = tests.size
      ? leaves.map(([, fragment], index) => `, coalesce(${fragment.sql}, 0) AS q${index}`).join("")
      : ""
    const window = tests.size ? QUERY_LIMITS.candidates + 1 : query.limit + offset + 1
    const rows = database
      .prepare(
        `${ctes.length ? `WITH ${ctes.join(", ")} ` : ""}SELECT ${tests.size ? "n.*" : "n.id, n.at"}, ${ranking ? "f.rank" : "NULL"} AS relevance${exactTier ? ", n.id IN (SELECT id FROM x) AS exact" : ""}${beginsTier ? ", n.id IN (SELECT id FROM b) AS begins" : ""}${projection}
           FROM ${corpus.view} n${ranking ? " LEFT JOIN f ON f.id = n.id" : ""} WHERE ${where.sql} ORDER BY ${order} LIMIT ?`,
      )
      .all(
        ...cteParams,
        ...leaves.flatMap(([, fragment]) => (tests.size ? fragment.params : [])),
        ...where.params,
        window,
      )
    if (tests.size && rows.length > QUERY_LIMITS.candidates) exhausted("candidates")
    const evaluate = (node: ResolvedNode, row: Record<string, unknown>, text: string): boolean => {
      if (node.kind === "predicate") {
        const test = tests.get(node)
        return test ? test(text) : Number(row[`q${leaves.findIndex(([leaf]) => leaf === node)}`]) === 1
      }
      const must = node.clauses.filter(({ occur }) => occur === "must")
      const should = node.clauses.filter(({ occur }) => occur === "should")
      const not = node.clauses.filter(({ occur }) => occur === "must_not")
      return (
        (must.length
          ? must.every(({ node }) => evaluate(node, row, text))
          : should.length > 0 && should.some(({ node }) => evaluate(node, row, text))) &&
        not.every(({ node }) => !evaluate(node, row, text))
      )
    }
    const matched = tests.size
      ? rows.filter((row) => {
          check()
          const text = noteIndexText(row.title === null ? null : String(row.title), String(row.text))
          budget.work += text.length
          if (budget.work > QUERY_LIMITS.work) exhausted("detector work")
          return evaluate(query.root, row, text)
        })
      : rows
    return matched.map((row) => ({
      type: corpus.type,
      id: Number(row.id),
      at: row.at == null ? null : Number(row.at),
      relevance: row.relevance === null || row.relevance === undefined ? null : Number(row.relevance),
      ...(exactTier ? { exact: Number(row.exact) === 1 } : {}),
      ...(beginsTier ? { begins: Number(row.begins) === 1 } : {}),
    }))
  })
}

export interface NoteChunkToEmbed {
  hash: string
  text: string
}

export interface NearestNote {
  ref: string
  note: Note
  /** Cosine of the note's best chunk; higher is nearer. */
  score: number
  /** The stretch of the indexed text (title, then text) that chunk holds. */
  range: { start: number; end: number }
}

export interface NoteSearch extends DocumentPictureStore {
  /** Indexes what was written since, then searches; a note written a moment ago is found. */
  search(query: NoteQuery): Promise<{ items: NoteHit[]; hasMore: boolean }>
  /** The refs of the newest `limit` notes matching the query; `hasMore` when more match. */
  matchingRefs(query: Omit<NoteQuery, "offset" | "newest">): Promise<{ refs: string[]; hasMore: boolean }>
  indexState(): Promise<NoteIndexState | undefined>
  /**
   * Indexes the documents and notes written since the last search, so a reader that cannot write finds them by their
   * words. The queue is the store's own, shared by every tool that writes to it, not only the caller's rows. Works a
   * batch of 50 at a time and yields between batches, so `until` (a deadline, a signal) is asked often; 0 under a
   * read-only store.
   */
  indexWritten(options?: { until?: () => boolean }): Promise<number>
  /** Live notes' chunks with no vector of `model`, by hash from `after`, each with its text cut again. */
  chunksToEmbed(model: string, options: { after?: string; limit: number }): Promise<NoteChunkToEmbed[]>
  /** How many live chunks have no vector of `model` yet: what `chunksToEmbed` would still give, at most. */
  chunksLeft(model: string): Promise<number>
  /** Whether any live chunk in this scope has a vector of `model`: none means meaning search has nothing to rank. */
  embedded(
    model: string,
    options: { folderIds?: string[]; withInternal?: boolean; source?: Note["source"] },
  ): Promise<boolean>
  /** Notes nearest in meaning to `query`, each scored by its best chunk. Vectors are unit length. */
  nearest(
    model: string,
    query: Float32Array,
    options: { limit: number; folderIds?: string[]; withInternal?: boolean; source?: Note["source"] },
  ): Promise<NearestNote[]>
  /**
   * Each of `refs` scored by its best chunk, best first: a filter's own notes ranked, not the nearest overall. A note
   * with no vector of `model` is left out; the notes themselves are not read. With `limit`, the vector index gives
   * the best `limit` when their chunks are more than `readsWhole` reads itself and `indexPays`; otherwise every one
   * is scored, so more than `limit` means all of them.
   */
  scoreNotes(
    model: string,
    query: Float32Array,
    refs: string[],
    limit?: number,
  ): Promise<{ ref: string; score: number }[]>
}

const SCAN_PAGE = 5_000
const SETTLE_BATCH = 50

/** A note's best chunk so far, and its lowest chunk, by which the scan breaks ties. */
interface Best {
  score: number
  first: number
  chunk: number
  start: number
  end: number
}

/** The live documents and notes of a chunk scan, narrowed by folder and source. */
const LIVE =
  "((k.chunkable_type = 'document' AND EXISTS (SELECT 1 FROM documents d WHERE d.id = k.chunkable_id AND d.deleted_at IS NULL AND d.kind <> 'folder' AND coalesce(json_extract(d.metadata, '$.catalog.active'), 1)=1 " +
  "AND (? IS NULL OR d.account_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))))) " +
  "OR (k.chunkable_type = 'note' AND ? IS NULL AND EXISTS (SELECT 1 FROM notes n WHERE n.id = k.chunkable_id AND n.deleted_at IS NULL)))"

export const noteSearchOver = (context: StoreContext): NoteSearch => {
  const { database } = context
  const stemmerFor = stemmerCache()
  const drain = () => drainNoteIndex(database, stemmerFor)
  const read = (type: string, id: number): Note | undefined => {
    const row = database.prepare(`SELECT * FROM ${type === "document" ? "documents" : "notes"} WHERE id = ?`).get(id)
    return row ? (type === "document" ? documentOf(row) : noteOf(row, database)) : undefined
  }
  const live = (folderIds: string[] | undefined, source: Note["source"] | undefined, withInternal = false) => {
    const folders = folderIds?.length ? JSON.stringify(folderIds) : null
    const types = source === undefined ? ["document", "note"] : source === "file" ? ["document"] : ["note"]
    return {
      sql: ` AND k.chunkable_type IN (${types.map(() => "?").join(", ")}) AND ${LIVE}`,
      params: [...types, folders, folders, withInternal ? null : folders] as SqlValue[],
    }
  }
  /**
   * Live chunks with no vector of `model` whose text can still be built: a chunk of the model's own words only while
   * its enrichment is kept. `chunksToEmbed` gives these and `chunksLeft` counts them.
   */
  const unembedded = (model: string) => {
    const scope = live(undefined, undefined)
    return {
      sql: `${scope.sql}
            AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ? AND v.content_hash = k.content_hash)
            AND (k.position <> ${ENRICHMENT_POSITION} OR EXISTS (SELECT 1 FROM enrichments e
                  WHERE e.subject_type = k.chunkable_type AND e.subject_id = k.chunkable_id))`,
      params: [...scope.params, model],
    }
  }
  const pendingChunks = (model: string, after: string | undefined, limit: number) => {
    drain()
    const where = unembedded(model)
    return database
      .prepare(
        `SELECT k.content_hash AS hash, min(k.chunkable_type || ':' || k.chunkable_id) AS owner, k.start_offset AS start, k.end_offset AS end,
                k.position
           FROM chunks k
          WHERE k.content_hash > ?${where.sql}
          GROUP BY k.content_hash ORDER BY k.content_hash LIMIT ?`,
      )
      .all(after ?? "", ...where.params, limit)
  }
  // One long note fills a whole batch; build its text once, not once per chunk.
  const textsOf = () => {
    const texts = new Map<string, string | undefined>()
    return (owner: string) => {
      if (!texts.has(owner)) {
        const [type, id] = owner.split(":")
        const note = read(String(type), Number(id))
        texts.set(owner, note ? noteIndexText(note.title, note.text) : undefined)
      }
      return texts.get(owner)
    }
  }
  /** The row as `chunksToEmbed` gives it, or `undefined` when its enrichment or its note is gone. */
  const chunkOf = (row: Record<string, unknown>, textOf: (owner: string) => string | undefined) => {
    if (Number(row.position) === ENRICHMENT_POSITION) {
      const [type, id] = String(row.owner).split(":")
      const text = enrichmentText(database, String(type), Number(id))
      return text === undefined ? undefined : { hash: String(row.hash), text }
    }
    const text = textOf(String(row.owner))
    return text === undefined
      ? undefined
      : { hash: String(row.hash), text: text.slice(Number(row.start), Number(row.end)) }
  }
  const notesRoot = (query: Pick<NoteQuery, "root" | "respell">) =>
    query.respell === false ? query.root : respelledQuery(context, query.root, SOURCE_WORDS.notes)
  return {
    ...documentPicturesOver(context),
    search: async (query) => searchNotes(context, { ...query, root: await notesRoot(query) }),
    matchingRefs: async (query) => matchingNoteRefs(context, { ...query, root: await notesRoot(query) }),
    indexState: async () => noteIndexState(database),
    indexWritten: async ({ until = () => false } = {}) => {
      if (isQueryOnly(database)) return 0
      // One batch per step: a step's own `until` lets it run once, so every corpus moves on each round.
      const once = () => {
        let ran = false
        return () => {
          const stop = ran
          ran = true
          return stop
        }
      }
      const steps = [
        () => drainCorpus(database, INDEXED.document, stemmerFor, { batch: SETTLE_BATCH, until: once() }),
        () => drainCorpus(database, INDEXED.note, stemmerFor, { batch: SETTLE_BATCH, until: once() }),
        () => fillTrigrams(database, { batch: SETTLE_BATCH, until: once() }),
      ]
      let total = 0
      for (;;) {
        let done = 0
        for (const step of steps) {
          if (until()) return total
          done += step()
        }
        total += done
        if (done === 0) return total
        // A synchronous drain would hide an abort or a timer until it ends.
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    chunksLeft: async (model) => {
      drain()
      const where = unembedded(model)
      const row = database
        .prepare(`SELECT count(DISTINCT k.content_hash) AS left FROM chunks k WHERE 1${where.sql}`)
        .get(...where.params)
      return Number(row?.left ?? 0)
    },
    chunksToEmbed: async (model, { after, limit }) => {
      const textOf = textsOf()
      return pendingChunks(model, after, limit).flatMap((row) => chunkOf(row, textOf) ?? [])
    },
    embedded: async (model, { folderIds, withInternal, source }) => {
      const scope = live(folderIds, source, withInternal)
      return (
        database
          .prepare(
            `SELECT 1 FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
              WHERE 1 = 1${scope.sql} LIMIT 1`,
          )
          .get(model, ...scope.params) !== undefined
      )
    },
    nearest: async (model, query, { limit, folderIds, withInternal, source }) => {
      const scope = live(folderIds, source, withInternal)
      const columns = `k.id, k.chunkable_type AS type, k.chunkable_id AS owner, k.start_offset AS start,
        k.end_offset AS end, k.content_hash AS hash, v.vector
           FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash`
      const keep = (best: Map<string, Best>, row: Record<string, unknown>) => {
        const score = dot(query, row.vector as Uint8Array)
        const key = `${row.type}:${row.owner}`
        const held = best.get(key)
        if (!held || score > held.score)
          best.set(key, {
            score,
            first: held?.first ?? Number(row.id),
            chunk: Number(row.id),
            start: Number(row.start),
            end: Number(row.end),
          })
      }
      // The scan meets each note first at its lowest chunk, and keeps that order among equal scores.
      const ranked = (best: Map<string, Best>) =>
        [...best.entries()].sort(([, a], [, b]) => b.score - a.score || a.first - b.first).slice(0, limit)

      const indexed = async (): Promise<[string, Best][] | undefined> => {
        const types = source === undefined ? ["document", "note"] : source === "file" ? ["document"] : ["note"]
        const accounts = database.prepare(
          "SELECT DISTINCT coalesce(account_id, 0) AS account FROM chunks WHERE chunkable_type = ?",
        )
        const wanted = folderIds?.length ? new Set(folderIds.map(Number)) : undefined
        const candidates = database.prepare(
          `SELECT ${columns} WHERE k.id IN (SELECT value FROM json_each(?))${scope.sql} ORDER BY k.id`,
        )
        const firsts = database.prepare(
          `SELECT k.chunkable_id AS owner, min(k.id) AS first
             FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
            WHERE k.chunkable_type = ? AND k.chunkable_id IN (SELECT value FROM json_each(?))${scope.sql}
            GROUP BY k.chunkable_id`,
        )
        const merged = new Map<string, Best>()
        for (const type of types)
          for (const { account } of accounts.all(type)) {
            if (type === "document" && wanted && !wanted.has(Number(account))) continue
            const found = await searchVectors(
              database,
              model,
              { kind: type, account: Number(account) },
              query,
              limit,
              (near) => {
                const hashes = new Map(near.map(({ id, hash }) => [id, hash]))
                const best = new Map<string, Best>()
                for (const row of candidates.all(model, JSON.stringify([...hashes.keys()]), ...scope.params))
                  if (hashes.get(Number(row.id)) === row.hash) keep(best, row)
                const first = new Map<string, number>()
                for (const kind of new Set([...best.keys()].map((key) => key.split(":")[0]))) {
                  const owners = [...best.keys()].flatMap((key) =>
                    key.startsWith(`${kind}:`) ? [Number(key.split(":")[1])] : [],
                  )
                  for (const row of firsts.all(model, String(kind), JSON.stringify(owners), ...scope.params))
                    first.set(`${kind}:${row.owner}`, Number(row.first))
                }
                for (const [key, held] of best) held.first = first.get(key) ?? 0
                const results = ranked(best)
                return { results, best: results.map(([, { chunk }]) => chunk) }
              },
            )
            if (!found) return undefined
            for (const [key, held] of found) merged.set(key, held)
          }
        return ranked(merged)
      }

      const scanned = (): [string, Best][] => {
        const page = database.prepare(`SELECT ${columns} WHERE k.id > ?${scope.sql} ORDER BY k.id LIMIT ?`)
        const best = new Map<string, Best>()
        let after = 0
        for (;;) {
          const rows = page.all(model, after, ...scope.params, SCAN_PAGE)
          for (const row of rows) keep(best, row)
          const last = rows.at(-1)
          if (!last || rows.length < SCAN_PAGE) break
          after = Number(last.id)
        }
        return ranked(best)
      }

      const nearest = (await indexed()) ?? scanned()
      const notes = notesByKey(
        database,
        nearest.map(([key]) => {
          const [type = "", id] = key.split(":")
          return { type, id: Number(id) }
        }),
      )
      return nearest.flatMap(([key, { score, start, end }]) => {
        const note = notes.get(key)
        return note ? [{ ref: note.ref, note, score, range: { start, end } }] : []
      })
    },
    scoreNotes: async (model, query, refs, limit) => {
      const scope = live(undefined, undefined, true)
      // Liveness once per note, not per chunk: a document's deleted_at sits after its body, so each check walks the
      // body's overflow pages, 1.2M page reads for 23,642 chunks on the owner's store.
      const living = database.prepare(
        `SELECT k.chunkable_id AS id FROM (SELECT ? AS chunkable_type, value AS chunkable_id FROM json_each(?)) k
          WHERE 1${scope.sql}`,
      )
      const owned = database.prepare(
        `SELECT k.id, k.content_hash AS hash, k.chunkable_type AS type, k.chunkable_id AS owner, v.vector
           FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
          WHERE k.chunkable_type = ? AND (? IS NULL OR k.id IN (SELECT value FROM json_each(?)))
            AND k.chunkable_id IN (SELECT value FROM json_each(?))`,
      )
      const partitions = database.prepare(
        `SELECT coalesce(account_id, 0) AS account, count(*) AS n FROM chunks
          WHERE chunkable_type = ? AND chunkable_id IN (SELECT value FROM json_each(?)) GROUP BY 1`,
      )
      const ofType = database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = ?")
      const order = new Map(refs.map((ref, index) => [ref, index]))
      const ranked = (best: Map<string, { score: number; chunk: number }>) =>
        [...best]
          .map(([ref, { score, chunk }]) => ({ ref, score, chunk }))
          .sort((a, b) => b.score - a.score || (order.get(a.ref) ?? 0) - (order.get(b.ref) ?? 0))
      const keep = (best: Map<string, { score: number; chunk: number }>, row: Record<string, unknown>) => {
        const key = `${row.type}:${row.owner}`
        const score = dot(query, row.vector as Uint8Array)
        if (score > (best.get(key)?.score ?? Number.NEGATIVE_INFINITY)) best.set(key, { score, chunk: Number(row.id) })
      }
      const byType = ["document", "note"].flatMap((type) => {
        const ids = refs.flatMap((ref) => (ref.startsWith(`${type}:`) ? [Number(ref.slice(type.length + 1))] : []))
        if (!ids.length) return []
        const live = JSON.stringify(living.all(type, JSON.stringify(ids), ...scope.params).map(({ id }) => Number(id)))
        const held = partitions.all(type, live).map(({ account, n }) => ({ account: Number(account), n: Number(n) }))
        return [{ type, live, held, chunks: held.reduce((sum, { n }) => sum + n, 0) }]
      })
      const chunks = byType.reduce((sum, { chunks }) => sum + chunks, 0)
      const total = byType.reduce((sum, { type }) => sum + Number(ofType.get(type)?.n ?? 0), 0)
      const indexed = async () => {
        if (limit === undefined || readsWhole(chunks) || !indexPays(chunks, total, limit)) return undefined
        const found: { ref: string; score: number; chunk: number }[] = []
        for (const { type, live, held } of byType) {
          const part = await searchPartitions(
            database,
            model,
            [type],
            query,
            limit,
            (near) => {
              const hashes = new Map(near.map(({ id, hash }) => [id, hash]))
              const best = new Map<string, { score: number; chunk: number }>()
              const list = JSON.stringify([...hashes.keys()])
              for (const row of owned.all(model, type, list, list, live))
                if (hashes.get(Number(row.id)) === row.hash) keep(best, row)
              const results = ranked(best).slice(0, limit)
              return { results, best: results.map(({ chunk }) => chunk) }
            },
            held.map(({ account }) => account),
          )
          if (!part) return undefined
          for (const one of part) found.push(one)
        }
        return found
          .sort((a, b) => b.score - a.score || (order.get(a.ref) ?? 0) - (order.get(b.ref) ?? 0))
          .slice(0, limit)
      }
      // The read of every vector scores every ref, so a caller can count them all.
      const scanned = () => {
        const best = new Map<string, { score: number; chunk: number }>()
        for (const { type, live } of byType) for (const row of owned.all(model, type, null, null, live)) keep(best, row)
        return ranked(best)
      }
      return ((await indexed()) ?? scanned()).map(({ ref, score }) => ({ ref, score }))
    },
  }
}
