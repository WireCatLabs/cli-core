import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import { type AccountKey, openStore } from "./store.js"

const TG: AccountKey = { provider: "telegram", account: "1" }
const NOW = Date.parse("2026-11-29T12:00:00Z")

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const message = (id: string, senderId: string | null, outgoing: boolean) => ({
  ...{ id, chatId: "20", senderId, senderName: null, editedAt: null, outgoing },
  ...{ timestamp: new Date(NOW).toISOString(), text: "synthetic", attachments: [], replyTo: null },
  ...{ forwardedFrom: null, reactions: null },
})

it("moves a version 79 store's one-way private sender to strangers, and back once the owner replies", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-80-")), "store.db")
  const store = await openStore({ path })
  await store.people.savePeople(TG, [
    { id: "1", name: "Me" },
    { id: "20", name: "Una Way" },
  ])
  await store.people.linkToOwner({ provider: "telegram", id: "1" })
  await store.chats.saveChats(TG, [
    { id: "20", title: "Una", kind: "dialog", unreadCount: 0, lastMessageAt: null, participantsCount: 2 },
  ])
  await store.messages.saveMessages(TG, "20", [message("a", "20", false)], { via: "history" })
  await store.close()
  const old = await openCache(path)
  rollBackTo(old, 80)
  old.prepare("UPDATE persons SET kind = 'person' WHERE owner = 0").run()
  old.prepare("UPDATE store_settings SET value = '10' WHERE key = 'people.kind_rules'").run()
  old.close()

  const upgraded = await openStore({ path })
  handles.push(upgraded)
  const una = async () =>
    (await upgraded.people.list({ limit: 10, kind: "all" })).items.find(({ name }) => name === "Una Way")?.kind
  expect(await una()).toBe("stranger")

  await upgraded.messages.saveMessages(TG, "20", [message("b", null, true)], { via: "history" })
  expect(await una()).toBe("person")
})
