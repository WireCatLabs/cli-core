import { zipSync } from "fflate"
import { afterEach, expect, it } from "vitest"
import { ingestGoogleContacts, ingestLinkedin } from "../services/ingest.js"
import { searchAll } from "../services/search-all.js"
import { exportFixture, exportFolder } from "../testing/export-fixtures.js"
import { recordsFixture, type TestStore } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const ME = { provider: "telegram", account: "100" }

const found = async (store: TestStore, text: string, source?: string) => {
  await store.searchIndex.upkeep()
  const options = { text, limit: 10, exact: true, ...(source === undefined ? {} : { source }) }
  return (await searchAll(store, ME, options)).items.map(({ kind, account }) => [kind, account])
}

const names = async (store: TestStore, query: string) =>
  (await store.people.list({ limit: 10, query })).items.map(({ name }) => name)

it.each([
  { provider: "import", account: "linkedin" },
  { provider: "linkedin", account: "urn:li:person:Ab3dE-fg" },
])(
  "imports a LinkedIn archive zip into a $provider account, found by search, the same zip again unchanged",
  async ({ provider, account }) => {
    const { store, sql } = await recordsFixture(handles)
    const folder = exportFolder("linkedin")
    const zip = [
      { name: "linkedin.zip", bytes: zipSync(Object.fromEntries(folder.map((f) => [f.name, f.bytes as Uint8Array]))) },
    ]
    const options = { provider, account, batchId: "li-1" }

    const receipt = await ingestLinkedin(store, zip, options)
    expect(receipt).toMatchObject({ created: 14, refused: 0, waiting: [], unmatched: [], errors: [], notices: [] })
    expect(receipt.relationships).toMatchObject({ added: 2 })
    expect(receipt.export).toHaveLength(5)

    expect(await names(store, "Kovac")).toEqual(["Mira Kovac"])
    expect(await names(store, "Oskar")).toEqual(["Oskar Lund"])
    expect(await names(store, "Noor")).toEqual([])
    const mira = await store.records.get({
      provider,
      account,
      type: "person",
      externalId: "https://linkedin.com/in/mira-kovac-acme",
    })
    expect(await store.people.personOf({ provider: "email", id: "mira@acme-test.org" })).toMatchObject({
      uid: mira?.entity?.slice("person:".length),
    })

    expect(
      sql()
        .prepare(
          "SELECT c.external_id, c.kind, count(m.identity_id) AS members FROM chats c JOIN accounts a ON a.id = c.account_id " +
            "LEFT JOIN chat_members m ON m.chat_id = c.id WHERE a.provider = ? AND a.external_id = ? GROUP BY c.id ORDER BY c.external_id",
        )
        .all(provider, account),
    ).toEqual([
      { external_id: "2-YWJj", kind: "dialog", members: 1 },
      { external_id: "2-Z3Jw", kind: "group", members: 2 },
      { external_id: "2-c3Bu", kind: "dialog", members: 0 },
      { external_id: "invitation:https://linkedin.com/in/lena-ortiz-acme", kind: "dialog", members: 1 },
    ])
    expect(await found(store, "breakwater drawings")).toEqual([["message", account]])
    expect(await found(store, "marina conference")).toEqual([["message", account]])
    expect(await found(store, "lighthouse")).toEqual([["document", account]])
    expect(await found(store, "breakwater drawings", `${provider}:${account}`)).toEqual([["message", account]])
    expect(await found(store, "lighthouse", `${provider}:${account}`)).toEqual([["document", account]])

    expect(await ingestLinkedin(store, zip, options)).toMatchObject({
      created: 0,
      updated: 0,
      unchanged: 14,
      errors: [],
    })
  },
)

it("keeps two byte-identical LinkedIn message rows as two messages of the chat, unchanged on the next sync", async () => {
  const { store, sql } = await recordsFixture(handles)
  const row =
    "c-7,Vera Holm,https://linkedin.com/in/vera-holm-acme,Ann Lee,https://linkedin.com/in/ann-lee-acme,2026-11-21 08:00:00 UTC,ok\n"
  const header = "CONVERSATION ID,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,CONTENT\n"
  const files = [{ name: "messages.csv", text: `${header}${row}${row}` }]
  const options = { provider: "linkedin", account: "urn:li:person:Ab3dE-fg", batchId: "li-1" }
  expect(await ingestLinkedin(store, files, options)).toMatchObject({ created: 4, errors: [] })
  expect(await ingestLinkedin(store, files, { ...options, batchId: "li-2" })).toMatchObject({
    created: 0,
    unchanged: 4,
    errors: [],
  })
  const held = sql()
    .prepare("SELECT count(*) AS n FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.external_id = 'c-7'")
    .get()
  expect(held).toEqual({ n: 2 })
})

it("imports the connections export after 2026-12-20, names and profile pages only", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "linkedin", batchId: "li-1" }
  const receipt = await ingestLinkedin(store, exportFolder("linkedin-2026-12-20"), options)
  expect(receipt).toMatchObject({ created: 3, errors: [] })
  expect(receipt.export.map(({ message }) => message)).toEqual([expect.stringContaining("2026-12-20")])
  expect(await names(store, "Farah")).toEqual(["Ines Farah"])
  expect(await ingestLinkedin(store, exportFolder("linkedin-2026-12-20"), options)).toMatchObject({ unchanged: 3 })
})

it("withdraws the companies of people an export from 2026-12-20 sends again into the same account", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "linkedin", batchId: "li-1" }
  await ingestLinkedin(store, exportFolder("linkedin"), options)
  const later = await ingestLinkedin(store, exportFolder("linkedin-2026-12-20"), { ...options, batchId: "li-2" })
  expect(later).toMatchObject({ updated: 2, unchanged: 1, errors: [] })
  expect(later.relationships).toMatchObject({ withdrawn: 2 })
  expect(await store.people.personOf({ provider: "email", id: "mira@acme-test.org" })).toBeTruthy()
})

it("imports a Google Contacts CSV: people by name and address, the notes found by search, again unchanged", async () => {
  const { store } = await recordsFixture(handles)
  const text = exportFixture("google-contacts.csv")
  const options = { provider: "import", account: "google", batchId: "g-1", region: "es" as const }
  const receipt = await ingestGoogleContacts(store, text, options)
  expect(receipt).toMatchObject({ created: 5, refused: 0, errors: [], notices: [] })
  expect(receipt.relationships).toMatchObject({ added: 2 })
  expect(await names(store, "Ortiz")).toEqual(["Lena Ortiz"])
  const lena = await store.people.personOf({ provider: "email", id: "lena.ortiz@acme-test.org" })
  expect(await store.people.personOf({ provider: "phone", id: "+34612345679" })).toMatchObject({ uid: lena?.uid })
  expect(await found(store, "breakwater")).toEqual([["document", "google"]])
  expect(await ingestGoogleContacts(store, text, options)).toMatchObject({ unchanged: 5, errors: [] })
})
