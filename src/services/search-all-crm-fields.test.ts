import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { CrmActivity, CrmItem } from "../domain/crm.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"

const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const ME = { provider: "telegram", account: "100" }
const PORTAL = { provider: "example-crm", account: "portal" }
const NOW = Date.UTC(2026, 11, 2)

const item = (externalId: string, title: string, extra: Partial<CrmItem> = {}): CrmItem => ({
  externalId,
  title,
  pipeline: "p1",
  stage: "s1",
  updatedAt: NOW,
  ...extra,
})

const note = (externalId: string, body: string, deal: string): CrmActivity => ({
  externalId,
  kind: "comment",
  subject: "",
  body,
  done: true,
  createdAt: NOW,
  updatedAt: NOW,
  on: [{ kind: "deal", externalId: deal }],
})

const withFields = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "crm-fields-")), "store.db") })
  stores.push(store)
  await store.crm.savePipelines(PORTAL, "deal", [
    {
      externalId: "p1",
      name: "Sales",
      stages: [
        { externalId: "s1", name: "New", position: 1, outcome: "open" },
        { externalId: "s2", name: "Lost", position: 2, outcome: "lost" },
      ],
    },
  ])
  await store.crm.saveItems(PORTAL, "deal", [
    item("d1", "Alpha website", {
      metadata: {
        uf_source: { label: "Lead source", value: "Quarzwerk fair" },
        uf_region: { label: "Region", value: "Northfold", option_id: "17" },
        uf_tags: { label: "Tags", value: ["Velvetline", "Ember"], option_id: ["3", "4"] },
        uf_seats: { label: "Seats", value: 4812 },
      },
    }),
    item("d2", "Beta website", { stage: "s2", status: "lost", closedReason: "Budget moved to Tarnwell" }),
    item("d3", "Gamma website"),
  ])
  await store.crm.saveActivities(PORTAL, [note("a1", "Promised the Kestrelbay mockups", "d3")])
  const refs = Object.fromEntries(
    (await store.deals.list({ account: PORTAL })).items.map((one) => [one.externalId as string, one.ref]),
  )
  return { store, refs }
}

const crm = (store: MessageStore, text: string, extra: Partial<Parameters<typeof searchAll>[2]> = {}) =>
  searchAll(store, ME, { text, limit: 10, only: ["crm"], quick: true, ...extra })

it.each([
  ["quarzwerk", "a text field"],
  ["northfold", "a list field's option"],
  ["velvetline", "one option of a multi-select"],
  ["4812", "a number field"],
])("finds a deal by %s, a word only in %s", async (text) => {
  const { store, refs } = await withFields()
  const found = await crm(store, text)
  expect(found.items.map(({ ref }) => ref)).toEqual([refs.d1])
  expect(found.items[0]?.foundBy).toEqual(["words"])
})

it("never finds a deal by a field's label, which every deal of the CRM carries", async () => {
  const { store } = await withFields()
  expect((await crm(store, '"lead source"')).items).toEqual([])
})

it("finds a lost deal by the reason it was lost", async () => {
  const { store, refs } = await withFields()
  expect((await crm(store, "tarnwell")).items.map(({ ref }) => ref)).toEqual([refs.d2])
})

it("finds a deal by its activity's words, and not when the profile may not read activities", async () => {
  const { store, refs } = await withFields()
  expect((await crm(store, "kestrelbay")).items.map(({ ref }) => ref)).toEqual([refs.d3])
  expect((await crm(store, "kestrelbay", { crmActivities: false })).items).toEqual([])
  expect((await crm(store, "gamma", { crmActivities: false })).items.map(({ ref }) => ref)).toEqual([refs.d3])
})
