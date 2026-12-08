import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { TrackerField, TrackerProjectItem } from "../domain/tracker.js"
import { type MessageStore, openStore } from "../store/store.js"
import { viewOf } from "./cli/views.js"
import { mapTrackerRecord } from "./manifest/map.js"

const account = { provider: "fake-tracker", account: "octo-org" }
const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const storeOf = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "tracker-items-")), "store.db") })
  stores.push(store)
  return store
}

const status: TrackerField = {
  externalId: "f-status",
  name: "Status",
  project: "p1",
  type: "single_select",
  options: [
    { id: "o-todo", name: "Todo" },
    { id: "o-done", name: "Done" },
  ],
}
const estimate: TrackerField = { externalId: "f-estimate", name: "Estimate", project: "p1", type: "number" }
const item = (id: string, values: TrackerProjectItem["values"], project = "p1"): TrackerProjectItem => ({
  externalId: id,
  project,
  title: `Fix login ${id}`,
  contentType: "issue",
  issue: "repo-1#12",
  key: "octo-org/app#12",
  values,
})

describe("project fields and items in the copy", () => {
  it("keeps a project's fields with their options and its items with their values, under the project", async () => {
    const store = await storeOf()
    await store.tracker.save(account, "project", [{ externalId: "p1", name: "Roadmap" }], 1)
    await store.tracker.save(account, "field", [status, estimate], 1)
    await store.tracker.save(account, "item", [item("i1", { "f-status": "o-todo", "f-estimate": 3 })], 1)
    await store.tracker.save(account, "item", [item("i2", {}, "p2")], 1)

    const fields = await store.tracker.list(account, "field", { parent: "p1" })
    expect(fields.items.map((one) => one.record.name).sort()).toEqual(["Estimate", "Status"])
    expect((await store.tracker.get(account, "field", "f-status"))?.record.options).toEqual(status.options)
    const items = await store.tracker.list(account, "item", { parent: "p1" })
    expect(items.items.map((one) => [one.record.title, one.record.values])).toEqual([
      ["Fix login i1", { "f-status": "o-todo", "f-estimate": 3 }],
    ])
  })

  it("replaces an item's values whole, so a value cleared on the tracker leaves the copy", async () => {
    const store = await storeOf()
    await store.tracker.save(account, "item", [item("i1", { "f-status": "o-todo", "f-estimate": 3 })], 1)
    expect(await store.tracker.save(account, "item", [item("i1", { "f-status": "o-done" })], 2)).toBe(1)
    expect((await store.tracker.get(account, "item", "i1"))?.record.values).toEqual({ "f-status": "o-done" })
  })

  it("marks deleted only the items of the project whose list was read", async () => {
    const store = await storeOf()
    await store.tracker.save(account, "item", [item("i1", {}), item("i2", {}), item("i3", {}, "p2")], 1)
    expect(await store.tracker.removeUnlisted(account, "item", ["i1"], 2, 3, { scope: "p1" })).toBe(1)
    expect((await store.tracker.get(account, "item", "i2"))?.deletedAt).toEqual(expect.any(Number))
    expect((await store.tracker.get(account, "item", "i3"))?.deletedAt).toBeNull()
  })

  it("names the tracker's text in a field's and an item's view as untrusted", async () => {
    const store = await storeOf()
    await store.tracker.save(account, "field", [status], 1)
    await store.tracker.save(account, "item", [item("i1", { "f-status": "o-todo" })], 1)
    const field = await store.tracker.get(account, "field", "f-status")
    const one = await store.tracker.get(account, "item", "i1")
    if (!field || !one) throw new Error("not saved")
    expect(viewOf(field)).toMatchObject({ untrusted: expect.arrayContaining(["name", "options.*"]) })
    expect(viewOf(one)).toMatchObject({ untrusted: expect.arrayContaining(["title", "values.*"]) })
  })

  it("reads a field of a type it does not know as other, and refuses a field or an item without its project", () => {
    expect(
      mapTrackerRecord(
        "field",
        { externalId: "id", name: "name", type: "t", project: "p" },
        {
          id: "f1",
          name: "Reviewers",
          t: "reviewers",
          p: "p1",
        },
      ),
    ).toMatchObject({ type: "other" })
    expect(mapTrackerRecord("field", { externalId: "id", name: "name" }, { id: "f1", name: "Status" })).toBeNull()
    expect(mapTrackerRecord("item", { externalId: "id", title: "title" }, { id: "i1", title: "Fix" })).toBeNull()
  })
})
