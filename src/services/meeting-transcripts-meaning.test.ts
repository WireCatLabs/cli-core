import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { TextModel } from "../embeddings/models.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import type { AccountKey, MessageStore } from "../store/store.js"
import { recordsFixture } from "../testing/records.js"
import { embedMeetingTranscripts } from "./meeting-transcript-vectors.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the default model's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)) }
})

const handles: { close(): unknown }[] = []
beforeEach(() => {
  const models = mkdtempSync(join(tmpdir(), "models-"))
  vi.stubEnv("WIRECAT_STATE_DIR", models)
  mkdirSync(join(models, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(models, "models", "text", "e5-small"),
  )
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const handle of handles.splice(0)) await handle.close()
})

const meeting = async (store: MessageStore, account: AccountKey, externalId: string, lines: string[]) => {
  const accountId = await store.accounts.saveAccount(account, { name: "Invented" })
  const sample = sampleMeeting()
  await store.meetings.saveMeeting({
    meeting: { ...sample.meeting, accountId, externalId, startedAt: 1000, title: `Invented ${externalId}` },
    transcripts: [
      {
        ...sample.transcripts[0],
        contentHash: JSON.stringify(lines),
        rows: lines.map((text, position) => ({
          ...sample.transcripts[0].rows[0],
          position,
          speakerParticipantPosition: null,
          text,
        })),
      },
    ],
    now: 3000,
  })
}

it("splits and embeds the transcripts of every meeting account, a Zoom import and a phone recorder alike", async () => {
  const { store, sql } = await recordsFixture(handles)
  const zoom = { provider: "zoom", account: "zm-profile:zm" }
  await meeting(store, zoom, "z-1", ["cat dog", "kitten"])
  await meeting(store, zoom, "z-2", ["zebra fish"])
  await meeting(store, { provider: "phone", account: "recorder" }, "p-1", ["dog kitten zebra"])

  const db = sql()
  const counts = () =>
    db
      .prepare(
        `SELECT count(*) AS transcripts,
          sum(NOT EXISTS (SELECT 1 FROM chunks k WHERE k.chunkable_type = 'meeting_transcript' AND k.chunkable_id = t.id))
            AS unsplit,
          (SELECT count(*) FROM chunks k WHERE k.chunkable_type = 'meeting_transcript'
            AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.content_hash = k.content_hash)) AS unembedded,
          (SELECT max(id) FROM chunks) AS lastChunk
        FROM meeting_transcripts t WHERE t.deleted_at IS NULL AND t.superseded_at IS NULL`,
      )
      .get()
  expect(counts()).toMatchObject({ transcripts: 3, unsplit: 3 })

  expect(await embedMeetingTranscripts(store, { threads: 1, maxChunks: 2 })).toEqual({
    model: "e5-small",
    embedded: 2,
    left: true,
  })
  const split = counts()
  expect(split).toMatchObject({ transcripts: 3, unsplit: 0, unembedded: 1 })

  expect(await embedMeetingTranscripts(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 1, left: false })
  expect(counts()).toEqual({ ...split, unembedded: 0 })
  expect(await embedMeetingTranscripts(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 0, left: false })
  expect((counts() as { lastChunk: number }).lastChunk).toBe((split as { lastChunk: number }).lastChunk)
})

it("stops at its deadline with the batches before it saved, and the next run goes on", async () => {
  const { store, sql } = await recordsFixture(handles)
  await meeting(store, { provider: "zoom", account: "zm-profile:zm" }, "z-1", ["cat dog"])
  const passed = { ms: 60_000, endsAt: Date.now() - 1 }
  expect(await embedMeetingTranscripts(store, { threads: 1, deadline: passed })).toMatchObject({
    embedded: 0,
    left: true,
    stopped: "deadline",
    remaining: 1,
  })
  expect(await embedMeetingTranscripts(store, { threads: 1 })).toMatchObject({ embedded: 1, left: false })
  const unembedded = sql()
    .prepare(
      `SELECT count(*) AS n FROM chunks k WHERE k.chunkable_type = 'meeting_transcript'
        AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.content_hash = k.content_hash)`,
    )
    .get()
  expect(unembedded).toEqual({ n: 0 })
})

it("ends a page when many long transcripts pass the read budget together, and the next page goes on", async () => {
  const { store, sql } = await recordsFixture(handles)
  const zoom = { provider: "zoom", account: "zm-profile:zm" }
  const line = `${"invented words of a long call ".repeat(30)}\n`
  for (let index = 0; index < 5; index++)
    await meeting(
      store,
      zoom,
      `long-${index}`,
      Array.from({ length: 1000 }, (_, row) => `${index} ${row} ${line}`),
    )

  expect(await embedMeetingTranscripts(store, { threads: 1, maxChunks: 2 })).toMatchObject({ embedded: 2, left: true })
  expect(
    sql()
      .prepare(
        `SELECT count(*) AS n FROM meeting_transcripts t WHERE NOT EXISTS
          (SELECT 1 FROM chunks k WHERE k.chunkable_type = 'meeting_transcript' AND k.chunkable_id = t.id)`,
      )
      .get(),
  ).toEqual({ n: 0 })
})

it("leaves out a transcript over the read budget on its own, counts it and embeds the rest", async () => {
  const { store } = await recordsFixture(handles)
  const zoom = { provider: "zoom", account: "zm-profile:zm" }
  await meeting(
    store,
    zoom,
    "endless",
    Array.from({ length: 10_001 }, (_, row) => `cue ${row}`),
  )
  await meeting(store, zoom, "short", ["cat dog"])

  expect(await embedMeetingTranscripts(store, { threads: 1 })).toEqual({
    model: "e5-small",
    embedded: 1,
    left: false,
    tooLong: 1,
  })
})
