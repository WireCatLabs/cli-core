import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import type { CacheDatabase } from "./driver.js"
import { openCache } from "./open.js"
import { type AccountKey, openStore } from "./store.js"

const OWNER: AccountKey = { provider: "chat", account: "1" }
const MARKER = "zebrafish"

/** Columns a deleted message keeps, and why; every other text column must come out empty. */
const KEPT: Record<string, string> = {
  "messages.external_id": "a later copy meets its tombstone by it",
  "messages.thread_external_id": "an id, and the thread's place",
  "messages.reply_to_external_id": "an id, and the reply chain",
  "messages.sender_chat_external_id": "an id",
  "messages.sender_name": "who wrote it, not what",
  "messages.source": "which read saved it",
  "attachments.attachable_type": "its owner",
  "attachments.kind": "what it was, not what it held",
  "attachments.local_path": "the file saved on disk stays, and this says where",
  "attachments.local_path_folded": "the same path",
}

const message = (over: Partial<Message> = {}): Message => ({
  id: "42",
  chatId: "-1",
  senderId: "7",
  senderName: "Ana",
  timestamp: "2026-09-30T10:00:00.000Z",
  editedAt: null,
  text: `call ${MARKER}@example.com`,
  outgoing: false,
  attachments: [{ kind: "file", name: "a.pdf" }],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
  ...over,
})

const textColumns = (database: CacheDatabase, table: string) =>
  database
    .prepare(`PRAGMA table_info("${table}")`)
    .all()
    .filter(({ type }) => String(type).toLowerCase() === "text")
    .map(({ name }) => String(name))

const holdingMarker = (database: CacheDatabase) =>
  database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")
    .all()
    .flatMap(({ name }) =>
      textColumns(database, String(name))
        .filter((column) =>
          database.prepare(`SELECT 1 FROM "${name}" WHERE "${column}" LIKE '%${MARKER}%' LIMIT 1`).get(),
        )
        .map((column) => `${name}.${column}`),
    )

const chunk = (database: CacheDatabase, type: string, id: number, hash: string) => {
  database
    .prepare(
      `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
         created_at, updated_at) VALUES (?, ?, 0, 0, 9, ?, 1, 0, 0)`,
    )
    .run(type, id, hash)
  database
    .prepare(
      "INSERT INTO embeddings (model, content_hash, dims, vector, created_at, updated_at) VALUES ('m', ?, 2, ?, 0, 0)",
    )
    .run(hash, new Uint8Array(8))
}

const count = (database: CacheDatabase, sql: string) => Number(database.prepare(`SELECT count(*) AS n ${sql}`).get()?.n)

describe("what a deleted message leaves", () => {
  it("**no column of any table still holds its content**, nor a vector made from it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "deleted-")), "m.db")
    const store = await openStore({ path })
    await store.messages.saveMessages(OWNER, "-1", [message()], { via: "history" })
    const database = await openCache(path)
    try {
      for (const table of ["messages", "attachments"]) {
        const columns = textColumns(database, table).filter((column) => !KEPT[`${table}.${column}`])
        for (const column of columns)
          database.exec(`UPDATE ${table} SET "${column}" = '"${MARKER} ${column}"' WHERE id = 1`)
      }
      chunk(database, "message", 1, "own")
      chunk(database, "image", 1, "picture")
      expect(holdingMarker(database)).toContain("mentions.value")

      expect(await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })).toBe(1)

      expect(holdingMarker(database)).toEqual([])
      expect(count(database, "FROM chunks")).toBe(0)
      expect(count(database, "FROM embeddings")).toBe(0)
      expect((await store.messages.search(MARKER, { limit: 5 })).items).toEqual([])
    } finally {
      database.close()
      await store.close()
    }
  })

  it("comes back whole when a later read still has it", async () => {
    let clock = 1_000
    const path = join(mkdtempSync(join(tmpdir(), "deleted-")), "m.db")
    const store = await openStore({ path, now: () => clock })
    const whole = message({
      providerMetadata: { views: 3 },
      replyTo: { id: "41", senderId: "8", senderName: "Bo", text: "asked" } as Message["replyTo"],
    })
    await store.messages.saveMessages(OWNER, "-1", [whole], { via: "history" })
    const before = await store.messages.message(OWNER, "42", { chatId: "-1" })
    clock = 2_000
    await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })
    await store.messages.saveMessages(OWNER, "-1", [whole], { via: "history", seenAt: 3_000 })

    expect(await store.messages.message(OWNER, "42", { chatId: "-1" })).toEqual(before)
    await store.close()
  })
})
