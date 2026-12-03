import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"

it("gives a version 86 file the system events, with the upgrade as its first event and an id of its own", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-87-")), "wirecat.db")
  await (await openStore({ path })).close()
  const old = await openCache(path)
  rollBackTo(old, 87)
  expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'system_events'").all()).toEqual([])
  old.close()

  const store = await openStore({ path, command: "tg" })
  try {
    const page = await store.systemEvents.list()
    expect(page.store).toMatch(/^[0-9a-f]{32}$/)
    expect(page.items).toEqual([
      expect.objectContaining({
        type: "store.migrated",
        tool: "tg",
        level: "notice",
        data: { from: 86, to: expect.any(Number) },
      }),
    ])
  } finally {
    await store.close()
  }
})
