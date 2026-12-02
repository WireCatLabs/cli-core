import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { providerEntryOf } from "../domain/providers.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchAll, titleWords } from "./search-all.js"

const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const ME = { provider: "telegram", account: "100" }

const withDeals = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "crm-search-")), "store.db") })
  stores.push(store)
  await store.deals.addPipeline({ name: "Продажи", stages: ["Звонок", "КП"], by: "owner" })
  const deal = await store.deals.add({ by: "owner", title: "Сайт для Клиники", stage: "Звонок" })
  const lead = await store.deals.add({ by: "owner", kind: "lead", title: "Клиника на Ленина" })
  await store.deals.add({ by: "owner", title: "Логотип", stage: "КП" })
  return { store, deal, lead }
}

it("a crm provider entry is accepted, with the read commands that open its refs", () => {
  expect(
    providerEntryOf({ name: "example-crm", kind: "crm", opens: { deal: "deals show", lead: "leads show" } }),
  ).toMatchObject({ kind: "crm", opens: { deal: "deals show", lead: "leads show" } })
})

it("finds deals and leads by the start of a word of their title, in any letter case", async () => {
  const { store, deal, lead } = await withDeals()
  const found = await searchAll(store, ME, { text: "КЛИНИК", limit: 10, only: ["crm"] })
  expect(found.searched).toEqual(["crm"])
  expect(found.items.map(({ ref, kind }) => [kind, ref])).toEqual(
    expect.arrayContaining([
      ["deal", deal.ref],
      ["lead", lead.ref],
    ]),
  )
  expect(found.items).toHaveLength(2)
  expect(found.items[0]).toMatchObject({ provider: "crm", account: "internal", foundBy: ["title"] })
  expect(found.accounts).toEqual([{ resource: "crm", provider: "crm", account: "internal" }])
})

it("reads title: as the deal's or lead's title, and only its title", async () => {
  const { store, deal, lead } = await withDeals()
  const found = await searchAll(store, ME, { text: "title:клиник", limit: 10, only: ["crm"] })
  expect(found.items.map(({ ref }) => ref).sort()).toEqual([deal.ref, lead.ref].sort())
  expect(found.items.every(({ foundBy }) => foundBy.includes("title"))).toBe(true)
})

it("needs every word unless the query joins them with OR", async () => {
  const { store } = await withDeals()
  const all = await searchAll(store, ME, { text: "клиник логотип", limit: 10, only: ["crm"] })
  expect(all.items).toEqual([])
  const any = await searchAll(store, ME, { text: "клиник OR логотип", limit: 10, only: ["crm"] })
  expect(any.items).toHaveLength(3)
})

it("leaves a question's function words out, so «что» finds no deal that only says «что»", async () => {
  const { store } = await withDeals()
  const filler = await store.deals.add({ by: "owner", title: "Что мы обещали", stage: "КП" })
  const found = await searchAll(store, ME, { text: "что с логотипом?", limit: 10, only: ["crm"] })
  expect(found.items.map(({ title }) => title)).toEqual(["Логотип"])
  const asked = await searchAll(store, ME, { text: "что мы обещали?", limit: 10, only: ["crm"] })
  expect(asked.items.map(({ ref }) => ref)).toEqual([filler.ref])
})

it("skips deals with the reason when the query names a field a title does not have", async () => {
  const { store } = await withDeals()
  const found = await searchAll(store, ME, { text: "from:anna клиник", limit: 10, only: ["crm"] })
  expect(found.searched).toEqual([])
  expect(found.skipped).toEqual([
    {
      resource: "crm",
      code: "validation_error",
      reason:
        "deals and leads are found by the words of their title, company, contacts, activities and field values only",
    },
  ])
  expect(() => titleWords("клиник title:/x/")).toThrow(/field values only/)
  expect(() => titleWords("NOT клиника")).toThrow(/beside the words a hit must not hold/)
})

it("leaves out deals and leads holding a word after NOT or -, as every other search", async () => {
  const { store, deal } = await withDeals()
  for (const text of ["клиник -ленина", "клиник NOT ленина"]) {
    const found = await searchAll(store, ME, { text, limit: 10, only: ["crm"] })
    expect(found.items.map(({ ref }) => ref)).toEqual([deal.ref])
  }
})

it("reads only the accounts a scope names, so a locked profile never sees the owner's own deals", async () => {
  const { store } = await withDeals()
  const found = await searchAll(store, ME, {
    text: "КЛИНИК",
    limit: 10,
    only: ["crm"],
    scope: { crm: [{ provider: "example-crm", account: "portal" }] },
  })
  expect(found.items).toEqual([])
  expect(found.accounts).toEqual([{ resource: "crm", provider: "example-crm", account: "portal" }])
})

const PORTAL = { provider: "example-crm", account: "portal" }

const synced = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "crm-search-")), "store.db") })
  stores.push(store)
  await store.crm.savePipelines(PORTAL, "deal", [
    { externalId: "p1", name: "Sales", stages: [{ externalId: "s1", name: "New", position: 1, outcome: "open" }] },
  ])
  await store.crm.saveOrganizations(PORTAL, [{ externalId: "c1", name: "ООО «АкваБарьер»" }])
  await store.crm.savePeople(PORTAL, [
    { externalId: "5", name: "Ольга Белоусова", email: "o.belousova@example.test", phone: "+7 916 123-45-67" },
  ])
  const deal = (externalId: string, title: string, extra = {}) => ({
    externalId,
    title,
    pipeline: "p1",
    stage: "s1",
    createdAt: Date.UTC(2026, 9, 1),
    updatedAt: Date.UTC(2026, 9, Number(externalId.slice(1))),
    ...extra,
  })
  await store.crm.saveItems(PORTAL, "deal", [
    deal("d1", "Поставка цемента М500", { organization: "c1", people: [{ externalId: "5", role: "contact" }] }),
    deal("d2", "Forklift repair"),
    deal("d3", "Window replacement at the office"),
    deal("d4", "Монтаж ТП «Вектор»"),
    deal("d5", "Подстанция КТП-630"),
    deal("d6", "Ferrara Design chatbot"),
    deal("d7", "Ferraro Arredamenti configuratore"),
    deal("d8", "Аудит для ФинПоинт"),
  ])
  const refs = Object.fromEntries(
    (await store.deals.list({ account: PORTAL })).items.map((one) => [one.externalId as string, one.ref]),
  )
  const find = async (text: string, extra: Partial<Parameters<typeof searchAll>[2]> = {}) =>
    searchAll(store, ME, { text, limit: 10, only: ["crm"], ...extra })
  const refsOf = async (text: string) => (await find(text)).items.map(({ ref }) => ref)
  return { store, refs, find, refsOf }
}

it("finds another form of a word, Russian or English, and a word it begins", async () => {
  const { refs, refsOf } = await synced()
  expect(await refsOf("поставки цемента")).toEqual([refs.d1])
  expect(await refsOf("цемент")).toEqual([refs.d1])
  expect(await refsOf("repairs")).toEqual([refs.d2])
  expect(await refsOf("windows")).toEqual([refs.d3])
  expect(await refsOf("ктп-630")).toEqual([refs.d5])
})

it("matches a 3+ letter piece inside a name, never a shorter one or a phrase out of order (NEED-167 A)", async () => {
  const { refs, refsOf } = await synced()
  expect(await refsOf("cement")).toEqual([refs.d3])
  expect(await refsOf("ice")).toEqual([refs.d3])
  expect(await refsOf("ic")).toEqual([])
  expect(await refsOf(`"630 ктп"`)).toEqual([])
})

it("matches the start of a word from three letters on, and from one when the word is the whole query", async () => {
  const { refs, refsOf } = await synced()
  expect(await refsOf("мо")).toContain(refs.d4)
  expect(await refsOf("мо цемент")).toEqual([])
  expect(await refsOf("мон")).toEqual([refs.d4])
  expect(await refsOf("монт")).toEqual([refs.d4])
})

it("finds a deal by its company and by its contact's name, e-mail and phone, and says the title did not match", async () => {
  const { refs, find, refsOf } = await synced()
  for (const text of ["АкваБарьер", "Белоусовой", "o.belousova@example.test", "+79161234567", "цемент Ольга"])
    expect(await refsOf(text), text).toEqual([refs.d1])
  expect((await find("АкваБарьер")).items[0]?.foundBy).toEqual(["words"])
  expect((await find("цемент")).items[0]?.foundBy).toEqual(["title"])
})

it("finds a lead with nobody linked by its own person and company, and shows them", async () => {
  const { store, find } = await synced()
  await store.crm.savePipelines(PORTAL, "lead", [
    { externalId: "0", name: "Leads", stages: [{ externalId: "NEW", name: "New", position: 1, outcome: "open" }] },
  ])
  await store.crm.saveItems(PORTAL, "lead", [
    {
      externalId: "l1",
      title: "Заявка с сайта",
      pipeline: "0",
      stage: "NEW",
      contactName: "Иван Петров",
      companyName: "ООО «Ромашка»",
    },
  ])
  const {
    items: [lead],
  } = await store.deals.list({ kind: "lead", account: PORTAL })
  expect(lead).toMatchObject({ contactName: "Иван Петров", companyName: "ООО «Ромашка»", organization: null })
  expect((await find("Петрова")).items).toMatchObject([{ ref: lead?.ref, foundBy: ["words"] }])
  expect((await find("Ромашка")).items).toMatchObject([{ ref: lead?.ref }])
  expect((await find("Петров Ромашка заявка")).items).toMatchObject([{ ref: lead?.ref }])
})

it("never finds a CRM copy by what another account holds of the same person", async () => {
  const { store, refs, refsOf } = await synced()
  const other = { provider: PORTAL.provider, account: "other-portal" }
  await store.crm.savePeople(other, [
    { externalId: "9", name: "Olga B", email: "o.belousova@example.test", phone: "+34 600 111 222" },
  ])
  const person = async (account: typeof PORTAL, id: string) =>
    (await store.people.personOf({ provider: PORTAL.provider, id: `${account.account}/contact/${id}` }))?.uid
  expect(await person(other, "9")).toBe(await person(PORTAL, "5"))
  expect(await refsOf("+34600111222")).toEqual([])
  expect(await refsOf("+79161234567")).toEqual([refs.d1])
})

it("ranks by the words matched when the query uses OR", async () => {
  const { refs, refsOf } = await synced()
  expect(await refsOf("repair OR window OR office")).toEqual([refs.d3, refs.d2])
})

it("corrects a misspelt word only when nothing matched, and says so", async () => {
  const { refs, find } = await synced()
  const found = await find("поствка цемента")
  expect(found.items.map(({ ref }) => ref)).toEqual([refs.d1])
  expect(found.items[0]).toMatchObject({ match: "corrected", corrections: [{ from: "поствка", to: ["поставка"] }] })
  expect((await find("поствка цемента", { exact: true })).items).toEqual([])
  expect((await find("цемента")).items[0]?.match).toBeUndefined()
})

it("lists a name one letter off the one that matched after it, as a correction, so a near-duplicate hides nothing", async () => {
  const { refs, find } = await synced()
  const found = await find("Ferrara")
  expect(found.items.map(({ ref }) => ref)).toEqual([refs.d6, refs.d7])
  expect(found.items[0]?.match).toBeUndefined()
  expect(found.items[1]).toMatchObject({ match: "corrected", corrections: [{ from: "ferrara", to: ["ferraro"] }] })
  expect((await find("Ferrara", { exact: true })).items.map(({ ref }) => ref)).toEqual([refs.d6])
  expect((await find("ТП")).items.every(({ match }) => match === undefined)).toBe(true)
})

it("finds a Latin name typed in Cyrillic, and says what it read it as", async () => {
  const { refs, find } = await synced()
  const found = await find("феррара")
  expect(found.items.map(({ ref }) => ref)).toEqual([refs.d6])
  expect(found.items[0]).toMatchObject({ match: "corrected", corrections: [{ from: "феррара", to: ["ferrara"] }] })
  expect((await find("ферраро")).items.map(({ ref }) => ref)).toEqual([refs.d7])
})

it("finds a Cyrillic name typed in Latin, and says what it read it as", async () => {
  const { refs, find } = await synced()
  const found = await find("finpoint")
  expect(found.items.map(({ ref }) => ref)).toEqual([refs.d8])
  expect(found.items[0]).toMatchObject({ match: "corrected", corrections: [{ from: "finpoint", to: ["финпоинт"] }] })
  expect((await find("finpoynt")).items.map(({ ref }) => ref)).toEqual([refs.d8])
  expect((await find("Ferarro")).items.map(({ ref }) => ref)).toEqual([refs.d7])
})

it("refuses a filter by stage, naming the list that filters by it, instead of finding nothing", async () => {
  const { find } = await synced()
  await expect(find("stage:won")).rejects.toMatchObject({
    details: { reason: "query.unknown-field" },
    message: expect.stringContaining("deals list stage:"),
  })
})
