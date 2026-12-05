import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import type { MeaningLane } from "./messages-discovery.js"
import { searchAll } from "./search-all.js"

const MAIL: AccountKey = { provider: "email", account: "owner@example.com" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const seeded = async (mails: string[], notes: string[]) => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-merge-")), "store.db") })
  live.push(store)
  const accountId = await store.accounts.saveAccount(MAIL, { name: null })
  for (const [n, bodyText] of mails.entries()) {
    const sent = Date.UTC(2026, 0, 5 + n, 9)
    await store.mail.saveThread({
      accountId,
      externalId: `thread-${n}`,
      now: sent,
      emails: [
        {
          externalId: `<${n}@example.com>`,
          subject: `Update ${n}`,
          from: { address: "team@example.com", name: "Team" },
          to: [{ address: "owner@example.com", name: null }],
          sentAt: sent,
          receivedAt: sent,
          bodyText,
        },
      ],
    })
  }
  for (const text of notes) await store.notes.addNote({ text })
  await store.searchIndex.upkeep()
  return store
}

const nearest =
  (mails: number[]): MeaningLane =>
  async () => ({
    model: "e5-small",
    ranked: mails.map((n, rank) => ({
      ...MAIL,
      chatId: `thread-${n}`,
      id: `<${n}@example.com>`,
      score: 0.9 - rank / 100,
    })),
  })

const scored =
  (cosines: [number, number][]): MeaningLane =>
  async () => ({
    model: "e5-small",
    ranked: cosines.map(([n, score]) => ({ ...MAIL, chatId: `thread-${n}`, id: `<${n}@example.com>`, score })),
  })

const search = (store: MessageStore, text: string, lane: MeaningLane) =>
  searchAll(
    store,
    MAIL,
    { text, limit: 10, only: ["mail", "notes"], env: { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) } },
    {},
    undefined,
    lane,
  )

describe("search all's one list of mail and notes", () => {
  it("**gives the page to the hits meaning scored**: mail at its rank 3 to 6 goes ahead of notes it did not", async () => {
    const mails = ["Ana Lee", "Ben Ash", "Cal Moss", "Dee Rook", "Eve Hart", "Tess Ng"].map(
      (name) => `${name}: the team retreat deposit is paid.`,
    )
    const notes = Array.from({ length: 6 }, (_, n) => `Harbour loft, visit ${n + 1}.`)
    const store = await seeded(mails, notes)

    const found = await search(store, "harbour", nearest([0, 1, 2, 3, 4, 5]))

    const kinds = found.items.map(({ kind }) => kind)
    expect(kinds.filter((kind) => kind === "mail")).toHaveLength(6)
    expect(kinds.slice(0, 2).sort()).toEqual(["mail", "note"])
    expect(kinds.slice(2, 7)).toEqual(Array(5).fill("mail"))
  })

  it("keeps a rare word that only words find on the page, above every hit meaning found", async () => {
    const mails = Array.from({ length: 12 }, (_, n) => `Retreat plans, part ${n + 1}.`)
    const store = await seeded([...mails, "The zephyrine contract is signed."], [])

    const found = await search(store, "zephyrine", nearest(mails.map((_, n) => n)))

    expect(found.items[0]).toMatchObject({ kind: "mail", foundBy: ["words"] })
    expect(found.items[0]?.text).toContain("zephyrine")
  })

  it("**keeps a rare word's second hit next to its first**, not behind every hit meaning found", async () => {
    const mails = Array.from({ length: 12 }, (_, n) => `Retreat plans, part ${n + 1}.`)
    const rare = ["The zephyrine contract is signed.", "Zephyrine invoice attached."]
    const store = await seeded([...mails, ...rare], [])

    const found = await search(store, "zephyrine", nearest([12, ...mails.map((_, n) => n)]))

    expect(found.items.slice(0, 2).map(({ foundBy }) => foundBy)).toEqual([["words", "meaning"], ["words"]])
  })

  describe("a hit that holds every word of the query", () => {
    const mails = [
      "Retreat plans, part 1.",
      "Retreat plans, part 2.",
      "Retreat plans, part 3.",
      "The zephyrine contract is signed.",
      "Zephyrine contract invoice attached.",
    ]
    // The first of the two goes ahead as its source's best hit; the second competes on its cosine.
    const second = (items: { text: string }[]) =>
      items.findIndex(({ text }, n) => n > 0 && /zephyrine/i.test(text) && /zephyrine/i.test(items[0]?.text ?? ""))
    const part2 = (items: { text: string }[]) => items.findIndex(({ text }) => text.includes("part 2"))

    it("**goes ahead of a hit only meaning found** when their cosines are close", async () => {
      const store = await seeded(mails, [])
      const lane = scored([
        [0, 0.7],
        [1, 0.69],
        [3, 0.665],
        [4, 0.665],
        [2, 0.5],
      ])

      const found = await search(store, "zephyrine contract", lane)

      expect(second(found.items)).toBe(1)
    })

    it("stays behind a hit meaning found much closer", async () => {
      const store = await seeded(mails, [])
      const lane = scored([
        [0, 0.7],
        [1, 0.69],
        [3, 0.62],
        [4, 0.62],
        [2, 0.5],
      ])

      const found = await search(store, "zephyrine contract", lane)

      expect(second(found.items)).toBeGreaterThan(part2(found.items))
    })

    it("gains nothing in a question, where one word is enough to be found", async () => {
      const store = await seeded(mails, [])
      const lane = scored([
        [0, 0.7],
        [1, 0.69],
        [3, 0.665],
        [4, 0.665],
        [2, 0.5],
      ])

      const found = await search(store, "where is the zephyrine contract?", lane)

      expect(second(found.items)).toBeGreaterThan(part2(found.items))
    })
  })

  it("**cuts every page from the same order**, whatever the offset", async () => {
    const mails = Array.from({ length: 25 }, (_, n) => `Harbour retreat plans, part ${n + 1}.`)
    const notes = Array.from({ length: 8 }, (_, n) => `Harbour loft, visit ${n + 1}.`)
    const store = await seeded(mails, notes)
    const page = async (offset: number, limit: number) =>
      (
        await searchAll(
          store,
          MAIL,
          {
            text: "harbour",
            limit,
            offset,
            only: ["mail", "notes"],
            env: { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) },
          },
          {},
          undefined,
          nearest(mails.map((_, n) => n)),
        )
      ).items.map(({ ref }) => ref)

    const whole = await page(0, 20)

    expect([...(await page(0, 10)), ...(await page(10, 10))]).toEqual(whole)
  })

  it("keeps both hits of a rare word that meaning found neither of on the page", async () => {
    const mails = Array.from({ length: 12 }, (_, n) => `Retreat plans, part ${n + 1}.`)
    const rare = ["The zephyrine contract is signed.", "Zephyrine invoice attached."]
    const store = await seeded([...mails, ...rare], [])

    const found = await search(store, "zephyrine", nearest(mails.map((_, n) => n)))

    expect(found.items.slice(0, 10).filter(({ text }) => /zephyrine/i.test(text))).toHaveLength(2)
  })
})
