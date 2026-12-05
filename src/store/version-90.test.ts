import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { ingest } from "../services/ingest.js"
import { rollBackTo } from "../testing/older-store.js"
import { envelopeOf, SOURCE, upsert } from "../testing/records.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

it("keeps a version 89 store's records, none of them swept until a part lists it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-90-")), "store.db")
  const first = await openStore({ path })
  await ingest(first, envelopeOf([upsert("person", "old", { name: "Old" })]), { account: SOURCE.account })
  await first.close()
  const old = await openCache(path)
  rollBackTo(old, 90)
  expect(old.prepare("SELECT 1 FROM pragma_table_info('records') WHERE name = 'units'").get()).toBe(undefined)
  old.close()

  const store = await openStore({ path })
  handles.push(store)
  const item = { index: 0, record: upsert("person", "new", { name: "New" }), units: ["A"] }
  const receipt = await store.records.run(SOURCE, [item], { complete: { units: ["A"], since: Date.now() } })
  expect(receipt.sweep?.deleted).toBe(0)
  const live = await store.records.list({ ...SOURCE, type: "person", deleted: false, limit: 10 })
  expect(live.items.map((record) => record.externalId).sort()).toEqual(["new", "old"])
})
