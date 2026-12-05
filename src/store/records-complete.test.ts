import { afterEach, describe, expect, it } from "vitest"
import { type LinkedinSnapshotPage, linkedinSnapshotFiles } from "../domain/imports/linkedin.js"
import { ingest, ingestLinkedin } from "../services/ingest.js"
import { envelopeOf, recordsFixture, SOURCE, upsert } from "../testing/records.js"
import type { CompleteRun, RunItem } from "./index.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const range = (count: number, prefix = "p") => Array.from({ length: count }, (_, at) => `${prefix}${at + 1}`)

/** `"a@A+B"`: person a, listed by the parts A and B. */
const itemsOf = (entries: string[]): RunItem[] =>
  entries.map((entry, index) => {
    const [id = "", units = ""] = entry.split("@")
    return { index, record: upsert("person", id, { name: `Person ${id}` }), units: units.split("+").filter(Boolean) }
  })
const listedBy = (unit: string, ids: string[]) => ids.map((id) => `${id}@${unit}`)

const fixture = async () => {
  const { store, now, sql } = await recordsFixture(handles)
  const run = (
    entries: string[],
    complete: Partial<CompleteRun> & { units: string[] },
    { dryRun = false, chunk = 1000 } = {},
  ) => store.records.run(SOURCE, itemsOf(entries), { dryRun, chunk, complete: { since: now(), ...complete } })
  const live = async () =>
    (await store.records.list({ ...SOURCE, type: "person", deleted: false, limit: 500 })).items
      .map((record) => record.externalId)
      .sort()
  return { store, now, sql, run, live }
}

describe("a complete import", () => {
  it("deletes a record no part lists anymore, once, and a second import changes nothing", async () => {
    const { store, run, live } = await fixture()
    await run(listedBy("A", ["a", "b", "c"]), { units: ["A"] })

    const second = await run(listedBy("A", ["a", "b"]), { units: ["A"] })
    expect(second).toMatchObject({ unchanged: 2, deleted: 1 })
    expect(second.sweep).toEqual({
      deleted: 1,
      units: [{ unit: "A", stored: 3, listed: 2, unlisted: 1, deleted: 1 }],
    })
    expect(second.flagged.map(({ key }) => key)).toEqual(["unlisted:person:c"])
    expect(await store.records.get({ ...SOURCE, type: "person", externalId: "c" })).toMatchObject({
      deletedAt: expect.any(String),
    })

    const again = await run(listedBy("A", ["a", "b"]), { units: ["A"] })
    expect(again).toMatchObject({ unchanged: 2, deleted: 0, sweep: { deleted: 0 } })
    expect(await live()).toEqual(["a", "b"])
  })

  it("deletes nothing a part it did not read listed", async () => {
    const { run, live } = await fixture()
    await run([...listedBy("A", ["a1", "a2"]), ...listedBy("B", ["b1", "b2"]), "ab@A+B"], { units: ["A", "B"] })

    const receipt = await run(listedBy("A", ["a1"]), { units: ["A"] })
    expect(await live()).toEqual(["a1", "ab", "b1", "b2"])
    expect(receipt.sweep?.units).toEqual([{ unit: "A", stored: 3, listed: 1, unlisted: 2, deleted: 1 }])
  })

  it("keeps a record another part still lists, and deletes it once neither does", async () => {
    const { run, live } = await fixture()
    await run(["ab@A+B", "a@A", "b@B"], { units: ["A", "B"] })

    await run(["ab@B", "a@A", "b@B"], { units: ["A", "B"] })
    expect(await live()).toEqual(["a", "ab", "b"])

    const gone = await run(["a@A", "b@B"], { units: ["A", "B"] })
    expect(gone.sweep?.units.map(({ unit, deleted }) => [unit, deleted])).toEqual([
      ["A", 0],
      ["B", 1],
    ])
    expect(await live()).toEqual(["a", "b"])
  })

  it("remembers a part it did not read until a run reads it", async () => {
    const { run, live } = await fixture()
    await run(["ab@A+B"], { units: ["A", "B"] })

    await run(["ab@B"], { units: ["B"] })
    await run(["other@B"], { units: ["B"] })
    expect(await live()).toEqual(["ab", "other"])

    await run(["x@A", "other@B"], { units: ["A", "B"] })
    expect(await live()).toEqual(["other", "x"])
  })

  it("does not bring a deleted record back until a part lists it again", async () => {
    const { store, run, live } = await fixture()
    await run(listedBy("A", ["a", "b"]), { units: ["A"] })
    await run(listedBy("A", ["a"]), { units: ["A"] })

    await run(listedBy("A", ["a"]), { units: ["A"] })
    await store.records.run(SOURCE, itemsOf(["a@A"]), {})
    expect(await live()).toEqual(["a"])

    expect(await run(listedBy("A", ["a", "b"]), { units: ["A"] })).toMatchObject({ updated: 1, deleted: 0 })
    expect(await live()).toEqual(["a", "b"])
    expect(await run(listedBy("A", ["a"]), { units: ["A"] })).toMatchObject({ deleted: 1 })
  })

  it("never deletes a record no part ever listed", async () => {
    const { store, run, live } = await fixture()
    await ingest(store, envelopeOf([upsert("person", "plain", { name: "Plain" })]), { account: SOURCE.account })
    await run(listedBy("A", ["a"]), { units: ["A"] })

    await run(listedBy("A", ["b"]), { units: ["A"] })
    expect(await live()).toEqual(["b", "plain"])
  })

  it("keeps the fields, the fingerprint and the time of a record a new part lists", async () => {
    const { run, sql } = await fixture()
    await run(["a@A"], { units: ["A"] })
    const before = sql().prepare("SELECT fingerprint, updated_at FROM records").get()

    expect(await run(["a@A+B"], { units: ["A", "B"] })).toMatchObject({ unchanged: 1 })
    expect(sql().prepare("SELECT fingerprint, updated_at, units FROM records").get()).toEqual({
      ...before,
      units: '["A","B"]',
    })
  })

  it("leaves alone what another import wrote after the source was read", async () => {
    const { store, now, run, live } = await fixture()
    await run(listedBy("A", ["a", "b"]), { units: ["A"] })

    const since = now()
    await store.records.run(
      SOURCE,
      [{ index: 0, record: upsert("person", "b", { name: "Renamed" }), units: ["A"] }],
      {},
    )
    await run(listedBy("A", ["a"]), { units: ["A"], since })
    expect(await live()).toEqual(["a", "b"])
  })

  it("a dry run reports what it would delete and writes nothing", async () => {
    const { run, live } = await fixture()
    await run(listedBy("A", ["a", "b", "c"]), { units: ["A"] })

    expect(await run(listedBy("A", ["a"]), { units: ["A"] }, { dryRun: true })).toMatchObject({
      deleted: 2,
      sweep: { deleted: 2 },
    })
    expect(await live()).toEqual(["a", "b", "c"])
  })

  it("deletes across chunks, past an envelope key that reads like the sweep's own", async () => {
    const { store, now, live } = await fixture()
    await store.records.run(SOURCE, itemsOf(listedBy("A", range(9))), { complete: { units: ["A"], since: now() } })

    const items = itemsOf(["p1@A"]).map((item) => ({ ...item, record: { ...item.record, key: "unlisted:person:p2" } }))
    await store.records.run(SOURCE, items, { chunk: 3, complete: { units: ["A"], since: now(), allowDeletions: 8 } })
    expect(await live()).toEqual(["p1"])
  })

  it.each([{ allowDeletions: Number.NaN }, { since: Number.NaN }, { units: [""] }])(
    "refuses a value that is none before a write: %o",
    async (wrong) => {
      const { run, live } = await fixture()
      await run(listedBy("A", ["a", "b"]), { units: ["A"] })

      await expect(run(["new@A"], { units: ["A"], ...wrong })).rejects.toMatchObject({ code: "validation_error" })
      expect(await live()).toEqual(["a", "b"])
    },
  )
})

describe("a complete import holds a part", () => {
  it("that would drop most of ten or more, while another part's record goes, until allowDeletions covers it", async () => {
    const { run, live } = await fixture()
    await run([...listedBy("A", range(10, "a")), ...listedBy("B", range(3, "b"))], { units: ["A", "B"] })

    const held = await run([...listedBy("A", range(4, "a")), ...listedBy("B", range(2, "b"))], { units: ["A", "B"] })
    expect(held.sweep?.units).toEqual([
      expect.objectContaining({
        unit: "A",
        unlisted: 6,
        deleted: 0,
        held: expect.stringContaining("--allow-deletions 6"),
      }),
      { unit: "B", stored: 3, listed: 2, unlisted: 1, deleted: 1 },
    ])
    expect(await live()).toHaveLength(12)

    const through = await run(listedBy("A", range(4, "a")), { units: ["A"], allowDeletions: 6 })
    expect(through.sweep?.units[0]).toMatchObject({ unit: "A", deleted: 6 })
    expect(through.sweep?.units[0]?.held).toBeUndefined()
  })

  it("not for a small share", async () => {
    const { run } = await fixture()
    await run(listedBy("A", range(10)), { units: ["A"] })

    expect((await run(listedBy("A", range(6)), { units: ["A"] })).sweep?.deleted).toBe(4)
  })

  it("that listed nothing, even of a few", async () => {
    const { run, live } = await fixture()
    await run([...listedBy("A", ["a1", "a2"]), "b@B"], { units: ["A", "B"] })

    const held = await run(["b@B"], { units: ["A", "B"] })
    expect(held.sweep?.units[0]).toMatchObject({ unit: "A", listed: 0, unlisted: 2, held: expect.any(String) })
    expect(await live()).toEqual(["a1", "a2", "b"])
    await run(["b@B"], { units: ["A", "B"], allowDeletions: 2 })
    expect(await live()).toEqual(["b"])
  })

  it("when every record is replaced, by new ones or by ones deleted before", async () => {
    const { run, live } = await fixture()
    await run(listedBy("A", range(50)), { units: ["A"] })

    await run(listedBy("A", range(50, "q")), { units: ["A"] })
    expect(await live()).toHaveLength(100)

    await run(listedBy("A", range(50, "q")), { units: ["A"], allowDeletions: 50 })
    expect(await live()).toHaveLength(50)
    await run(listedBy("A", range(50)), { units: ["A"] })
    expect(await live()).toHaveLength(100)
  })

  it("with rows that could not be read, until allowDeletions covers it", async () => {
    const { run, live } = await fixture()
    await run(listedBy("A", ["a1", "a2", "a3"]), { units: ["A"] })

    const receipt = await run(["a1@A"], { units: [], unread: ["A"], allowDeletions: 1 })
    expect(receipt.sweep?.units[0]?.held).toContain("could not be read")
    expect(await live()).toEqual(["a1", "a2", "a3"])
    await run(["a1@A"], { units: [], unread: ["A"], allowDeletions: 2 })
    expect(await live()).toEqual(["a1"])
  })
})

describe("a complete import never deletes a record it took but could not write", () => {
  it("refused before the store, though the part that listed it before dropped it", async () => {
    const { store, now, live } = await fixture()
    await store.records.run(SOURCE, itemsOf(["r@B", "b@B", "a@A"]), { complete: { units: ["A", "B"], since: now() } })

    const broken: RunItem = {
      ...(itemsOf(["r@A"])[0] as RunItem),
      index: 2,
      errors: [{ pointer: "/records/2", code: "record.invalid", message: "not a record" }],
    }
    const receipt = await store.records.run(SOURCE, [...itemsOf(["a@A", "b@B"]), broken], {
      complete: { units: ["A", "B"], since: now() },
    })
    expect(receipt).toMatchObject({ refused: 1, deleted: 0, sweep: { deleted: 0 } })
    expect(await live()).toEqual(["a", "b", "r"])
  })

  it("refused by the store, and reports only what it deleted", async () => {
    const { store, now, live } = await fixture()
    const at = (revision: number): RunItem => ({
      index: 0,
      record: upsert("person", "r", { name: "R" }, { revision }),
      units: ["A"],
    })
    await store.records.run(SOURCE, [at(5), ...itemsOf(["a@A"])], { complete: { units: ["A"], since: now() } })

    const receipt = await store.records.run(SOURCE, [at(1), ...itemsOf(["b@A"])], {
      complete: { units: ["A"], since: now() },
    })
    expect(receipt).toMatchObject({ refused: 1, deleted: 1, sweep: { deleted: 1 } })
    expect(await live()).toEqual(["b", "r"])
  })

  it("refused for a key another record of the run holds", async () => {
    const { store, now, live } = await fixture()
    await store.records.run(SOURCE, itemsOf(["r@B", "b@B", "a@A"]), { complete: { units: ["A", "B"], since: now() } })

    const [b, r] = itemsOf(["b@B", "r@A"]).map((item) => ({ ...item, record: { ...item.record, key: "k" } }))
    const receipt = await store.records.run(SOURCE, [...itemsOf(["a@A"]), b as RunItem, r as RunItem], {
      complete: { units: ["A", "B"], since: now() },
    })
    expect(receipt).toMatchObject({ refused: 1, deleted: 0 })
    expect(await live()).toEqual(["a", "b", "r"])
  })

  it("listed by a caller that named no part", async () => {
    const { store, now, live } = await fixture()
    await store.records.run(SOURCE, itemsOf(["a@A", "b@A"]), { complete: { units: ["A"], since: now() } })

    await store.records.run(SOURCE, itemsOf(["a@A", "b"]), { complete: { units: ["A"], since: now() } })
    expect(await live()).toEqual(["a", "b"])
  })
})

describe("a complete LinkedIn snapshot", () => {
  const PROVIDER = { provider: "linkedin", account: "member-test" }
  const page = (slug: string) => `https://www.linkedin.com/in/${slug}`
  const OWNER = page("owner-test")
  const snapshot = ({ connections = 40, inbox = 40, invitations = 15 } = {}): LinkedinSnapshotPage[] => [
    { snapshotDomain: "PROFILE", snapshotData: [{ "First Name": "Olga", "Last Name": "Owner" }] },
    {
      snapshotDomain: "CONNECTIONS",
      snapshotData: range(connections, "c").map((id) => ({
        "First Name": "Conn",
        "Last Name": id,
        URL: page(id),
        Company: `Company ${id}`,
        Position: "Engineer",
        "Connected On": "01 Dec 2026",
      })),
    },
    {
      snapshotDomain: "INBOX",
      snapshotData: [
        ...range(inbox, "m").map((id) => ({
          "CONVERSATION ID": `thread-${id}`,
          FROM: `Sender ${id}`,
          "SENDER PROFILE URL": page(id),
          TO: "Olga Owner",
          "RECIPIENT PROFILE URLS": OWNER,
          DATE: "2026-11-21 08:00:00 UTC",
          CONTENT: `Hello from ${id}`,
        })),
        // The owner's own message names the owner when no invitation does.
        {
          "CONVERSATION ID": "thread-own",
          FROM: "Olga Owner",
          "SENDER PROFILE URL": OWNER,
          TO: "Conn c1",
          "RECIPIENT PROFILE URLS": page("c1"),
          DATE: "2026-11-22 08:00:00 UTC",
          CONTENT: "Hello, c1",
        },
      ],
    },
    {
      snapshotDomain: "INVITATIONS",
      snapshotData: range(invitations, "i").map((id) => ({
        From: `Inviter ${id}`,
        To: "Olga Owner",
        "Sent At": "11/20/26, 9:00 AM",
        Message: `Let us connect, ${id}`,
        Direction: "INCOMING",
        inviterProfileUrl: page(id),
        inviteeProfileUrl: OWNER,
      })),
    },
  ]
  const linkedin = async () => {
    const { store, now } = await recordsFixture(handles)
    const sync = (pages: LinkedinSnapshotPage[], complete = {}) =>
      ingestLinkedin(store, linkedinSnapshotFiles(pages), {
        ...PROVIDER,
        batchId: "snapshot-1",
        complete: { since: now(), ...complete },
      })
    const count = async (type: string) =>
      (await store.records.list({ ...PROVIDER, type, deleted: false, limit: 500 })).items.length
    const counts = async () => ({
      person: await count("person"),
      organization: await count("organization"),
      message: await count("message"),
    })
    return { sync, counts }
  }
  const without = (pages: LinkedinSnapshotPage[], domain: string) =>
    pages.filter(({ snapshotDomain }) => snapshotDomain !== domain)
  const FULL = { person: 95, organization: 40, message: 56 }

  it("deletes what a whole snapshot no longer has, and nothing on a second import", async () => {
    const { sync, counts } = await linkedin()
    expect((await sync(snapshot())).refused).toBe(0)
    expect(await counts()).toEqual(FULL)

    const smaller = await sync(snapshot({ connections: 38, invitations: 14 }))
    expect(await counts()).toEqual({ person: 92, organization: 38, message: 55 })
    expect(smaller.sweep?.deleted).toBe(6)
    expect((await sync(snapshot({ connections: 38, invitations: 14 }))).sweep?.deleted).toBe(0)
  })

  it.each([
    ["INVITATIONS", "invitation messages and the people only they name"],
    ["INBOX", "messages and the 40 people only messages name"],
    ["CONNECTIONS", "connections and their companies"],
  ])("deletes nothing when %s is missing: %s stay", async (domain) => {
    const { sync, counts } = await linkedin()
    await sync(snapshot())

    const receipt = await sync(without(snapshot(), domain))
    expect(receipt.sweep?.deleted).toBe(0)
    expect(await counts()).toEqual(FULL)
  })

  it("deletes what a file cut short no longer lists, within the guard: the caller gives only whole files", async () => {
    const { sync, counts } = await linkedin()
    await sync(snapshot())

    await sync(snapshot({ inbox: 24 }))
    expect(await counts()).toEqual({ person: 79, organization: 40, message: 40 })
  })

  it("holds only the file with a row it could not read", async () => {
    const { sync, counts } = await linkedin()
    await sync(snapshot())

    const pages = snapshot({ connections: 39 })
    const inbox = pages.find(({ snapshotDomain }) => snapshotDomain === "INBOX") as LinkedinSnapshotPage
    const broken = {
      ...inbox,
      snapshotData: [{ ...inbox.snapshotData[0], DATE: "soon" }, ...inbox.snapshotData.slice(1)],
    }
    const receipt = await sync([...without(pages, "INBOX"), broken])
    expect(receipt.sweep?.units.find(({ unit }) => unit === "messages.csv")?.held).toContain("could not be read")
    expect(await counts()).toEqual({ person: 94, organization: 39, message: 56 })
  })

  it("holds a file that lost more than half of its records, while the other files still sweep", async () => {
    const { sync, counts } = await linkedin()
    await sync(snapshot())

    const receipt = await sync(snapshot({ connections: 15, invitations: 14 }))
    expect(receipt.sweep?.units.find(({ unit }) => unit === "Connections.csv")?.held).toContain("--allow-deletions 50")
    expect(await counts()).toEqual({ ...FULL, person: 94, message: 55 })
  })

  it("is not held by an invitation sent to an address, which never makes a record", async () => {
    const { sync, counts } = await linkedin()
    const toAddress = (pages: LinkedinSnapshotPage[]) =>
      pages.map((one) =>
        one.snapshotDomain === "INVITATIONS"
          ? {
              ...one,
              snapshotData: [
                ...one.snapshotData,
                {
                  From: "Olga Owner",
                  To: "someone@example.com",
                  "Sent At": "11/20/26, 9:00 AM",
                  Message: "Hi",
                  Direction: "OUTGOING",
                  inviterProfileUrl: OWNER,
                },
              ],
            }
          : one,
      )
    await sync(toAddress(snapshot()))

    const receipt = await sync(toAddress(snapshot({ invitations: 14 })))
    expect(receipt.sweep?.units.every(({ held }) => held === undefined)).toBe(true)
    expect((await counts()).message).toBe(55)
  })
})
