import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { sampleMeeting } from "../meetings/testing/index.js"
import type { CacheDatabase } from "./driver.js"
import { openCache } from "./open.js"
import { meetingVectorsOver } from "./sqlite/meeting-vectors.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStore } from "./store.js"

const fixture = async (now?: () => number) => {
  const path = join(mkdtempSync(join(tmpdir(), "meeting-vectors-example-")), "store.db")
  const store = await openStore({ path, now })
  const accountId = await store.accounts.saveAccount(
    { provider: "example", account: "alice-example" },
    { name: "Alice Example" },
  )
  const foreignId = await store.accounts.saveAccount(
    { provider: "example", account: "bob-sample" },
    { name: "Bob Sample" },
  )
  const input = sampleMeeting()
  input.meeting.accountId = accountId
  input.transcripts[0].rows[0].text = "Alice Example will review the draft. ".repeat(100)
  const saved = await store.meetings.saveMeeting(input)
  return { store, path, accountId, foreignId, input, saved }
}
describe("meeting transcript vectors", () => {
  it("uses shared model/hash vectors with bounded candidate ranking and excludes corrected history", async () => {
    const { store, accountId, foreignId, input, saved } = await fixture()
    try {
      const rebuilt = await store.meetingVectors.rebuild({ accountId })
      expect(rebuilt.chunks).toBeGreaterThan(1)
      const missing = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 1 })
      expect(missing.hasMore).toBe(true)
      const all = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 100 })
      expect(await store.meetingVectors.anyEmbedded({ accountId, model: "invented-model" })).toBe(false)
      await store.vectors.saveVectors(
        "invented-model",
        2,
        all.items.map((item) => ({ hash: item.hash, vector: new Float32Array([1, 0]) })),
      )
      expect(await store.meetingVectors.status({ accountId, model: "invented-model" })).toEqual({
        chunks: all.items.length,
        embedded: all.items.length,
      })
      expect(await store.meetingVectors.anyEmbedded({ accountId, model: "invented-model" })).toBe(true)
      expect(await store.meetingVectors.anyEmbedded({ accountId: foreignId, model: "invented-model" })).toBe(false)
      const first = await store.meetingVectors.nearest("invented-model", new Float32Array([1, 0]), {
        accountId,
        limit: 10,
        maxChunks: 1,
      })
      expect(first).toMatchObject({ ranking: "scanned-candidates", scanned: 1, complete: false, hasMore: true })
      expect(first.items[0]).toMatchObject({
        meetingId: saved.meeting.id,
        transcriptId: saved.transcripts[0]?.transcript.id,
        firstPosition: 0,
        lastPosition: 0,
        score: 1,
      })
      expect(
        (
          await store.meetingVectors.nearest("invented-model", new Float32Array([1, 0]), {
            accountId: foreignId,
            limit: 10,
          })
        ).items,
      ).toEqual([])
      const next = await store.meetingVectors.nearest("invented-model", new Float32Array([1, 0]), {
        accountId,
        limit: 10,
        afterChunkId: first.nextChunkId,
      })
      expect(next.scanned).toBeGreaterThan(0)
      input.transcripts[0].contentHash = "invented-corrected"
      input.transcripts[0].rows[0].text = "Bob Sample changed the example"
      await store.meetings.saveMeeting(input)
      expect(await store.meetingVectors.status({ accountId, model: "invented-model" })).toEqual({
        chunks: 0,
        embedded: 0,
      })
      await store.meetingVectors.rebuild({ accountId })
      expect((await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })).items).toHaveLength(
        1,
      )
    } finally {
      await store.close()
    }
  })
  it("leaves an oversize transcript unsplit with its chunk set kept and validates scope/cancellation/dimensions", async () => {
    const { store, accountId, path } = await fixture()
    try {
      await store.meetingVectors.rebuild({ accountId })
      const before = await store.meetingVectors.status({ accountId, model: "invented-model" })
      expect(await store.meetingVectors.rebuild({ accountId, maxTextBytes: 1 })).toMatchObject({
        transcripts: 0,
        chunks: 0,
        skipped: 1,
        hasMore: false,
      })
      expect(await store.meetingVectors.status({ accountId, model: "invented-model" })).toEqual(before)
      await expect(store.meetingVectors.rebuild({ accountId, signal: AbortSignal.abort() })).rejects.toBeDefined()
      await expect(
        store.meetingVectors.nearest("", new Float32Array([1]), { accountId, limit: 1 }),
      ).rejects.toMatchObject({ code: "validation_error" })
      const pending = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })
      await store.vectors.saveVectors(
        "invented-model",
        2,
        pending.items.map((item) => ({ hash: item.hash, vector: new Float32Array([1, 0]) })),
      )
      await expect(
        store.meetingVectors.nearest("invented-model", new Float32Array([1]), { accountId, limit: 1 }),
      ).rejects.toMatchObject({ code: "validation_error" })
      const db = await openCache(path)
      try {
        db.prepare("UPDATE meetings SET deleted_at=1 WHERE account_id=?").run(accountId)
      } finally {
        db.close()
      }
      expect(
        (await store.meetingVectors.nearest("invented-model", new Float32Array([1, 0]), { accountId, limit: 1 })).items,
      ).toEqual([])
    } finally {
      await store.close()
    }
  })
  it("splits a page one transcript per write, so another process writes between them and sees whole meetings", async () => {
    const { store, path, accountId, input } = await fixture()
    for (const id of ["invented-2", "invented-3"]) {
      input.meeting.externalId = id
      input.transcripts[0].contentHash = id
      await store.meetings.saveMeeting(input)
    }
    const database = await openCache(path)
    const other = await openCache(path)
    other.exec("PRAGMA busy_timeout = 0; CREATE TABLE probe (n INTEGER)")
    const perTranscript = () =>
      other
        .prepare(
          "SELECT chunkable_id AS id, count(*) AS n FROM chunks WHERE chunkable_type='meeting_transcript' GROUP BY chunkable_id",
        )
        .all()
        .map(({ n }) => Number(n))
    const seen: number[][] = []
    const counted = new WeakSet<object>()
    let inserted = 0
    let largest = 0
    const watched: CacheDatabase = {
      exec(sql) {
        database.exec(sql)
        if (sql === "BEGIN IMMEDIATE") inserted = 0
        if (sql !== "COMMIT") return
        largest = Math.max(largest, inserted)
        other.exec("BEGIN IMMEDIATE; INSERT INTO probe VALUES (1); COMMIT")
        seen.push(perTranscript())
      },
      prepare(sql) {
        const statement = database.prepare(sql)
        if (!sql.startsWith("INSERT INTO chunks") || counted.has(statement)) return statement
        counted.add(statement)
        const run = statement.run.bind(statement)
        return Object.assign(statement, {
          run: (...values: unknown[]) => {
            inserted++
            return run(...(values as Parameters<typeof run>))
          },
        })
      },
      close: () => database.close(),
    }
    try {
      const rebuilt = await meetingVectorsOver({ database: watched, now: () => 1 } as StoreContext).rebuild({
        accountId,
      })
      const each = rebuilt.chunks / 3
      expect(rebuilt).toMatchObject({ transcripts: 3, hasMore: false })
      expect(each).toBeGreaterThan(1)
      expect(largest).toBe(each)
      expect(seen.slice(0, 3)).toEqual([[each], [each, each], [each, each, each]])
      expect(other.prepare("SELECT count(*) AS n FROM probe").get()).toEqual({ n: seen.length })
    } finally {
      database.close()
      other.close()
      await store.close()
    }
  })
})

it("takes no write lock when no transcript is new and no meeting chunk is orphaned", async () => {
  const { store, path, accountId, foreignId } = await fixture()
  const database = await openCache(path)
  database
    .prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO chunks (chunkable_type,chunkable_id,position,start_offset,end_offset,content_hash,account_id,created_at,updated_at) SELECT 'message',i,0,0,1,'invented-hash',?,1,1 FROM n",
    )
    .run(foreignId)
  const writes: string[] = []
  const watched: CacheDatabase = {
    exec(sql) {
      if (sql === "BEGIN IMMEDIATE") writes.push(sql)
      database.exec(sql)
    },
    prepare: (sql) => database.prepare(sql),
    close: () => database.close(),
  }
  try {
    const vectors = meetingVectorsOver({ database: watched, now: () => 1 } as StoreContext)
    expect(await vectors.rebuild({ accountId, unsplitOnly: true })).toMatchObject({ transcripts: 1 })
    writes.length = 0
    for (const id of [accountId, foreignId])
      expect(await vectors.rebuild({ accountId: id, unsplitOnly: true })).toMatchObject({ transcripts: 0, chunks: 0 })
    expect(writes).toEqual([])
  } finally {
    database.close()
    await store.close()
  }
})

it("rolls back model results when cancellation arrives during the write transaction", async () => {
  const controller = new AbortController()
  let cancelOnWrite = false
  const { store, accountId } = await fixture(() => {
    if (cancelOnWrite) controller.abort()
    return 1000
  })
  try {
    await store.meetingVectors.rebuild({ accountId })
    const pending = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })
    cancelOnWrite = true
    await expect(
      store.meetingVectors.saveCurrent(
        "invented-model",
        2,
        pending.items.map(({ hash }) => ({ hash, vector: new Float32Array([1, 0]) })),
        { accountId, signal: controller.signal },
      ),
    ).rejects.toBeDefined()
    expect(await store.meetingVectors.status({ accountId, model: "invented-model" })).toEqual({
      chunks: pending.items.length,
      embedded: 0,
    })
  } finally {
    await store.close()
  }
})

it("pages by the aggregate text budget and rejects stale chunks before exposing mismatched evidence", async () => {
  const { store, accountId, input, path } = await fixture()
  try {
    await store.meetingVectors.rebuild({ accountId })
    const current = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })
    expect(
      await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10, maxTextBytes: 1 }),
    ).toEqual({ items: [], hasMore: false, skipped: current.items.length })
    await expect(
      store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10, afterHash: "bad" }),
    ).rejects.toMatchObject({ code: "validation_error" })
    await expect(store.meetingVectors.rebuild({ accountId: 0 })).rejects.toMatchObject({ code: "validation_error" })
    await expect(store.meetingVectors.rebuild({ accountId, limit: 1001 })).rejects.toMatchObject({
      code: "validation_error",
    })
    await expect(
      store.meetingVectors.nearest("invented-model", new Float32Array([NaN]), { accountId, limit: 1 }),
    ).rejects.toMatchObject({ code: "validation_error" })
    await store.vectors.saveVectors(
      "invented-model",
      2,
      current.items.map((item) => ({ hash: item.hash, vector: new Float32Array([1, 0]) })),
    )
    const db = await openCache(path)
    try {
      db.prepare(
        "UPDATE meeting_transcript_rows SET text='Invented changed text' WHERE meeting_transcript_id IN (SELECT id FROM meeting_transcripts WHERE meeting_id IN (SELECT id FROM meetings WHERE account_id=?))",
      ).run(accountId)
    } finally {
      db.close()
    }
    await expect(
      store.meetingVectors.nearest("invented-model", new Float32Array([1, 0]), { accountId, limit: 1 }),
    ).rejects.toMatchObject({ code: "invalid_response" })
    await store.meetingVectors.rebuild({ accountId })
    expect(
      (await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })).items[0]?.text,
    ).toContain("Invented changed text")
    input.meeting.externalId = "second-invented-occurrence"
    await store.meetings.saveMeeting(input)
    expect(await store.meetingVectors.rebuild({ accountId, maxTextBytes: 100 })).toMatchObject({
      transcripts: 1,
      skipped: 1,
      hasMore: false,
    })
  } finally {
    await store.close()
  }
})

it("ends a page of passages where the next transcript would pass the text budget, and the cursor goes on", async () => {
  const { store, accountId, input, path } = await fixture()
  try {
    input.meeting.externalId = "second-invented-occurrence"
    input.transcripts[0].rows[0].text = "Bob Sample will send the invoice. ".repeat(100)
    await store.meetings.saveMeeting(input)
    await store.meetingVectors.rebuild({ accountId })
    const db = await openCache(path)
    const sizes = db
      .prepare(
        "SELECT sum(coalesce(length(CAST(text AS BLOB)),0) + coalesce(length(CAST(speaker_name AS BLOB)),0) + 3) AS bytes FROM meeting_transcript_rows GROUP BY meeting_transcript_id",
      )
      .all()
      .map((row) => Number(row.bytes))
    db.close()
    const maxTextBytes = Math.max(...sizes)
    const paged: string[] = []
    let pages = 0
    let afterHash: string | undefined
    for (;;) {
      const page = await store.meetingVectors.chunksToEmbed("invented-model", {
        accountId,
        limit: 10,
        maxTextBytes,
        ...(afterHash === undefined ? {} : { afterHash }),
      })
      pages++
      expect(page.items.length).toBeGreaterThan(0)
      paged.push(...page.items.map(({ hash }) => hash))
      if (!page.hasMore) break
      afterHash = page.nextHash
    }
    const all = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })
    expect(pages).toBeGreaterThan(1)
    expect(paged).toEqual(all.items.map(({ hash }) => hash))
  } finally {
    await store.close()
  }
})

it("atomically revalidates parent scope after model work and acknowledges cached, duplicate and inactive hashes", async () => {
  const { store, accountId, foreignId, input } = await fixture()
  try {
    await store.meetingVectors.rebuild({ accountId })
    const pending = await store.meetingVectors.chunksToEmbed("invented-model", { accountId, limit: 10 })
    const vectors = pending.items.map((item) => ({ hash: item.hash, vector: new Float32Array([1, 0]) }))
    expect(await store.meetingVectors.saveCurrent("invented-model", 2, vectors, { accountId: foreignId })).toEqual({
      saved: 0,
      skipped: vectors.length,
    })
    const first = vectors[0]
    if (!first) throw new Error("Missing invented vector")
    expect(await store.meetingVectors.saveCurrent("invented-model", 2, [first, first], { accountId })).toEqual({
      saved: 1,
      skipped: 1,
    })
    expect(await store.meetingVectors.saveCurrent("invented-model", 2, [first], { accountId })).toEqual({
      saved: 0,
      skipped: 1,
    })
    input.transcripts[0].contentHash = "invented-post-model-correction"
    input.transcripts[0].rows[0].text = "Changed during model await"
    await store.meetings.saveMeeting(input)
    expect(await store.meetingVectors.saveCurrent("invented-model", 2, vectors, { accountId })).toEqual({
      saved: 0,
      skipped: vectors.length,
    })
    await expect(store.meetingVectors.saveCurrent("invented-model", 3, [first], { accountId })).rejects.toMatchObject({
      code: "validation_error",
    })
    await expect(
      store.meetingVectors.saveCurrent("invented-model", 2, [{ ...first, vector: new Float32Array([NaN, 0]) }], {
        accountId,
      }),
    ).rejects.toMatchObject({ code: "validation_error" })
  } finally {
    await store.close()
  }
})

it("explicit rebuild reclaims every orphan model while preserving real shared note and document vectors", async () => {
  const { store, accountId, input, saved, path } = await fixture()
  try {
    input.transcripts[0].contentHash = "invented-short-shared"
    input.transcripts[0].rows[0].speakerName = null
    input.transcripts[0].rows[0].text = "Invented shared archived evidence"
    input.transcripts.push({
      ...input.transcripts[0],
      source: "invented-independent-source",
      contentHash: "invented-independent-content",
      rows: [{ ...input.transcripts[0].rows[0], text: "Invented unshared archived evidence" }],
    })
    await store.meetings.saveMeeting(input)
    await store.meetingVectors.rebuild({ accountId })
    const pending = await store.meetingVectors.chunksToEmbed("invented-model-one", { accountId, limit: 100 })
    const shared = pending.items.find(({ text }) => text === "Invented shared archived evidence")
    if (!shared) throw new Error("Missing invented chunk")
    const note = await store.notes.addNote({ text: shared.text })
    const folder = await store.notes.addFolder({ name: "Invented shared archive" })
    await store.notes.saveFileNote({ folderId: folder.id, path: "example.md", title: "", text: shared.text })
    expect((await store.notes.chunksToEmbed("invented-model-one", { limit: 100 })).map(({ hash }) => hash)).toContain(
      shared.hash,
    )
    const models = ["invented-model-one", "invented-model-two"]
    for (const model of models)
      await store.meetingVectors.saveCurrent(
        model,
        2,
        pending.items.map(({ hash }) => ({ hash, vector: new Float32Array([1, 0]) })),
        { accountId },
      )
    input.meeting.externalId = "another-invented-occurrence"
    for (const transcript of input.transcripts)
      transcript.rows[0].text = "Invented live meeting with independent evidence"
    await store.meetings.saveMeeting(input)
    await store.meetingVectors.rebuild({ accountId })
    const db = await openCache(path)
    try {
      db.prepare("UPDATE meetings SET deleted_at=1 WHERE id=?").run(saved.meeting.id)
      expect(await store.meetingVectors.rebuild({ accountId })).toMatchObject({ transcripts: 2 })
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM chunks WHERE chunkable_type='meeting_transcript' AND chunkable_id IN (SELECT id FROM meeting_transcripts WHERE meeting_id=?)",
          )
          .get(saved.meeting.id)?.n,
      ).toBe(0)
      expect(db.prepare("SELECT DISTINCT content_hash FROM embeddings ORDER BY content_hash").all()).toEqual([
        { content_hash: shared.hash },
      ])
      expect(db.prepare("SELECT model FROM embeddings ORDER BY model").all()).toEqual(
        models.map((model) => ({ model })),
      )
      for (const model of models)
        expect(
          (await store.notes.nearest(model, new Float32Array([1, 0]), { limit: 10 })).map(({ note }) => note.id),
        ).toContain(note.id)
    } finally {
      db.close()
    }
  } finally {
    await store.close()
  }
})
