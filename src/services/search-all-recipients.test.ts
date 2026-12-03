import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"

const MAIL: AccountKey = { provider: "email", account: "igor@example.com" }
const ME = { address: "igor@example.com", name: "Игорь Рябов" }
const ARSENY = { address: "arseny@raketka.example", name: "Арсений Белоусов" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const opened = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-recipients-")), "store.db") })
  live.push(store)
  return store
}

const mail = async (
  store: MessageStore,
  n: number,
  from: typeof ME,
  to: typeof ME,
  body: string,
  outgoing: boolean,
) => {
  const accountId = await store.accounts.saveAccount(MAIL, { name: null })
  const sentAt = Date.parse(`2026-06-0${n}T15:00:00Z`)
  await store.mail.saveThread({
    accountId,
    externalId: `thread-${n}`,
    now: sentAt,
    emails: [
      {
        externalId: `<${n}@example.com>`,
        subject: `Письмо ${n}`,
        from,
        to: [to],
        sentAt,
        receivedAt: sentAt,
        bodyText: body,
        outgoing,
      },
    ],
  })
}

const found = async (store: MessageStore, text: string) =>
  (
    await searchAll(store, MAIL, {
      text,
      limit: 10,
      now: Date.parse("2026-12-01T12:00:00Z"),
      timezone: "UTC",
      env: { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) },
    })
  ).items.map(({ title, text }) => `${title}: ${text}`)

describe("search all, a person's name in the query", () => {
  it("**finds the mail the owner sent to that person**, not only what the person wrote", async () => {
    const store = await opened()
    await mail(store, 1, ME, ARSENY, "Сеня, спасибо, что подтвердили бронь корта в «Ракетке» на 4 июля.", true)
    await mail(store, 2, ARSENY, ME, "Напоминаю: бронь корта в «Ракетке» снимается за сутки.", false)

    const hits = await found(store, "Арсений Белоусов бронь корта Ракетка")

    expect(hits.some((hit) => hit.includes("на 4 июля"))).toBe(true)
    expect(hits.some((hit) => hit.includes("снимается за сутки"))).toBe(true)
  })
})
