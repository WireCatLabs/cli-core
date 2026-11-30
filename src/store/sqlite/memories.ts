import { CliError } from "@wirecat/cli-base"
import type { ListResult } from "@wirecat/cli-base/standards"
import { MEMORY_KINDS, MEMORY_SCOPES, type MEMORY_STATUSES } from "../../domain/knowledge.js"
import { correctWords } from "../../search/correct.js"
import type { Stemmer, Stemmers } from "../../search/stem.js"
import { assertMayDecide, assertMayWithdraw, type Decider, deciderAuthor } from "../decisions.js"
import { normalize } from "../normalize.js"
import type { SourceReviewMarker } from "../source-review.js"
import { type Actor, botNamed, ownerPerson, type ProposedByFilter, proposedBySql, proposerOf } from "./actors.js"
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
import { CORPORA, corpusIndexState, drainCorpus, type NoteIndexState } from "./note-index.js"
import { requiredThing } from "./notes.js"
import type { StoreContext } from "./open.js"
import { pageOfRows } from "./rows-page.js"
import { closeSourceReviews, eraseSourceReviews, sourceReviewOf } from "./source-review-marks.js"
import { stemmerCache, storeStemmers } from "./stems.js"
import { referenceOfThing, storedThing } from "./things.js"
import { write } from "./transaction.js"
import { SOURCE_WORDS, vocabularyOver } from "./words.js"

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
   * Finds memories holding every word (any with `anyWord`) or a longer one it starts, best first; one holding a word
   * of `without` is left out. A memory written since the last upkeep is not found until upkeep indexes it.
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

const quoted = (word: string) => `"${word.replaceAll('"', '""')}"`

/**
 * The memories holding every word, each by its best tier: 0 the whole word, 1 a word it begins, 2 another form of it
 * (when the stems are built by the store's stemmer), 3 the nearest spelling of a word no memory holds.
 */
const memoryMatch = async (
  context: StoreContext,
  words: string[],
  stemmerFor: (stemmers: Stemmers) => Stemmer,
  { anyWord = false, without = [], respell = true }: { anyWord?: boolean; without?: string[]; respell?: boolean } = {},
): Promise<{ sql: string; params: string[] }> => {
  const { database } = context
  const state = corpusIndexState(database, CORPORA.memory)
  const stemmers = state.wanted !== null && state.built === state.wanted ? storeStemmers(database) : null
  const stemmer = stemmers ? stemmerFor(stemmers) : undefined
  const plain = words.filter((word) => /^[\p{L}\p{N}]+$/u.test(word))
  const corrections = respell
    ? await correctWords(vocabularyOver(context, SOURCE_WORDS.memories), plain)
    : new Map<string, string[]>()
  const params: string[] = []
  const partOf = (word: string) => {
    const selects = [
      "SELECT rowid AS rid, 0 AS tier FROM memory_words WHERE memory_words MATCH ?",
      "SELECT rowid, 1 FROM memory_words WHERE memory_words MATCH ?",
    ]
    params.push(`normalized_text : (${quoted(word)})`, `normalized_text : (${quoted(word)}*)`)
    const stems = word.includes(" ") ? undefined : stemmer?.phrases(word)
    if (stems) {
      selects.push("SELECT rowid, 2 FROM memory_stems WHERE memory_stems MATCH ?")
      params.push(`stems : (${stems})`)
    }
    const fixes = corrections.get(word)
    if (fixes?.length) {
      selects.push("SELECT rowid, 3 FROM memory_words WHERE memory_words MATCH ?")
      params.push(`normalized_text : (${fixes.map(quoted).join(" OR ")})`)
    }
    return `SELECT rid, min(tier) AS tier FROM (${selects.join(" UNION ALL ")}) GROUP BY rid`
  }
  const parts = words.map(partOf)
  const joined =
    parts.length === 1
      ? (parts[0] as string)
      : anyWord
        ? `SELECT rid, min(tier) AS tier FROM (${parts.join(" UNION ALL ")}) GROUP BY rid`
        : `SELECT rid, max(tier) AS tier FROM (${parts.join(" UNION ALL ")}) GROUP BY rid HAVING count(*) = ${parts.length}`
  const excluded = without.map(partOf)
  const sql = excluded.length
    ? `SELECT rid, tier FROM (${joined}) WHERE rid NOT IN (${excluded.map((part) => `SELECT rid FROM (${part})`).join(" UNION ")})`
    : joined
  return { sql, params }
}

export const memoriesStoreOver = (
  context: StoreContext,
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
    search: async (
      text,
      {
        subject: subjectRef,
        scope,
        anyWord,
        without = [],
        words: parsed,
        limit: asked = 20,
        offset: from = 0,
        respell,
      } = {},
    ) => {
      const subject = subjectRef === undefined ? undefined : requiredThing(database, subjectRef)
      const wordsOf = (typed: string) =>
        normalize(typed)
          .split(/\s+/)
          .filter((word) => /[\p{L}\p{N}]/u.test(word))
      const phrases = (list: string[]) => list.map((one) => wordsOf(one).join(" ")).filter((one) => one !== "")
      const words = parsed ? phrases(parsed) : wordsOf(text)
      if (words.length === 0) throw new CliError("validation_error", "say what to find in the memories")
      const limit = Math.min(Math.max(asked, 1), 200)
      const offset = Math.max(from, 0)
      const { sql: matched, params: matchParams } = await memoryMatch(context, words, stemmerFor, {
        ...(anyWord ? { anyWord } : {}),
        ...(respell === false ? { respell } : {}),
        without: parsed ? phrases(without) : without.flatMap(wordsOf),
      })
      const rows = database
        .prepare(
          `SELECT m.*, b.name AS author_name, b.kind AS author_kind FROM (${matched}) w JOIN memories m ON m.id = w.rid ` +
            "LEFT JOIN bots b ON m.author_type = 'agent' AND b.id = m.author_id WHERE " +
            "m.deleted_at IS NULL AND (? IS NULL OR (m.subject_type = ? AND m.subject_id IN (SELECT value FROM json_each(?)))) " +
            "AND (? IS NULL OR m.scope = ?) ORDER BY w.tier, m.id DESC LIMIT ? OFFSET ?",
        )
        .all(
          ...matchParams,
          subject?.type ?? null,
          subject?.type ?? null,
          subject ? idsOf(database, subject.type, subject.id) : null,
          scope ?? null,
          scope ?? null,
          limit + 1,
          offset,
        )
        .map(memoryOf)
      return pageOfRows(rows, limit, offset)
    },
    indexState: async () => corpusIndexState(database, CORPORA.memory),
  }
}
