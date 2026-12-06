import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { envelopeOfWhatsapp } from "../domain/imports/whatsapp.js"
import type { TextModel } from "../embeddings/models.js"
import { envelopeOf, recordsFixture, take, upsert } from "../testing/records.js"
import { embedImportedMessages } from "./message-vectors.js"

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
let models = ""
beforeEach(() => {
  models = mkdtempSync(join(tmpdir(), "models-"))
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

const ANNA = "+447700900111"
const sms = (id: string, body: string, at: string) =>
  upsert(
    "message",
    id,
    { kind: "sms", direction: "in", phone: ANNA, body, sent_at: at },
    { relations: [{ role: "counterpart", type: "person", external_id: ANNA }] },
  )

const CHAT = [
  "[20/11/2026, 09:01:00] Marco Silva: cat",
  "[20/11/2026, 09:02:00] Lena Ortiz: dog",
  "[20/11/2026, 09:03:00] Marco Silva: kitten zebra",
].join("\n")

it("chunks and embeds every message imported as SMS or a WhatsApp chat, the rest left for the next run", async () => {
  const { store, sql } = await recordsFixture(handles)
  const phone = await take(
    store,
    envelopeOf(
      [
        upsert("person", ANNA, { name: "Anna", phone: ANNA }),
        sms("s-1", "fish", "2026-11-20T09:00:00Z"),
        sms("s-2", "cat dog", "2026-11-20T10:00:00Z"),
      ],
      { provider: "phone", account: "pixel", batch: "b-1" },
    ),
    { account: "pixel" },
  )
  expect(phone.errors).toEqual([])
  const { envelope } = envelopeOfWhatsapp([{ name: "chat.txt", text: CHAT }], {
    provider: "import",
    account: "whatsapp",
    batchId: "b-1",
    timeZone: "UTC",
    me: "Lena Ortiz",
    dateOrder: "dmy",
  })
  expect((await take(store, envelope, { account: "whatsapp" })).errors).toEqual([])

  const db = sql()
  const counts = () =>
    db
      .prepare(
        `SELECT count(*) AS messages,
          sum(NOT EXISTS (SELECT 1 FROM chunks k WHERE k.chunkable_type = 'message' AND k.chunkable_id = m.id))
            AS unchunked,
          (SELECT count(*) FROM chunks k WHERE k.chunkable_type = 'message'
            AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.content_hash = k.content_hash)) AS unembedded
        FROM messages m WHERE m.deleted_at IS NULL AND trim(m.text) <> ''`,
      )
      .get()
  expect(counts()).toEqual({ messages: 5, unchunked: 5, unembedded: 0 })

  expect(await embedImportedMessages(store, { threads: 1, maxChunks: 3 })).toEqual({
    model: "e5-small",
    embedded: 3,
    left: true,
    remaining: 2,
  })
  expect(counts()).toEqual({ messages: 5, unchunked: 2, unembedded: 0 })

  const done = { model: "e5-small", left: false, remaining: 0 }
  expect(await embedImportedMessages(store, { threads: 1 })).toEqual({ ...done, embedded: 2 })
  expect(counts()).toEqual({ messages: 5, unchunked: 0, unembedded: 0 })
  expect(await embedImportedMessages(store, { threads: 1 })).toEqual({ ...done, embedded: 0 })
})

it("stops looking for messages without a vector at the deadline or a cancel, and says the rest is left uncounted", async () => {
  const { store } = await recordsFixture(handles)
  const phone = await take(
    store,
    envelopeOf(
      [
        upsert("person", ANNA, { name: "Anna", phone: ANNA }),
        sms("s-1", "fish", "2026-11-20T09:00:00Z"),
        sms("s-2", "cat dog", "2026-11-20T10:00:00Z"),
      ],
      { provider: "phone", account: "pixel", batch: "b-1" },
    ),
    { account: "pixel" },
  )
  expect(phone.errors).toEqual([])
  const dropGone = vi.spyOn(store.vectors, "dropGoneMessages")
  const messagesToEmbed = store.vectors.messagesToEmbed.bind(store.vectors)
  const toEmbed = vi.spyOn(store.vectors, "messagesToEmbed")

  const past = { endsAt: Date.now() - 1_000, ms: 1_000, explicit: true as const }
  expect(await embedImportedMessages(store, { threads: 1, deadline: past })).toEqual({
    model: "e5-small",
    embedded: 0,
    left: true,
    stopped: "deadline",
  })
  expect(await embedImportedMessages(store, { threads: 1, signal: AbortSignal.abort() })).toEqual({
    model: "e5-small",
    embedded: 0,
    left: true,
    stopped: "cancelled",
  })
  expect(dropGone).not.toHaveBeenCalled()
  expect(toEmbed).not.toHaveBeenCalled()

  const cancel = new AbortController()
  toEmbed.mockImplementationOnce(async (...args) => {
    cancel.abort()
    return messagesToEmbed(...args)
  })
  expect(await embedImportedMessages(store, { threads: 1, signal: cancel.signal })).toEqual({
    model: "e5-small",
    embedded: 0,
    left: true,
    stopped: "cancelled",
  })
  expect(toEmbed).toHaveBeenCalledTimes(1)

  expect(await embedImportedMessages(store, { threads: 1 })).toEqual({
    model: "e5-small",
    embedded: 2,
    left: false,
    remaining: 0,
  })
})
