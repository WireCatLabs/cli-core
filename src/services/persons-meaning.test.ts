import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TextModel } from "../embeddings/models.js"
import { type MessageStore, openStore } from "../store/store.js"
import { embedBusinessRecords } from "./records-meaning.js"
import { searchAll } from "./search-all.js"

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
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)), meaningFloor: () => 0 }
})

const opened: { close(): unknown }[] = []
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
  for (const one of opened.splice(0)) await one.close()
})

const fixture = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "persons-meaning-")), "store.db")
  let clock = Date.UTC(2026, 10, 20)
  const store: MessageStore = await openStore({ path, now: () => clock++ })
  opened.push(store)
  const people = []
  for (const name of ["cat", "zebra", "dog"]) people.push(await store.people.add({ name }))
  const sql = () => {
    const database = new DatabaseSync(path)
    opened.push(database)
    return database
  }
  return { store, sql, people }
}

const lacking = (database: DatabaseSync) =>
  Number(
    database
      .prepare(
        "SELECT count(*) AS n FROM persons x WHERE x.owner = 0 AND x.name IS NOT NULL AND NOT EXISTS (SELECT 1 " +
          "FROM chunks k JOIN embeddings v ON v.content_hash = k.content_hash " +
          "WHERE k.chunkable_type = 'person' AND k.chunkable_id = x.id)",
      )
      .get()?.n,
  )

describe("people by meaning", () => {
  it("embeds one chunk per person until none lacks a vector, and drops a removed person's chunk", async () => {
    const { store, sql } = await fixture()
    const database = sql()
    expect(lacking(database)).toBe(3)

    expect(await embedBusinessRecords(store, { threads: 1, maxChunks: 2 })).toEqual({
      model: "e5-small",
      embedded: 2,
      left: true,
    })
    expect(await embedBusinessRecords(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 1, left: false })
    expect(lacking(database)).toBe(0)

    const [first] = database.prepare("SELECT id FROM persons WHERE owner = 0 ORDER BY id").all()
    database.prepare("DELETE FROM persons WHERE id = ?").run(Number(first?.id))
    expect(await embedBusinessRecords(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 0, left: false })
    expect(database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'person'").get()?.n).toBe(2)
  })

  it("lets search all find a person by meaning alone, and says words only before anything is embedded", async () => {
    const { store, people } = await fixture()
    const account = { provider: "telegram", account: "500" }

    const before = await searchAll(store, account, { text: "kitten", limit: 10, only: ["people"] })
    expect(before.personLane?.by).toBe("words")
    expect(before.items).toEqual([])

    await embedBusinessRecords(store, { threads: 1 })
    const found = await searchAll(store, account, { text: "kitten", limit: 10, only: ["people"] })
    expect(found.personLane).toEqual({ by: "words and meaning" })
    expect(found.items[0]).toMatchObject({
      kind: "person",
      ref: `person:${people[0]?.uid}`,
      title: "cat",
      foundBy: ["meaning"],
    })
  })
})
