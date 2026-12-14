import { CliError } from "@wirecat/cli-base"
import type { ListResult } from "@wirecat/cli-base/standards"
import { MEMORY_KINDS, MEMORY_SCOPES, type MEMORY_STATUSES } from "../../domain/knowledge.js"
import { hasStems, type ResolvedNode, type ResolvedPredicate } from "../../search/lucene/resolved.js"
import { DEFAULT_STEMMERS, type Stemmer, type Stemmers } from "../../search/stem.js"
import { assertMayDecide, assertMayWithdraw, type Decider, deciderAuthor } from "../decisions.js"
import { normalize } from "../normalize.js"
import type { SourceReviewMarker } from "../source-review.js"
import { type Actor, botNamed, ownerPerson, type ProposedByFilter, proposedBySql, proposerOf } from "./actors.js"
import { ENRICHMENT_POSITION } from "./enrichments.js"
import {
  assertQuoted,
  type EvidenceInput,
  evidenceInputOf,
  evidenceMetadata,
  evidenceSignature,
  forgetEvidenceToRow,
} from "./evidence-signature.js"
import { type EvidenceSource, evidenceSourcesOf } from "./evidence-sources.js"
import { linkKind } from "./link-kinds.js"
import { idsOf } from "./merged-persons.js"
import { CORPORA, corpusIndexState, drainCorpus, type NoteIndexState, noteIndexText } from "./note-index.js"
import { requiredThing } from "./notes.js"
import type { StoreContext } from "./open.js"
import { respelledQuery } from "./respelled-query.js"
import { pageOfRows } from "./rows-page.js"
import { closeSourceReviews, eraseSourceReviews, sourceReviewOf } from "./source-review-marks.js"
import { stemmerCache, storeStemmers } from "./stems.js"
import { referenceOfThing, storedThing } from "./things.js"
import { write } from "./transaction.js"
import { indexPays, searchPartitions } from "./vector-search.js"
import { dot } from "./vectors.js"
import { SOURCE_WORDS } from "./words.js"

/** Who wrote it: the owner, or an agent (or a rule scorer) by its bot handle and the model it ran on. */
export type Author = "owner" | { bot: string; model?: string; kind?: "agent" | "rule" }

export interface Memory {
  id: string
  ref: string
  kind: (typeof MEMORY_KINDS)[number]
  body: string
  /** What it is about, as a reference; `null` for a general fact. */
  subject: string | null
  /** What the subject is called; `null` for the owner, who has no name in the store, and for a nameless row. */
  subjectName: string | null
  /** The subject is the owner. */
  subjectIsOwner: boolean
  /** The project it belongs to, as `project:<id>`. */
  project: string | null
  projectName: string | null
  /** `name` is a bot's handle and `kind` whether it is an agent or a rule; both `null` for a person. */
  author: { type: Actor["type"]; id: string; name: string | null; kind: "agent" | "rule" | null }
  model: string | null
  confidence: number | null
  status: (typeof MEMORY_STATUSES)[number]
  scope: (typeof MEMORY_SCOPES)[number]
  supersedes: string | null
  /** The references it rests on: `links` of kind `evidence`. */
  evidence: string[]
  /** The open review of its sources (`memory_source_review`), when one waits for the owner. */
  sourceReview: SourceReviewMarker | null
  lastVerifiedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MemoryInput {
  kind: Memory["kind"]
  body: string
  /** Required, with no default: a memory read for the wrong purpose leaks, so its writer says which. */
  scope: Memory["scope"]
  /** At least one reference the memory rests on, each with the words of it the memory rests on if given. */
  evidence: EvidenceInput[]
  author: Author
  subject?: string
  project?: string
  confidence?: number
  status?: "proposed" | "confirmed"
  /** The memory this one replaces; it becomes `superseded` once this one is confirmed. */
  supersedes?: string
}

export interface MemoriesStore {
  add(input: MemoryInput): Promise<Memory>
  get(reference: string): Promise<Memory>
  list(options?: {
    subject?: string
    project?: string
    kind?: Memory["kind"]
    status?: Memory["status"]
    scope?: Memory["scope"]
    proposedBy?: ProposedByFilter
    limit?: number
    /** Rows to skip, for the next page: newest first, ties by id, so pages do not overlap. */
    offset?: number
  }): Promise<ListResult<Memory>>
  /** Moves it to another project, or to none with `null`. */
  update(reference: string, change: { project: string | null }): Promise<Memory>
  /** The owner, or an agent for the owner, stands behind it; its evidence was checked now. */
  confirm(reference: string, by: Decider): Promise<Memory>
  /**
   * Its evidence no longer holds; for an agent's memory this is how it is turned down, so `by` must be allowed. A
   * confirmed memory is the owner's to retire: an agent challenges it instead (`knowledge.challenge`).
   */
  markStale(reference: string, by: Decider): Promise<Memory>
  /**
   * Erases the memory: its row, its text in the search and meaning indexes, and every link from or to it, except the
   * evidence of memories and facts that cited it, which stays with no pointer and shows as a missing source. A memory
   * that replaced it no longer names it. `links` counts the links erased. A backup made before keeps it.
   */
  remove(reference: string, by: Decider): Promise<{ ref: string; removed: true; links: number }>
  /** Each reference it rests on, read back; one deleted since is `missing`. */
  sources(reference: string): Promise<EvidenceSource[]>
  /**
   * Memories matching a query in the notes' language, best first: whole words, then the words they begin, then other
   * forms, each tier by bm25. A word no memory holds is read as its nearest spellings unless `respell` is `false`.
   */
  find(query: MemoryQuery): Promise<ListResult<Memory>>
  /**
   * `find` over plain words: every word (any with `anyWord`), none of `without`. A memory written since the last
   * upkeep is not found until upkeep indexes it.
   */
  search(
    text: string,
    options?: {
      subject?: string
      scope?: Memory["scope"]
      anyWord?: boolean
      without?: string[]
      /** The words and phrases as parsed, in place of `text` split at its spaces, so a phrase keeps its order. */
      words?: string[]
      limit?: number
      offset?: number
      /** `false`: a word no memory holds stays as typed, with no nearest spellings, for `search all --quick`. */
      respell?: boolean
    },
  ): Promise<ListResult<Memory>>
  indexState(): Promise<NoteIndexState>
  /** Live memories' pieces with no vector of `model`, by hash from `after`, each with its text cut again. */
  chunksToEmbed(model: string, options: { after?: string; limit: number }): Promise<{ hash: string; text: string }[]>
  /** How many live memories' pieces have no vector of `model` yet. */
  chunksLeft(model: string): Promise<number>
  /** Whether any live memory has a vector of `model`. */
  embedded(model: string): Promise<boolean>
  /** Memories nearest in meaning to `query`, each by its best piece, best first. Vectors are unit length. */
  nearest(
    model: string,
    query: Float32Array,
    options: { limit: number; subject?: string; scope?: Memory["scope"] },
  ): Promise<{ memory: Memory; score: number }[]>
}

export interface MemoryQuery {
  root: ResolvedNode
  subject?: string
  scope?: Memory["scope"]
  limit?: number
  offset?: number
  /** `false`: a word no memory holds stays as typed, with no nearest spellings, for `search all --quick`. */
  respell?: boolean
  signal?: AbortSignal
  timeLimitMs?: number
}

type Row = Record<string, unknown>
const NAMED =
  "SELECT m.*, b.name AS author_name, b.kind AS author_kind FROM memories m LEFT JOIN bots b ON m.author_type = 'agent' AND b.id = m.author_id"
const iso = (value: unknown) => new Date(Number(value)).toISOString()

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== "string" || !allowed.includes(value as T))
    throw new CliError("validation_error", `${what} is one of ${allowed.join(", ")}`)
  return value as T
}

export const authorActor = (context: StoreContext, author: Author): { actor: Actor; model: string | null } => {
  if (author === "owner") return { actor: ownerPerson(context.database), model: null }
  return {
    actor: botNamed(context.database, author.bot, context.now(), author.kind ?? "agent"),
    model: author.model === undefined ? null : author.model.trim().slice(0, 200) || null,
  }
}

export const authorOf = (row: Row): Memory["author"] => ({
  type: row.author_type as Actor["type"],
  id: String(row.author_id),
  name: row.author_name == null ? null : String(row.author_name),
  kind:
    row.author_type !== "agent" ? null : row.author_kind === "rule" || row.author_name === "rule" ? "rule" : "agent",
})

/**
 * Writes `evidence` links from a row to each reference, refusing one the store does not hold. Each link keeps the
 * source's signature and the quote it was given, so a later check sees whether the source still says it.
 */
export const linkEvidence = (
  context: StoreContext,
  from: { type: string; id: number },
  references: readonly EvidenceInput[],
  author: "owner" | "agent",
) => {
  const at = context.now()
  const insert = context.database.prepare(
    "INSERT INTO links (from_type, from_id, to_type, to_id, kind, source, metadata, confirmed, created_at, author, updated_at) " +
      `VALUES (?, ?, ?, ?, ${linkKind("evidence")}, ?, ?, 1, ?, ?, ?)`,
  )
  for (const { ref, quote } of references.map(evidenceInputOf)) {
    const thing = requiredThing(context.database, ref, "the evidence")
    assertQuoted(context.database, thing, ref, quote)
    const metadata = evidenceMetadata(evidenceSignature(context.database, thing), at, quote)
    insert.run(
      from.type,
      from.id,
      thing.type,
      thing.id,
      author === "owner" ? "owner" : "suggested",
      JSON.stringify(metadata),
      at,
      author,
      at,
    )
  }
}

export const evidenceOf = (context: StoreContext, from: { type: string; id: number }): string[] =>
  context.database
    .prepare(
      `SELECT to_type, to_id FROM links WHERE from_type = ? AND from_id = ? AND kind = ${linkKind("evidence")} AND to_id IS NOT NULL ORDER BY id`,
    )
    .all(from.type, from.id)
    .flatMap((row) => referenceOfThing(context.database, storedThing(row.to_type, row.to_id)) ?? [])

const SUBJECT_NAMES: Record<string, string> = {
  person:
    "SELECT p.owner, coalesce(p.name, (SELECT a.name FROM aliases a WHERE a.aliasable_type = 'person' " +
    "AND a.aliasable_id = p.id ORDER BY a.display DESC, a.id LIMIT 1), (SELECT i.name FROM identity_links l " +
    "JOIN identities i ON i.id = l.identity_id WHERE l.person_id = p.id AND i.name IS NOT NULL ORDER BY i.id LIMIT 1)) " +
    "AS name FROM persons p WHERE p.id = ?",
  project: "SELECT 0 AS owner, name FROM projects WHERE id = ?",
  organization: "SELECT 0 AS owner, name FROM organizations WHERE id = ?",
}

/** What a memory's or fact's subject is called, for a reader who should not have to look the reference up. */
export const subjectOf = (
  database: StoreContext["database"],
  row: Row,
): Pick<Memory, "subject" | "subjectName" | "subjectIsOwner"> => {
  if (row.subject_type == null) return { subject: null, subjectName: null, subjectIsOwner: false }
  const thing = storedThing(row.subject_type, row.subject_id)
  const read = SUBJECT_NAMES[thing.type]
  const named = read === undefined ? undefined : database.prepare(read).get(thing.id)
  return {
    subject: referenceOfThing(database, thing) ?? null,
    subjectName: named?.name == null ? null : String(named.name),
    subjectIsOwner: Number(named?.owner) === 1,
  }
}

/** A memory's or fact's project, with its name, so a reader does not look the project up. */
export const projectOf = (database: StoreContext["database"], row: Row) => {
  if (row.project_id == null) return { project: null, projectName: null }
  const named = database.prepare(SUBJECT_NAMES.project as string).get(Number(row.project_id))
  return { project: `project:${row.project_id}`, projectName: named?.name == null ? null : String(named.name) }
}

/** A `project:<id>` the store holds, as its row id. */
export const projectId = (database: StoreContext["database"], reference: string): number => {
  const project = requiredThing(database, reference, "the project")
  if (project.type !== "project") throw new CliError("validation_error", `${reference} is not a project`)
  return project.id
}

type Numbered = "memories" | "facts"
const highestKey = (table: Numbered) => `ids.${table}.highest`

/**
 * The id the next row takes: above every row there is and every one forgotten. SQLite hands out the highest id + 1,
 * so without this a forgotten record's number would name the next one, and a stale `memory:N` act on it.
 */
export const nextId = (database: StoreContext["database"], table: Numbered): number => {
  const kept = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(highestKey(table))
  const highest = database.prepare(`SELECT max(id) AS id FROM ${table}`).get()
  return Math.max(Number(kept?.value ?? 0), Number(highest?.id ?? 0)) + 1
}

/** Before a delete: remembers the highest id handed out, which the delete may be about to free. */
export const keepHighestId = (database: StoreContext["database"], table: Numbered, at: number): void => {
  const highest = nextId(database, table) - 1
  database
    .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
    .run(highestKey(table), String(highest), at)
}

/**
 * Counts every link from or to a row and drops the ones its delete trigger does not: those pointing at it. Evidence
 * that cites it stays, with no pointer, so a memory or fact that rested on it still shows a source that went.
 */
export const dropLinksOf = (
  database: StoreContext["database"],
  thing: { type: string; id: number },
  at: number,
): number => {
  const count = Number(
    database
      .prepare("SELECT count(*) AS n FROM links WHERE (from_type = ? AND from_id = ?) OR (to_type = ? AND to_id = ?)")
      .get(thing.type, thing.id, thing.type, thing.id)?.n,
  )
  const kept = forgetEvidenceToRow(database, storedThing(thing.type, thing.id), at).length
  database.prepare("DELETE FROM links WHERE to_type = ? AND to_id = ?").run(thing.type, thing.id)
  return count - kept
}

/**
 * Runs a delete so the text does not linger in the file: freed pages are zeroed, the words indexes merged so no
 * segment still holds the erased words, and the write-ahead log emptied when no reader holds it.
 */
export const erase = <T>(database: StoreContext["database"], work: () => T): T => {
  database.exec("PRAGMA secure_delete = ON")
  try {
    const done = write(database, () => {
      const result = work()
      for (const index of ["memory_words", "memory_stems"])
        database.prepare(`INSERT INTO ${index} (${index}) VALUES ('optimize')`).run()
      return result
    })
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    return done
  } finally {
    database.exec("PRAGMA secure_delete = OFF")
  }
}

/** Ranks memories by a parsed query: `memory-search.ts`, given by the store so this module does not load the corpus. */
export type MemoryRanker = (query: {
  root: ResolvedNode
  limit: number
  offset: number
  stemmer?: Stemmer
  ids?: number[]
  signal?: AbortSignal
  timeLimitMs?: number
}) => { id: number }[]

/** The pieces of live memories, as SQL over chunks `k`; an enrichment's piece has no text of its own here. */
const LIVE_CHUNKS =
  ` AND k.chunkable_type = 'memory' AND k.position <> ${ENRICHMENT_POSITION} AND EXISTS (SELECT 1 FROM memories m ` +
  "WHERE m.id = k.chunkable_id AND m.deleted_at IS NULL AND m.status <> 'superseded')"

const SPAN = { start: 0, end: 0 }
const wordLeaf = (value: string): ResolvedPredicate => ({
  kind: "predicate",
  field: "text",
  operator: /\s/u.test(value.trim()) ? "phrase" : "term",
  value,
  span: SPAN,
})

/** Plain words as a query: every word, or any with `anyWord`, and none of `without`. One word alone is the root. */
const wordsRoot = (words: string[], anyWord: boolean, without: string[]): ResolvedNode => {
  const [only] = words
  if (words.length === 1 && only !== undefined && !without.length) return wordLeaf(only)
  return {
    kind: "boolean",
    span: SPAN,
    clauses: [
      ...words.map((word) => ({ occur: anyWord ? ("should" as const) : ("must" as const), node: wordLeaf(word) })),
      ...without.map((word) => ({ occur: "must_not" as const, node: wordLeaf(word) })),
    ],
  }
}

export const memoriesStoreOver = (
  context: StoreContext,
  rank?: MemoryRanker,
): MemoriesStore & { addNow(input: MemoryInput): Memory; confirmNow(reference: string, by: Decider): Memory } => {
  const { database, now } = context
  const stemmerFor: (stemmers: Stemmers) => Stemmer = stemmerCache()
  const memoryOf = (row: Row): Memory => ({
    id: String(row.id),
    ref: `memory:${row.id}`,
    kind: row.kind as Memory["kind"],
    body: String(row.body),
    ...subjectOf(database, row),
    ...projectOf(database, row),
    author: authorOf(row),
    model: row.model == null ? null : String(row.model),
    confidence: row.confidence == null ? null : Number(row.confidence),
    status: row.status as Memory["status"],
    scope: row.scope as Memory["scope"],
    supersedes: row.supersedes_id == null ? null : `memory:${row.supersedes_id}`,
    evidence: evidenceOf(context, { type: "memory", id: Number(row.id) }),
    sourceReview: sourceReviewOf(database, { type: "memory", id: Number(row.id) }),
    lastVerifiedAt: row.last_verified_at == null ? null : iso(row.last_verified_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  })
  const rowOf = (reference: string): Row => {
    const thing = requiredThing(database, reference.includes(":") ? reference : `memory:${reference}`, "the memory")
    if (thing.type !== "memory") throw new CliError("validation_error", `${reference} is not a memory`)
    const row = database.prepare(`${NAMED} WHERE m.id = ?`).get(thing.id) as Row
    if (row.deleted_at != null) throw new CliError("not_found", `${reference} is a fact now: store.facts holds it`)
    return row
  }
  const decided = (reference: string, by: Decider, ownerOnly = false) => {
    const row = rowOf(reference)
    assertMayDecide(
      { id: `memory:${row.id}`, proposedBy: proposerOf(database, row.author_type, row.author_id), ownerOnly },
      by,
      context.decisions,
    )
  }
  const alreadySuperseded = (id: unknown) =>
    new CliError("validation_error", `memory:${id} is already superseded; correct the one that replaced it`, {
      reason: "memory.already-superseded",
    })
  const replaceable = (reference: string): Row => {
    const row = rowOf(reference)
    if (row.status === "superseded") throw alreadySuperseded(row.id)
    return row
  }
  /**
   * Another correction retired the memory once it left `proposed`: confirmed, and maybe since then stale or corrected
   * itself. Not `last_verified_at`: the owner's source review sets it on a proposal too. An older store let an agent's
   * proposal retire the memory at once, so a memory superseded only by proposals is not refused.
   */
  const retiredByAnother = (replaced: Row, by: number): boolean =>
    replaced.status === "superseded" &&
    database
      .prepare("SELECT 1 FROM memories WHERE supersedes_id = ? AND id <> ? AND status <> 'proposed' LIMIT 1")
      .get(Number(replaced.id), by) !== undefined
  const setStatus = (reference: string, status: Memory["status"], verified: boolean) => {
    const row = rowOf(reference)
    const at = now()
    database
      .prepare(`UPDATE memories SET status = ?, updated_at = ?${verified ? ", last_verified_at = ?" : ""} WHERE id = ?`)
      .run(...(verified ? [status, at, at, Number(row.id)] : [status, at, Number(row.id)]))
    return memoryOf(rowOf(reference))
  }

  const closing = (by: Decider, why: string) => ({
    actor: authorActor(context, deciderAuthor(by)).actor,
    at: now(),
    why,
  })

  /** `add` inside the caller's write, so a decision that adds a memory rolls back with it. */
  const addNow = (input: MemoryInput): Memory => {
    const kind = oneOf(input.kind, MEMORY_KINDS, "a memory's kind")
    if (input.scope === undefined || input.scope === null)
      throw new CliError("validation_error", "a memory needs its scope — personal or work; there is no default", {
        reason: "memory.scope-required",
      })
    const scope = oneOf(input.scope, MEMORY_SCOPES, "a memory's scope")
    if (!Array.isArray(input.evidence) || input.evidence.length === 0)
      throw new CliError("validation_error", "a memory needs at least one piece of evidence it rests on", {
        reason: "memory.evidence-required",
      })
    const body = input.body?.trim() ?? ""
    if (!body || body.length > 20_000)
      throw new CliError("validation_error", "a memory's body takes 1–20000 characters")
    if (input.confidence !== undefined && !(input.confidence >= 0 && input.confidence <= 1))
      throw new CliError("validation_error", "confidence takes 0–1")
    const status = oneOf(input.status ?? "proposed", ["proposed", "confirmed"] as const, "a new memory's status")
    if (status === "confirmed" && input.author !== "owner")
      throw new CliError("permission_error", "an agent's memory waits as proposed; only the owner confirms it", {
        reason: "proposal.owner-only",
      })
    const id = write(database, () => {
      const { actor, model } = authorActor(context, input.author)
      const subject = input.subject === undefined ? undefined : requiredThing(database, input.subject, "the subject")
      const project = input.project === undefined ? null : projectId(database, input.project)
      const replaced = input.supersedes === undefined ? undefined : Number(replaceable(input.supersedes).id)
      const at = now()
      const made = Number(
        database
          .prepare(
            "INSERT INTO memories (id, kind, body, subject_type, subject_id, author_type, author_id, model, confidence, status, " +
              "last_verified_at, supersedes_id, scope, project_id, created_at, updated_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
          )
          .get(
            nextId(database, "memories"),
            kind,
            body,
            subject?.type ?? null,
            subject?.id ?? null,
            actor.type,
            actor.id,
            model,
            input.confidence ?? null,
            status,
            status === "confirmed" ? at : null,
            replaced ?? null,
            scope,
            project,
            at,
            at,
          )?.id,
      )
      linkEvidence(context, { type: "memory", id: made }, input.evidence, input.author === "owner" ? "owner" : "agent")
      if (replaced !== undefined && status === "confirmed") {
        database.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?").run(at, replaced)
        closeSourceReviews(database, { type: "memory", id: replaced }, { actor, at, why: "superseded" })
      }
      return made
    })
    // A read-only open never builds the index, so a memory added from a CLI would stay unfound by its search.
    drainCorpus(database, CORPORA.memory, stemmerFor)
    return memoryOf(rowOf(`memory:${id}`))
  }
  /** Applies a pending correction; only the owner retires a confirmed memory, whatever `agent_decisions` says. */
  const confirmNow = (reference: string, by: Decider): Memory =>
    write(database, () => {
      const row = rowOf(reference)
      const replaced =
        row.status === "confirmed" || row.supersedes_id == null ? undefined : rowOf(`memory:${row.supersedes_id}`)
      decided(reference, by, replaced?.status === "confirmed" || replaced?.status === "superseded")
      if (replaced !== undefined) {
        if (retiredByAnother(replaced, Number(row.id))) throw alreadySuperseded(replaced.id)
        database
          .prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?")
          .run(now(), Number(replaced.id))
        closeSourceReviews(database, { type: "memory", id: Number(replaced.id) }, closing(by, "superseded"))
      }
      return setStatus(reference, "confirmed", true)
    })

  /** The memories `subject` and `scope` keep, by id; `undefined` when neither narrows. */
  const idsWithin = (subjectRef: string | undefined, scope: Memory["scope"] | undefined) => {
    if (subjectRef === undefined && scope === undefined) return undefined
    const subject = subjectRef === undefined ? undefined : requiredThing(database, subjectRef)
    return database
      .prepare(
        "SELECT id FROM memories WHERE deleted_at IS NULL AND (? IS NULL OR scope = ?) AND (? IS NULL OR " +
          "(subject_type = ? AND subject_id IN (SELECT value FROM json_each(?))))",
      )
      .all(
        scope ?? null,
        scope ?? null,
        subject?.type ?? null,
        subject?.type ?? null,
        subject ? idsOf(database, subject.type, subject.id) : null,
      )
      .map((row) => Number(row.id))
  }
  const unembedded = (model: string) => ({
    sql: `${LIVE_CHUNKS} AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ? AND v.content_hash = k.content_hash)`,
    params: [model],
  })
  const findNow = async ({
    root,
    subject: subjectRef,
    scope,
    limit: asked = 20,
    offset: from = 0,
    respell = true,
    signal,
    timeLimitMs,
  }: MemoryQuery): Promise<ListResult<Memory>> => {
    const limit = Math.min(Math.max(asked, 1), 200)
    const offset = Math.max(from, 0)
    const ids = idsWithin(subjectRef, scope)
    if (ids?.length === 0) return { items: [], hasMore: false }
    const searched = respell ? await respelledQuery(context, root, SOURCE_WORDS.memories) : root
    const stemmer = hasStems(searched) ? stemmerFor(storeStemmers(database) ?? DEFAULT_STEMMERS) : undefined
    if (!rank) throw new Error("this memories store was opened without its search")
    const rows = rank({
      root: searched,
      limit,
      offset,
      ...(stemmer ? { stemmer } : {}),
      ...(ids ? { ids } : {}),
      ...(signal ? { signal } : {}),
      ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
    })
    const named = database.prepare(`${NAMED} WHERE m.id = ?`)
    return pageOfRows(
      rows.slice(offset, offset + limit + 1).map(({ id }) => memoryOf(named.get(id) as Row)),
      limit,
      offset,
    )
  }

  return {
    addNow,
    confirmNow,
    add: async (input) => addNow(input),
    get: async (reference) => memoryOf(rowOf(reference)),
    list: async (options = {}) => {
      const subject = options.subject === undefined ? undefined : requiredThing(database, options.subject)
      const project = options.project === undefined ? null : projectId(database, options.project)
      const by = proposedBySql("m.author_type", "m.author_id", options.proposedBy)
      const limit = Math.min(Math.max(options.limit ?? 100, 1), 500)
      const offset = Math.max(options.offset ?? 0, 0)
      const rows = database
        .prepare(
          `${NAMED} WHERE m.deleted_at IS NULL AND (? IS NULL OR (m.subject_type = ? AND m.subject_id IN (SELECT value FROM json_each(?)))) ` +
            "AND (? IS NULL OR m.project_id = ?) AND (? IS NULL OR m.kind = ?) AND (? IS NULL OR m.status = ?) AND (? IS NULL OR m.scope = ?) " +
            `AND ${by.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`,
        )
        .all(
          subject?.type ?? null,
          subject?.type ?? null,
          subject ? idsOf(database, subject.type, subject.id) : null,
          project,
          project,
          options.kind ?? null,
          options.kind ?? null,
          options.status ?? null,
          options.status ?? null,
          options.scope ?? null,
          options.scope ?? null,
          ...by.params,
          limit + 1,
          offset,
        )
        .map(memoryOf)
      return pageOfRows(rows, limit, offset)
    },
    update: async (reference, change) =>
      write(database, () => {
        const id = Number(rowOf(reference).id)
        const project = change.project === null ? null : projectId(database, change.project)
        database.prepare("UPDATE memories SET project_id = ?, updated_at = ? WHERE id = ?").run(project, now(), id)
        return memoryOf(rowOf(`memory:${id}`))
      }),
    confirm: async (reference, by) => confirmNow(reference, by),
    markStale: async (reference, by) => {
      const row = rowOf(reference)
      if (by !== "owner" && row.status === "confirmed")
        throw new CliError(
          "permission_error",
          `memory:${row.id} is confirmed; only the owner retires it. Challenge it with what contradicts it instead`,
          { reason: "proposal.owner-only" },
        )
      decided(reference, by)
      return write(database, () => {
        const memory = setStatus(reference, "stale", false)
        closeSourceReviews(database, { type: "memory", id: Number(row.id) }, closing(by, "invalidated"))
        return memoryOf(rowOf(memory.ref))
      })
    },
    remove: async (reference, by) => {
      const row = rowOf(reference)
      assertMayWithdraw(
        {
          id: `memory:${row.id}`,
          proposedBy: proposerOf(database, row.author_type, row.author_id),
          proposed: row.status === "proposed",
        },
        by,
      )
      const id = Number(row.id)
      const links = erase(database, () => {
        keepHighestId(database, "memories", now())
        database.prepare("UPDATE memories SET supersedes_id = NULL WHERE supersedes_id = ?").run(id)
        eraseSourceReviews(database, { type: "memory", id })
        const count = dropLinksOf(database, { type: "memory", id }, now())
        database.prepare("DELETE FROM memories WHERE id = ?").run(id)
        return count
      })
      return { ref: `memory:${id}`, removed: true, links }
    },
    sources: async (reference) => evidenceSourcesOf(database, { type: "memory", id: Number(rowOf(reference).id) }),
    find: async (query) => findNow(query),
    search: async (
      text,
      { subject, scope, anyWord = false, without = [], words: parsed, limit, offset, respell } = {},
    ) => {
      const wordsOf = (typed: string) =>
        normalize(typed)
          .split(/\s+/)
          .filter((word) => /[\p{L}\p{N}]/u.test(word))
      const phrases = (list: string[]) => list.map((one) => wordsOf(one).join(" ")).filter((one) => one !== "")
      const words = parsed ? phrases(parsed) : wordsOf(text)
      if (words.length === 0) throw new CliError("validation_error", "say what to find in the memories")
      return findNow({
        root: wordsRoot(words, anyWord, parsed ? phrases(without) : without.flatMap(wordsOf)),
        ...(subject === undefined ? {} : { subject }),
        ...(scope === undefined ? {} : { scope }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
        ...(respell === undefined ? {} : { respell }),
      })
    },
    indexState: async () => corpusIndexState(database, CORPORA.memory),
    chunksLeft: async (model) => {
      drainCorpus(database, CORPORA.memory, stemmerFor)
      const where = unembedded(model)
      const row = database
        .prepare(`SELECT count(DISTINCT k.content_hash) AS left FROM chunks k WHERE 1${where.sql}`)
        .get(...where.params)
      return Number(row?.left ?? 0)
    },
    chunksToEmbed: async (model, { after, limit }) => {
      drainCorpus(database, CORPORA.memory, stemmerFor)
      const where = unembedded(model)
      const body = database.prepare("SELECT body FROM memories WHERE id = ?")
      return database
        .prepare(
          `SELECT k.content_hash AS hash, min(k.chunkable_id) AS owner, k.start_offset AS start, k.end_offset AS end
             FROM chunks k WHERE k.content_hash > ?${where.sql}
            GROUP BY k.content_hash ORDER BY k.content_hash LIMIT ?`,
        )
        .all(after ?? "", ...where.params, limit)
        .flatMap((row) => {
          const found = body.get(Number(row.owner))
          if (!found) return []
          const text = noteIndexText(null, String(found.body)).slice(Number(row.start), Number(row.end))
          return [{ hash: String(row.hash), text }]
        })
    },
    embedded: async (model) =>
      database
        .prepare(
          `SELECT 1 FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash WHERE 1${LIVE_CHUNKS} LIMIT 1`,
        )
        .get(model) !== undefined,
    nearest: async (model, query, { limit, subject, scope }) => {
      const ids = idsWithin(subject, scope)
      if (ids?.length === 0) return []
      const owners = ids ? " AND k.chunkable_id IN (SELECT value FROM json_each(?))" : ""
      const select = database.prepare(
        `SELECT k.id, k.content_hash AS hash, k.chunkable_id AS owner, v.vector FROM chunks k
           JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
          WHERE 1${LIVE_CHUNKS}${owners} AND (? IS NULL OR k.id IN (SELECT value FROM json_each(?)))`,
      )
      const rows = (chunkIds?: number[]) => {
        const picked = chunkIds ? JSON.stringify(chunkIds) : null
        return select.all(model, ...(ids ? [JSON.stringify(ids)] : []), picked, picked)
      }
      const count = (sql: string) =>
        Number(
          database
            .prepare(`SELECT count(*) AS n FROM chunks k WHERE 1${LIVE_CHUNKS}${sql}`)
            .get(...(sql ? [JSON.stringify(ids)] : []))?.n ?? 0,
        )
      const asksIndex = !ids || indexPays(count(owners), count(""), limit)
      const scored = (found: Record<string, unknown>[]) => {
        const best = new Map<number, { score: number; chunk: number }>()
        for (const row of found) {
          const score = dot(query, row.vector as Uint8Array)
          const owner = Number(row.owner)
          if (score > (best.get(owner)?.score ?? Number.NEGATIVE_INFINITY))
            best.set(owner, { score, chunk: Number(row.id) })
        }
        return [...best.entries()].sort(([a, x], [b, y]) => y.score - x.score || b - a).slice(0, limit)
      }
      const indexed =
        asksIndex &&
        (await searchPartitions(database, model, ["memory"], query, limit, (candidates) => {
          const hashes = new Map(candidates.map(({ id, hash }) => [id, hash]))
          const results = scored(rows([...hashes.keys()]).filter((row) => hashes.get(Number(row.id)) === row.hash))
          return { results, best: results.map(([, { chunk }]) => chunk) }
        }))
      const named = database.prepare(`${NAMED} WHERE m.id = ?`)
      return (
        indexed ? indexed.sort(([a, x], [b, y]) => y.score - x.score || b - a).slice(0, limit) : scored(rows())
      ).map(([id, { score }]) => ({ memory: memoryOf(named.get(id) as Row), score }))
    },
  }
}
