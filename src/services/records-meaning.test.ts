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
  for (const one of opened.splice(0)) await one.close()
})

const fixture = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "records-meaning-")), "store.db")
  let clock = Date.UTC(2026, 10, 20)
  const store: MessageStore = await openStore({ path, now: () => clock++ })
  opened.push(store)
  const project = await store.knowledge.addProject({ name: "Zoo", key: "ZOO", scope: "work" })
  for (const title of ["cat", "zebra"])
    await store.tasks.create({ project: project.ref, title, type: "chore", description: title }, "owner")
  const wallet = await store.wallets.add({ by: "owner", name: "fish", currency: "EUR" })
  for (const [description, day] of [
    ["cat", "2026-11-01"],
    ["zebra", "2026-11-02"],
  ] as const)
    await store.transactions.add({
      by: "owner",
      wallet: wallet.ref,
      direction: "out",
      amount: "12.50",
      statementDate: day,
      description,
    })
  for (const reference of ["cat", "zebra"])
    await store.finance.addPayment({
      by: "owner",
      direction: "in",
      amount: "40.00",
      currency: "EUR",
      date: "2026-11-03",
      reference,
    })
  const sql = () => {
    const database = new DatabaseSync(path)
    opened.push(database)
    return database
  }
  return { store, sql }
}

const LACKING =
  "SELECT count(*) AS n FROM %TABLE% x WHERE x.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM chunks k " +
  "JOIN embeddings v ON v.content_hash = k.content_hash WHERE k.chunkable_type = ? AND k.chunkable_id = x.id)"

const lacking = (database: DatabaseSync) =>
  Object.fromEntries(
    [
      ["payments", "payment"],
      ["financial_transactions", "financial_transaction"],
      ["tasks", "task"],
    ].map(([table, type]) => [
      table,
      Number(database.prepare(LACKING.replace("%TABLE%", table as string)).get(type as string)?.n),
    ]),
  )

describe("payments, statement lines and tasks by meaning", () => {
  it("embeds one chunk per record in bounded runs until none lacks a vector", async () => {
    const { store, sql } = await fixture()

    expect(await embedBusinessRecords(store, { threads: 1, maxChunks: 4 })).toEqual({
      model: "e5-small",
      embedded: 4,
      left: true,
    })
    expect(await embedBusinessRecords(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 2, left: false })
    expect(lacking(sql())).toEqual({ payments: 0, financial_transactions: 0, tasks: 0 })
    expect(await embedBusinessRecords(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 0, left: false })
  })

  it("cuts a changed task again and drops a deleted one's chunk", async () => {
    const { store, sql } = await fixture()
    await embedBusinessRecords(store, { threads: 1 })
    const database = sql()
    const [first] = database.prepare("SELECT id FROM tasks ORDER BY id").all()
    database.prepare("UPDATE tasks SET deleted_at = 1 WHERE id = ?").run(Number(first?.id))

    expect(await embedBusinessRecords(store, { threads: 1 })).toEqual({ model: "e5-small", embedded: 0, left: false })
    expect(
      database
        .prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'task' AND chunkable_id = ?")
        .get(Number(first?.id))?.n,
    ).toBe(0)
  })

  it("lets search all find a task, a payment and a statement line by meaning alone", async () => {
    const { store } = await fixture()
    await embedBusinessRecords(store, { threads: 1 })

    const found = await searchAll(
      store,
      { provider: "telegram", account: "500" },
      { text: "kitten", limit: 10, only: ["business", "tasks"] },
    )

    expect(found.business).toEqual({ by: "words and meaning" })
    expect(found.taskLane).toEqual({ by: "words and meaning" })
    const best = (kind: string) => found.items.find((item) => item.kind === kind)
    expect(best("task")).toMatchObject({ title: "cat", foundBy: ["meaning"] })
    expect(best("payment")).toMatchObject({ foundBy: ["meaning"] })
    expect(best("payment")?.text).toContain("cat")
    expect(best("transaction")).toMatchObject({ foundBy: ["meaning"] })
    expect(best("transaction")?.text).toContain("cat")
  })

  it("searches words only before anything is embedded, and says why", async () => {
    const { store } = await fixture()

    const found = await searchAll(
      store,
      { provider: "telegram", account: "500" },
      { text: "zebra", limit: 10, only: ["business", "tasks"] },
    )

    expect(found.business?.by).toBe("words")
    expect(found.business?.meaningSkipped).toMatch(/no payment or transaction has vectors/)
    expect(found.items.map(({ kind }) => kind).toSorted()).toEqual(["payment", "task", "transaction"])
  })
})
