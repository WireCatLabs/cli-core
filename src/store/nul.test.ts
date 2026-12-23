import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"

const fresh = () => join(mkdtempSync(join(tmpdir(), "nul-")), "m.db")

it("**text is stored without NUL**, which Node 22 reads only up to; every other value comes back as it went in", async () => {
  const database = await openCache(fresh())
  try {
    database.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a)")
    const values = ["café\0tail", "👩‍👩‍👧", "", null, 9_007_199_254_740_991, 0.5, new Uint8Array([1, 0, 2])]
    for (const value of values) database.prepare("INSERT INTO t (a) VALUES (?)").run(value)

    expect(
      database
        .prepare("SELECT a FROM t ORDER BY id")
        .all()
        .map(({ a }) => a),
    ).toEqual(["cafétail", ...values.slice(1)])
    expect(database.prepare("SELECT length(a) AS n, instr(a, char(0)) AS nul FROM t WHERE id = 1").get()).toEqual({
      n: 8,
      nul: 0,
    })
    expect(database.prepare("SELECT id FROM t WHERE a = ?").get("café\0tail")).toEqual({ id: 1 })
  } finally {
    database.close()
  }
})

it("a message with NUL read twice is not taken for an edit", async () => {
  const path = fresh()
  const store = await openStore({ path })
  const message: Message = {
    id: "1",
    chatId: "-1",
    senderId: "7",
    senderName: "Ana",
    timestamp: "2026-09-30T10:00:00.000Z",
    editedAt: null,
    text: "café\0tail",
    outgoing: false,
    attachments: [],
    replyTo: null,
    forwardedFrom: null,
    reactions: null,
  }
  const account = { provider: "chat", account: "1" } as const
  for (let read = 0; read < 2; read++) await store.messages.saveMessages(account, "-1", [message], { via: "history" })
  expect((await store.messages.message(account, "1", { chatId: "-1" }))?.text).toBe("cafétail")
  await store.close()

  const database = await openCache(path)
  expect(database.prepare("SELECT count(*) AS n FROM message_revisions").get()).toEqual({ n: 0 })
  database.close()
})
