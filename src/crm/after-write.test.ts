import { join } from "node:path"
import { afterEach, describe, it } from "vitest"
import { openCache } from "../store/open.js"
import { crmSettingKey, saveCrmSetting } from "../store/sqlite/crm-settings.js"
import { type MessageStore, openStore } from "../store/store.js"
import { type AfterWriteProbe, afterWriteContract, allowedProfile } from "../testing/after-write-contract.js"
import { syncCrm } from "./sync.js"
import { exampleDeal, examplePerson, fakeCrmSource } from "./testing/index.js"
import type { CrmVerb } from "./writer.js"
import {
  type CrmWriteContext,
  closeCrmItem,
  completeCrmActivity,
  createCrmActivity,
  createCrmItem,
  createCrmRecord,
  moveCrmItem,
  removeCrmItem,
  updateCrmItem,
  updateCrmRecord,
} from "./writes.js"

const NOW = Date.UTC(2026, 9, 27, 9)

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})
const storeIn = async (home: string) => {
  const store = await openStore({ path: join(home, "store.db") })
  opened.push(store)
  return store
}
const ask = async () => {}

const CRM = { provider: "example-crm", account: "portal" }
const crmOver = async (probe: AfterWriteProbe) => {
  const verbs = ["create", "update", "move", "close", "delete"]
  const profile = allowedProfile(
    ...["deals", "people"].flatMap((kind) => verbs.map((verb) => `${kind}.${verb}`)),
    "activities.create",
    "activities.close",
  )
  const store = await storeIn(profile.home)
  await store.accounts.saveAccount(CRM, { name: null })
  const settings = await openCache(join(profile.home, "store.db"))
  saveCrmSetting(settings, crmSettingKey(CRM, "activities"), "on", NOW)
  settings.close()
  const source = fakeCrmSource({
    self: "7",
    admin: false,
    ownClients: { person: ["p1"] },
    capabilities: { activities: ["comment", "task"] },
  })
  source.put("deal", exampleDeal("d1", { assignee: "7" }))
  for (const id of ["p1", "p2"]) source.put("person", examplePerson(id))
  await syncCrm(source, store, CRM, { now: NOW })
  const [deal] = (await store.deals.list({ account: CRM, kind: "deal" })).items
  const context: CrmWriteContext = {
    store: probe.asked(store),
    account: CRM,
    ask,
    source: () => probe.asked(source),
    writes: { writer: probe.writer(source), self: "7", ...profile },
  }
  return { ...profile, context, deal: deal?.ref as string }
}
type Crm = Awaited<ReturnType<typeof crmOver>>

type RecordWrite = "create-foreign-person" | "update-own-person" | "update-foreign-person"
const CRM_WRITES: Record<CrmVerb | RecordWrite | "activity" | "activity-done", (c: Crm) => unknown> = {
  create: ({ context }) => createCrmItem(context, "deal", { title: "Example" }),
  update: ({ context, deal }) => updateCrmItem(context, "deal", deal, { title: "New" }),
  move: ({ context, deal }) => moveCrmItem(context, "deal", deal, "Quote sent"),
  close: ({ context, deal }) => closeCrmItem(context, "deal", deal, "won"),
  remove: ({ context, deal }) => removeCrmItem(context, "deal", deal),
  "create-foreign-person": ({ context }) => createCrmRecord(context, "person", { name: "Ana Example" }),
  "update-own-person": ({ context }) => updateCrmRecord(context, "person", "p1", { position: "Buyer" }),
  "update-foreign-person": ({ context }) => updateCrmRecord(context, "person", "p2", { position: "Buyer" }),
  activity: ({ context, deal }) => createCrmActivity(context, "comment", { body: "Example", on: [deal] }),
  "activity-done": async ({ context, deal }) => {
    const { activity } = await createCrmActivity(context, "task", { title: "Example", on: [deal] })
    return completeCrmActivity(context, activity.externalId)
  },
}

describe("CRM writes", () => {
  for (const [write, act] of Object.entries(CRM_WRITES)) {
    const { name, run } = afterWriteContract(write, async (probe) => {
      const crm = await crmOver(probe)
      return { act: async () => act(crm), journal: crm.journal }
    })
    it(name, run)
  }
})
