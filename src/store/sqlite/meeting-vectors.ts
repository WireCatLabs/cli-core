import { CliError } from "@wirecat/cli-base"
import { chunkHash, cutChunks } from "../../conversations/chunks.js"
import { positiveReadInteger } from "./meeting-reads.js"
import { type MeetingSelection, meetingSelectionSql } from "./meeting-selection.js"
import type { StoreContext } from "./open.js"
import { read, write, writeBatch } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"
import { indexPays, searchVectors } from "./vector-search.js"
import { dot, saveVectors } from "./vectors.js"

interface Scope {
  accountId: number
  signal?: AbortSignal
}
interface TextBudget {
  maxRows?: number
  maxTextBytes?: number
}
export interface MeetingVectorHit {
  meetingId: number
  transcriptId: number
  firstPosition: number
  lastPosition: number
  hash: string
  score: number
}
export interface MeetingVectors {
  saveCurrent(
    model: string,
    dims: number,
    rows: { hash: string; vector: Float32Array }[],
    input: Scope,
  ): Promise<{ saved: number; skipped: number }>
  rebuild(input: Scope & TextBudget & { afterTranscriptId?: number; limit?: number; unsplitOnly?: boolean }): Promise<{
    transcripts: number
    chunks: number
    /** Transcripts over the text budget on their own: left unsplit, with any chunks they had kept. */
    skipped?: number
    hasMore: boolean
    nextTranscriptId?: number
  }>
  /**
   * A page ends early when its transcripts' text would pass the budget; a passage whose transcript alone does is
   * skipped, and `skipped` counts passages.
   */
  chunksToEmbed(
    model: string,
    input: Scope & TextBudget & { afterHash?: string; limit: number },
  ): Promise<{ items: { hash: string; text: string }[]; hasMore: boolean; nextHash?: string; skipped?: number }>
  nearest(
    model: string,
    query: Float32Array,
    input: Scope & TextBudget & { limit: number; maxChunks?: number; afterChunkId?: number },
  ): Promise<{
    items: MeetingVectorHit[]
    ranking: "scanned-candidates"
    scanned: number
    complete: boolean
    hasMore: boolean
    nextChunkId?: number
  }>
  status(input: Scope & { model: string }): Promise<{ chunks: number; embedded: number }>
  /** Whether any live passage has a vector of `model`: the one step of `status` a search needs. */
  anyEmbedded(input: Scope & { model: string }): Promise<boolean>
  /**
   * The `limit` passages nearest to `query` among every vector of `model` in the selected meetings, up to
   * `maxChunks` of them: one ranking over the whole selection, with text read only for the passages kept.
   */
  ranked(
    model: string,
    query: Float32Array,
    input: MeetingSelection & Scope & TextBudget & { limit: number; maxChunks?: number },
  ): Promise<{
    items: (MeetingVectorHit & {
      text: string
      title: string | null
      startedAt: number | null
      /** The passage's first line: its stored id and how far into the meeting it is. */
      firstRowId: number | null
      startMs: number | null
    })[]
    scanned: number
    complete: boolean
  }>
}
/** Vectors read per query while ranking, so a store of any size stays within a few megabytes at a time. */
const RANK_BATCH = 512
const LIVE =
  "FROM chunks k JOIN meeting_transcripts t ON k.chunkable_type = 'meeting_transcript' AND t.id = k.chunkable_id JOIN meetings m ON m.id = t.meeting_id WHERE m.account_id = ? AND m.deleted_at IS NULL AND t.deleted_at IS NULL AND t.superseded_at IS NULL"
const LIVE_TRANSCRIPT =
  "SELECT 1 FROM meeting_transcripts t JOIN meetings m ON m.id=t.meeting_id WHERE t.id=chunkable_id AND t.deleted_at IS NULL AND t.superseded_at IS NULL AND m.deleted_at IS NULL AND m.account_id=?"
// `+account_id` keeps SQLite off the account index, so the scan covers meeting chunks only.
const ORPHAN = `FROM chunks WHERE chunkable_type='meeting_transcript' AND +account_id=? AND NOT EXISTS (${LIVE_TRANSCRIPT})`
const ORPHAN_BATCH = 500
const limitOf = (value: number, name: string, max = 1000) => {
  positiveReadInteger(value, name)
  if (value > max) throw new CliError("validation_error", `${name} exceeds ${max}`)
  return value
}
const scope = (input: Scope) => {
  input.signal?.throwIfAborted()
  positiveReadInteger(input.accountId, "accountId")
}
const modelOf = (model: string) => {
  if (!model.trim() || model.length > 1000) throw new CliError("validation_error", "An explicit model is required")
}
const missing = (): never => {
  throw new CliError("not_found", "Current transcript not found")
}
const sizeOf = (context: StoreContext, transcriptId: number) => {
  const preflight = context.database
    .prepare(
      "SELECT count(*) AS n, coalesce(sum(coalesce(length(CAST(text AS BLOB)),0) + coalesce(length(CAST(speaker_name AS BLOB)),0) + 3),0) AS bytes FROM meeting_transcript_rows WHERE meeting_transcript_id=?",
    )
    .get(transcriptId)
  return { rows: Number(preflight?.n ?? 0), bytes: Number(preflight?.bytes ?? 0) }
}
const textOf = (
  context: StoreContext,
  accountId: number,
  transcriptId: number,
  budget: TextBudget,
  signal?: AbortSignal,
  measured?: ReturnType<typeof sizeOf>,
) => {
  const maxRows = limitOf(budget.maxRows ?? 10000, "maxRows", 100000)
  const maxBytes = limitOf(budget.maxTextBytes ?? 4 * 1024 * 1024, "maxTextBytes", 64 * 1024 * 1024)
  const parent =
    context.database
      .prepare(
        "SELECT m.id AS meeting_id FROM meeting_transcripts t JOIN meetings m ON m.id=t.meeting_id WHERE t.id=? AND m.account_id=? AND m.deleted_at IS NULL AND t.deleted_at IS NULL AND t.superseded_at IS NULL",
      )
      .get(transcriptId, accountId) ?? missing()
  const size = measured ?? sizeOf(context, transcriptId)
  if (size.rows > maxRows || size.bytes > maxBytes)
    throw new CliError("validation_error", "Transcript exceeds the vector text read budget")
  signal?.throwIfAborted()
  const rows = context.database
    .prepare(
      "SELECT id, position, start_ms, speaker_name, text FROM meeting_transcript_rows WHERE meeting_transcript_id=? ORDER BY position LIMIT ?",
    )
    .all(transcriptId, maxRows)
  let text = ""
  const positions: { id: number; position: number; startMs: number | null; start: number; end: number }[] = []
  for (const row of rows) {
    signal?.throwIfAborted()
    const body = String(row.text)
    if (!body.trim()) continue
    const line = row.speaker_name == null ? body : `${String(row.speaker_name)}: ${body}`
    if (text) text += "\n"
    const start = text.length
    text += line
    positions.push({
      id: Number(row.id),
      position: Number(row.position),
      startMs: row.start_ms == null ? null : Number(row.start_ms),
      start,
      end: text.length,
    })
  }
  return { text, positions, meetingId: Number(parent.meeting_id), readBytes: size.bytes }
}
type Loaded = ReturnType<typeof textOf>
/**
 * Reads transcripts within one operation's text budget. `tryLoad` answers "full" for a transcript that would fit alone
 * but not in what the operation has left, so a page ends there and the next goes on, and "too-long" for one over
 * the budget on its own, so a split or embed leaves it out instead of failing every run on it.
 */
const textLoader = (context: StoreContext, input: Scope & TextBudget) => {
  const maxRows = limitOf(input.maxRows ?? 10000, "maxRows", 100000)
  const total = limitOf(input.maxTextBytes ?? 4 * 1024 * 1024, "maxTextBytes", 64 * 1024 * 1024)
  let remaining = total
  const loaded = new Map<number, Loaded | "too-long">()
  const tryLoad = (id: number): Loaded | "full" | "too-long" => {
    const existing = loaded.get(id)
    if (existing) return existing
    const size = sizeOf(context, id)
    if (size.rows > maxRows || size.bytes > total) {
      loaded.set(id, "too-long")
      return "too-long"
    }
    if (size.bytes > remaining) return "full"
    const document = textOf(context, input.accountId, id, { ...input, maxTextBytes: remaining }, input.signal, size)
    remaining -= document.readBytes
    loaded.set(id, document)
    return document
  }
  const load = (id: number) => {
    const document = tryLoad(id)
    if (document === "full")
      throw new CliError("validation_error", "Vector operation exceeds its aggregate text read budget")
    if (document === "too-long")
      throw new CliError("validation_error", "Transcript exceeds the vector text read budget")
    return document
  }
  return Object.assign(load, { tryLoad })
}
const chunkText = (
  context: StoreContext,
  accountId: number,
  row: Record<string, unknown>,
  budget: TextBudget,
  signal?: AbortSignal,
  loaded?: Loaded,
) => {
  const document = loaded ?? textOf(context, accountId, Number(row.chunkable_id), budget, signal)
  const start = Number(row.start_offset),
    end = Number(row.end_offset)
  const text = document.text.slice(start, end)
  if (chunkHash(text) !== String(row.content_hash))
    throw new CliError("invalid_response", "Stored transcript chunk is stale; rebuild it explicitly")
  const cues = document.positions.filter((position) => position.end > start && position.start < end)
  return {
    text,
    meetingId: document.meetingId,
    firstPosition: cues[0]?.position ?? 0,
    lastPosition: cues.at(-1)?.position ?? 0,
    firstRowId: cues[0]?.id ?? null,
    startMs: cues[0]?.startMs ?? null,
  }
}
export const meetingVectorsOver = (context: StoreContext): MeetingVectors => ({
  async saveCurrent(model, dims, rows, input) {
    scope(input)
    modelOf(model)
    limitOf(dims, "dims", 65536)
    if (rows.length > 1000)
      throw new CliError("validation_error", "Vector save exceeds its batch or 16 MiB payload budget")
    for (const row of rows)
      if (
        !/^[a-f0-9]{64}$/.test(row.hash) ||
        !(row.vector instanceof Float32Array) ||
        row.vector.length !== dims ||
        row.vector.some((value) => !Number.isFinite(value))
      )
        throw new CliError("validation_error", "Vectors require content hashes, matching dimensions and finite values")
    if (rows.reduce((bytes, row) => bytes + row.vector.byteLength, 0) > 16 * 1024 * 1024)
      throw new CliError("validation_error", "Vector save exceeds its batch or 16 MiB payload budget")
    return write(context.database, () => {
      const unique = new Map(rows.map((row) => [row.hash, row]))
      const current = context.database
        .prepare(`SELECT DISTINCT k.content_hash ${LIVE} AND k.content_hash IN (SELECT value FROM json_each(?))`)
        .all(input.accountId, JSON.stringify([...unique.keys()]))
      const available = new Set(current.map((row) => String(row.content_hash)))
      const selected = [...unique.values()].filter(
        (row) =>
          available.has(row.hash) &&
          !context.database.prepare("SELECT 1 FROM embeddings WHERE model=? AND content_hash=?").get(model, row.hash),
      )
      input.signal?.throwIfAborted()
      saveVectors(context, model, dims, selected)
      input.signal?.throwIfAborted()
      return { saved: selected.length, skipped: rows.length - selected.length }
    })
  },
  async rebuild(input) {
    scope(input)
    const limit = limitOf(input.limit ?? 100, "limit")
    if (input.afterTranscriptId !== undefined) positiveReadInteger(input.afterTranscriptId, "afterTranscriptId")
    // One write over a whole page held the lock 5 to 7 s, past another process's 5 s busy_timeout. So the page is read
    // and cut outside the lock, and each transcript gets its own short write. A transcript's rows never change once
    // saved, so an early cut still matches; one superseded or deleted meanwhile is left alone.
    const { found, prepared, handled, skipped } = read(context.database, () => {
      const found = context.database
        .prepare(
          "SELECT t.id,a.scope,NULL AS project_id,m.started_at FROM meeting_transcripts t JOIN meetings m ON m.id=t.meeting_id JOIN accounts a ON a.id=m.account_id WHERE m.account_id=? AND m.deleted_at IS NULL AND t.deleted_at IS NULL AND t.superseded_at IS NULL AND t.id>?" +
            (input.unsplitOnly
              ? " AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.chunkable_type='meeting_transcript' AND c.chunkable_id=t.id)"
              : "") +
            " ORDER BY t.id LIMIT ?",
        )
        .all(input.accountId, input.afterTranscriptId ?? 0, limit + 1)
      const load = textLoader(context, input)
      const prepared: { row: Record<string, unknown>; text: Loaded }[] = []
      let handled = 0
      let skipped = 0
      for (const row of found.slice(0, limit)) {
        const text = load.tryLoad(Number(row.id))
        if (text === "full") break
        handled++
        if (text === "too-long") skipped++
        else prepared.push({ row, text })
      }
      return { found, prepared, handled, skipped }
    })
    const selected = found.slice(0, handled)
    const live = context.database.prepare(
      "SELECT 1 FROM meeting_transcripts t JOIN meetings m ON m.id=t.meeting_id WHERE t.id=? AND m.account_id=? AND m.deleted_at IS NULL AND t.deleted_at IS NULL AND t.superseded_at IS NULL",
    )
    const release = context.database.prepare(
      "DELETE FROM chunks WHERE chunkable_type='meeting_transcript' AND chunkable_id=? RETURNING content_hash AS hash",
    )
    const insert = context.database.prepare(
      "INSERT INTO chunks (chunkable_type,chunkable_id,position,start_offset,end_offset,content_hash,scope,account_id,project_id,occurred_at,created_at,updated_at) VALUES ('meeting_transcript',?,?,?,?,?,?,?,?,?,?,?)",
    )
    let count = 0
    for (const { row, text } of prepared) {
      input.signal?.throwIfAborted()
      const chunks = cutChunks([{ id: String(row.id), sender: null, text: text.text }], undefined, () =>
        input.signal?.throwIfAborted(),
      )
      count += writeBatch(context.database, () => {
        if (!live.get(Number(row.id), input.accountId)) return 0
        const released = release.all(Number(row.id)).map(({ hash }) => String(hash))
        for (const [index, chunk] of chunks.entries())
          insert.run(
            Number(row.id),
            index,
            chunk.range?.start ?? 0,
            chunk.range?.end ?? text.text.length,
            chunk.hash,
            row.scope == null ? null : String(row.scope),
            input.accountId,
            row.project_id == null ? null : Number(row.project_id),
            row.started_at == null ? null : Number(row.started_at),
            context.now(),
            context.now(),
          )
        // Per transcript, not per page: a page of 1000 would drop tens of thousands of vectors in one write. A passage
        // a later transcript of the page takes over is then embedded again, which is rare and costs only time.
        dropUnusedVectors(context.database, released)
        return chunks.length
      })
    }
    // Looked for outside the lock, and by chunk type first: led by `account_id`, SQLite read every chunk of a mail or
    // messenger account inside the write, 3 to 8 s on each sync of a large store, though it had no meetings at all.
    const orphans = read(context.database, () =>
      context.database
        .prepare(`SELECT id ${ORPHAN}`)
        .all(input.accountId, input.accountId)
        .map(({ id }) => Number(id)),
    )
    for (let at = 0; at < orphans.length; at += ORPHAN_BATCH) {
      input.signal?.throwIfAborted()
      writeBatch(context.database, () => {
        const gone = context.database
          .prepare(
            `DELETE FROM chunks WHERE id IN (SELECT value FROM json_each(?)) AND +chunkable_type='meeting_transcript' AND +account_id=? AND NOT EXISTS (${LIVE_TRANSCRIPT}) RETURNING content_hash AS hash`,
          )
          .all(JSON.stringify(orphans.slice(at, at + ORPHAN_BATCH)), input.accountId, input.accountId)
        dropUnusedVectors(
          context.database,
          gone.map(({ hash }) => String(hash)),
        )
      })
    }
    input.signal?.throwIfAborted()
    const hasMore = found.length > handled
    return {
      transcripts: selected.length - skipped,
      chunks: count,
      ...(skipped ? { skipped } : {}),
      hasMore,
      ...(hasMore ? { nextTranscriptId: Number(selected.at(-1)?.id) } : {}),
    }
  },
  async chunksToEmbed(model, input) {
    scope(input)
    modelOf(model)
    const limit = limitOf(input.limit, "limit")
    if (input.afterHash !== undefined && !/^[a-f0-9]{64}$/.test(input.afterHash))
      throw new CliError("validation_error", "afterHash must be a content hash")
    return read(context.database, () => {
      const rows = context.database
        .prepare(
          `SELECT k.* ${LIVE} AND k.content_hash > ? AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.model=? AND e.content_hash=k.content_hash) GROUP BY k.content_hash ORDER BY k.content_hash LIMIT ?`,
        )
        .all(input.accountId, input.afterHash ?? "", model, limit + 1)
      const load = textLoader(context, input)
      const items: { hash: string; text: string }[] = []
      let handled = 0
      let skipped = 0
      for (const row of rows.slice(0, limit)) {
        const document = load.tryLoad(Number(row.chunkable_id))
        if (document === "full") break
        handled++
        if (document === "too-long") skipped++
        else
          items.push({
            hash: String(row.content_hash),
            text: chunkText(context, input.accountId, row, input, input.signal, document).text,
          })
      }
      input.signal?.throwIfAborted()
      const hasMore = rows.length > handled
      return {
        items,
        hasMore,
        ...(hasMore && handled > 0 ? { nextHash: String(rows[handled - 1]?.content_hash) } : {}),
        ...(skipped ? { skipped } : {}),
      }
    })
  },
  async nearest(model, query, input) {
    scope(input)
    modelOf(model)
    const limit = limitOf(input.limit, "limit"),
      maxChunks = limitOf(input.maxChunks ?? 1000, "maxChunks", 10000)
    if (!query.length || query.length > 65536 || Array.from(query).some((value) => !Number.isFinite(value)))
      throw new CliError("validation_error", "Query vector must have finite dimensions")
    if (input.afterChunkId !== undefined) positiveReadInteger(input.afterChunkId, "afterChunkId")
    return read(context.database, () => {
      const selectedSql = `${LIVE.replace(" WHERE", " JOIN embeddings e ON e.content_hash=k.content_hash AND e.model=? WHERE")} AND k.id>? ORDER BY k.id LIMIT ?`
      const params = [model, input.accountId, input.afterChunkId ?? 0, maxChunks + 1]
      const preflight = context.database
        .prepare(
          `SELECT coalesce(sum(n),0) AS bytes, coalesce(sum(bad),0) AS bad FROM (SELECT length(e.vector) AS n, (e.dims != ? OR length(e.vector) != ?) AS bad ${selectedSql})`,
        )
        .get(query.length, query.length * 4, ...params)
      if (Number(preflight?.bad ?? 0) || Number(preflight?.bytes ?? 0) > 16 * 1024 * 1024)
        throw new CliError("validation_error", "Stored vectors exceed the dimension or 16 MiB scan budget")
      input.signal?.throwIfAborted()
      const rows = context.database
        .prepare(
          `SELECT k.*,e.dims,e.vector ${LIVE.replace(" WHERE", " JOIN embeddings e ON e.content_hash=k.content_hash AND e.model=? WHERE")} AND k.id>? ORDER BY k.id LIMIT ?`,
        )
        .all(model, input.accountId, input.afterChunkId ?? 0, maxChunks + 1)
      const selected = rows.slice(0, maxChunks)
      const load = textLoader(context, input)
      const items = selected
        .map((row) => {
          input.signal?.throwIfAborted()
          if (
            Number(row.dims) !== query.length ||
            !(row.vector instanceof Uint8Array) ||
            row.vector.byteLength !== query.length * 4
          )
            throw new CliError("validation_error", "Stored vector dimensions do not match query")
          const text = chunkText(context, input.accountId, row, input, input.signal, load(Number(row.chunkable_id)))
          const score = dot(query, row.vector)
          if (!Number.isFinite(score))
            throw new CliError("invalid_response", "Stored vector contains non-finite values")
          return {
            meetingId: text.meetingId,
            transcriptId: Number(row.chunkable_id),
            firstPosition: text.firstPosition,
            lastPosition: text.lastPosition,
            hash: String(row.content_hash),
            score,
          }
        })
        .sort((a, b) => b.score - a.score || a.transcriptId - b.transcriptId)
        .slice(0, limit)
      const hasMore = rows.length > maxChunks
      return {
        items,
        ranking: "scanned-candidates" as const,
        scanned: selected.length,
        complete: !hasMore && input.afterChunkId === undefined,
        hasMore,
        ...(hasMore ? { nextChunkId: Number(selected.at(-1)?.id) } : {}),
      }
    })
  },
  async ranked(model, query, input) {
    scope(input)
    modelOf(model)
    const limit = limitOf(input.limit, "limit"),
      maxChunks = limitOf(input.maxChunks ?? 10000, "maxChunks", 100000)
    if (!query.length || query.length > 65536 || Array.from(query).some((value) => !Number.isFinite(value)))
      throw new CliError("validation_error", "Query vector must have finite dimensions")
    const { clauses, params } = meetingSelectionSql(input)
    const columns = `SELECT k.id,k.chunkable_id,k.content_hash,k.start_offset,k.end_offset,e.dims,e.vector FROM chunks k JOIN meeting_transcripts t ON k.chunkable_type='meeting_transcript' AND t.id=k.chunkable_id JOIN meetings m ON m.id=t.meeting_id JOIN embeddings e ON e.content_hash=k.content_hash AND e.model=? WHERE ${clauses.join(" AND ")} AND t.deleted_at IS NULL AND t.superseded_at IS NULL`
    const batch = context.database.prepare(`${columns} AND k.id>? ORDER BY k.id LIMIT ?`)
    const picked = context.database.prepare(`${columns} AND k.id IN (SELECT value FROM json_each(?)) ORDER BY k.id`)
    type Held = { row: Record<string, unknown>; score: number }
    const keep = (best: Held[], row: Record<string, unknown>) => {
      if (
        Number(row.dims) !== query.length ||
        !(row.vector instanceof Uint8Array) ||
        row.vector.byteLength !== query.length * 4
      )
        throw new CliError("validation_error", "Stored vector dimensions do not match query")
      const score = dot(query, row.vector)
      if (!Number.isFinite(score)) throw new CliError("invalid_response", "Stored vector contains non-finite values")
      if (best.length < limit || score > (best.at(-1)?.score ?? Number.NEGATIVE_INFINITY)) {
        const { vector: _, ...kept } = row
        const at = best.findIndex((held) => held.score < score)
        best.splice(at < 0 ? best.length : at, 0, { row: kept, score })
        if (best.length > limit) best.pop()
      }
    }
    // The index reads every vector of the account's meetings, so its answer is the whole selection's: `maxChunks`
    // bounds only the scan, and `scanned` counts the candidates scored by their full vectors.
    const selected = () =>
      Number(
        context.database
          .prepare(
            `SELECT count(*) AS n FROM chunks k JOIN meeting_transcripts t ON k.chunkable_type='meeting_transcript' AND t.id=k.chunkable_id JOIN meetings m ON m.id=t.meeting_id WHERE ${clauses.join(" AND ")} AND t.deleted_at IS NULL AND t.superseded_at IS NULL`,
          )
          .get(...params)?.n ?? 0,
      )
    const all = () => Number(context.database.prepare(`SELECT count(*) AS n ${LIVE}`).get(input.accountId)?.n ?? 0)
    // A meeting, a person or a tag picks few passages of the account's: the index would widen, then scan anyway.
    const asksIndex = clauses.length <= 2 || indexPays(selected(), all(), limit)
    let rescored = 0
    const indexed =
      asksIndex &&
      (await searchVectors(
        context.database,
        model,
        { kind: "meeting_transcript", account: input.accountId },
        query,
        limit,
        (near) => {
          input.signal?.throwIfAborted()
          const hashes = new Map(near.map(({ id, hash }) => [id, hash]))
          const best: Held[] = []
          rescored = 0
          for (const row of picked.all(model, ...params, JSON.stringify([...hashes.keys()])))
            if (hashes.get(Number(row.id)) === row.content_hash) {
              rescored++
              keep(best, row)
            }
          return { results: best, best: best.map(({ row }) => Number(row.id)) }
        },
      ))
    return read(context.database, () => {
      const best: Held[] = indexed || []
      let scanned = indexed ? rescored : 0
      let after = 0
      let complete = true
      while (!indexed) {
        input.signal?.throwIfAborted()
        const take = Math.min(RANK_BATCH, maxChunks - scanned)
        if (take <= 0) {
          complete = !batch.get(model, ...params, after, 1)
          break
        }
        const rows = batch.all(model, ...params, after, take)
        for (const row of rows) keep(best, row)
        scanned += rows.length
        after = Number(rows.at(-1)?.id ?? after)
        if (rows.length < take) break
      }
      const load = textLoader(context, input)
      const meeting = context.database.prepare("SELECT title,started_at FROM meetings WHERE id=?")
      // A search over many long meetings would pass the text budget; it answers the passages that fit, marked incomplete.
      const items = best.flatMap(({ row, score }) => {
        input.signal?.throwIfAborted()
        const document = load.tryLoad(Number(row.chunkable_id))
        if (document === "full" || document === "too-long") {
          complete = false
          return []
        }
        const text = chunkText(context, input.accountId, row, input, input.signal, document)
        const about = meeting.get(text.meetingId)
        return {
          title: about?.title == null ? null : String(about.title),
          startedAt: about?.started_at == null ? null : Number(about.started_at),
          meetingId: text.meetingId,
          transcriptId: Number(row.chunkable_id),
          firstPosition: text.firstPosition,
          lastPosition: text.lastPosition,
          firstRowId: text.firstRowId,
          startMs: text.startMs,
          hash: String(row.content_hash),
          score,
          text: text.text,
        }
      })
      return { items, scanned, complete }
    })
  },
  async status(input) {
    scope(input)
    modelOf(input.model)
    const row = context.database
      .prepare(
        `SELECT count(DISTINCT k.content_hash) AS chunks,count(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM embeddings e WHERE e.model=? AND e.content_hash=k.content_hash) THEN k.content_hash END) AS embedded ${LIVE}`,
      )
      .get(input.model, input.accountId)
    return { chunks: Number(row?.chunks ?? 0), embedded: Number(row?.embedded ?? 0) }
  },
  async anyEmbedded(input) {
    scope(input)
    modelOf(input.model)
    return (
      context.database
        .prepare(
          `SELECT 1 ${LIVE} AND EXISTS (SELECT 1 FROM embeddings e WHERE e.model=? AND e.content_hash=k.content_hash) LIMIT 1`,
        )
        .get(input.accountId, input.model) !== undefined
    )
  },
})
