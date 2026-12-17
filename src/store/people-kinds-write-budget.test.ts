import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { openCache } from "./open.js"
import { PERSONS_PER_WRITE, storeKinds } from "./sqlite/people-list.js"
import { type WriteSeen, watchWrites } from "./sqlite/transaction.js"
import { openStore } from "./store.js"

// More people than one write may keep: keeping all that an import left to work out at once held the lock 18.9 s.
const PEOPLE = 6_000
const PAGE = 500
const ROWS_PER_WRITE = 5_000
const TG = { provider: "telegram", account: "1" }

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close()
}, 60_000)

const storeWithPeople = async (count: number) => {
  const path = join(mkdtempSync(join(tmpdir(), "kinds-budget-")), "store.db")
  const store = await openStore({ path })
  opened.push(store)
  await store.people.savePeople(TG, [{ id: "1", name: "Me" }])
  await store.people.linkToOwner({ provider: "telegram", id: "1" })
  for (let from = 0; from < count; from += PAGE)
    await store.people.savePeople(
      TG,
      Array.from({ length: Math.min(PAGE, count - from) }, (_, n) => ({
        id: String(100 + from + n),
        name: `Invented Person ${from + n}`,
      })),
    )
  const database = await openCache(path)
  opened.push(database)
  return { store, database }
}

const kindWrites = async (work: () => Promise<unknown>) => {
  const seen: WriteSeen[] = []
  const unwatch = watchWrites((write) => seen.push(write))
  try {
    await work()
  } finally {
    unwatch()
  }
  return seen.filter((write) => write.caller.includes("storeKinds"))
}

it("keeps the kinds of many people in writes of a bounded size, and keeps all of them", async () => {
  const { store, database } = await storeWithPeople(PEOPLE)
  await store.people.list({ limit: 1, kind: "all" })
  database.prepare("UPDATE persons SET kind = NULL").run()
  const writes = await kindWrites(() => store.people.scanMatches())
  const largest = writes.reduce((top, write) => (write.rows > top.rows ? write : top))
  expect(largest.rows, largest.caller).toBeLessThanOrEqual(ROWS_PER_WRITE)
  expect(writes.length).toBeGreaterThanOrEqual(Math.ceil(PEOPLE / PERSONS_PER_WRITE))
  expect(database.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n).toBe(0)
}, 60_000)

it("moves newsletter senders with much mail onto bots in writes of a bounded size", async () => {
  const { store, database } = await storeWithPeople(0)
  const MAIL = { provider: "email", account: "me@invented-mail.com" }
  const SENDERS = 120
  const EACH = 60
  await store.accounts.saveAccount(MAIL, { name: null })
  await store.people.savePeople(
    MAIL,
    Array.from({ length: SENDERS }, (_, n) => ({ id: `list${n}@invented-list${n % 30}.com`, name: `List ${n}` })),
  )
  const account = Number(database.prepare("SELECT id FROM accounts WHERE provider = 'email'").get()?.id)
  const thread = Number(
    database
      .prepare(
        "INSERT INTO email_threads (account_id, external_id, created_at, updated_at) VALUES (?, 't', 1, 1) RETURNING id",
      )
      .get(account)?.id,
  )
  const email = database.prepare(
    "INSERT INTO emails (account_id, email_thread_id, external_id, from_identity_id, outgoing, sent_at, headers, " +
      "mail_type, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, '{\"list-unsubscribe\":true}', 'newsletter', 1, 1)",
  )
  const senders = database
    .prepare("SELECT id FROM identities WHERE provider = 'email' ORDER BY id")
    .all()
    .map((row) => Number(row.id))
  database.exec("BEGIN")
  for (const [s, sender] of senders.entries())
    for (let n = 0; n < EACH; n++) email.run(account, thread, `e${s}-${n}`, sender, s * EACH + n)
  database.exec("COMMIT")
  const writes = await kindWrites(() => store.people.list({ limit: 1, kind: "all" }))
  expect(Number(database.prepare("SELECT count(*) AS n FROM sender_bots").get()?.n)).toBe(SENDERS)
  const largest = writes.reduce((top, write) => (write.rows > top.rows ? write : top))
  expect(largest.rows, largest.caller).toBeLessThanOrEqual(ROWS_PER_WRITE)
}, 60_000)

it("keeps what it kept when another process writes between two parts, and the next pass takes the rest", async () => {
  const { store, database } = await storeWithPeople(PERSONS_PER_WRITE * 3)
  await store.people.list({ limit: 1, kind: "all" })
  const persons = Number(database.prepare("UPDATE persons SET kind = NULL").run().changes)
  let interrupted = false
  const writes = await kindWrites(async () => {
    const unwatch = watchWrites((write) => {
      if (interrupted || !write.caller.includes("storeKinds")) return
      interrupted = true
      database.prepare("INSERT INTO store_settings (key, value, at) VALUES ('invented.other', '1', 1)").run()
    })
    try {
      await store.people.list({ limit: 1, kind: "all" })
    } finally {
      unwatch()
    }
  })
  expect(interrupted).toBe(true)
  // The part kept before the other write is not kept again; the write that saw the other one changed nothing.
  expect(writes.filter((write) => write.rows > 0)).toHaveLength(Math.ceil(persons / PERSONS_PER_WRITE))
  expect(writes.filter((write) => write.rows === 0)).toHaveLength(1)
  expect(database.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n).toBe(0)
})

it("keeps every kind when another process writes after each write of the pass", async () => {
  const { store, database } = await storeWithPeople(PERSONS_PER_WRITE * 3)
  await store.people.list({ limit: 1, kind: "all" })
  database.prepare("UPDATE persons SET kind = NULL").run()
  let other = 0
  const writes = await kindWrites(async () => {
    const unwatch = watchWrites((write) => {
      if (write.caller.includes("storeKinds"))
        database
          .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES ('invented.other', ?, 1)")
          .run(String(other++))
    })
    try {
      await store.people.list({ limit: 1, kind: "all" })
    } finally {
      unwatch()
    }
  })
  expect(database.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n).toBe(0)
  expect(writes.some((write) => write.caller.startsWith("keepUnderLock"))).toBe(true)
})

it("works out no more than a chunk of people per read, and keeps every kind", async () => {
  const CHUNK = 400
  const { store, database } = await storeWithPeople(CHUNK * 3 + 50)
  await store.people.list({ limit: 1, kind: "all" })
  const stale = Number(database.prepare("UPDATE persons SET kind = NULL").run().changes)
  const read: number[] = []
  const prepare = database.prepare.bind(database)
  database.prepare = (sql) => {
    const statement = prepare(sql)
    if (!/FROM persons p WHERE kind IS NULL/.test(sql)) return statement
    return { ...statement, all: (...parameters) => tap(statement.all(...parameters)) }
  }
  const tap = <T extends unknown[]>(rows: T): T => {
    read.push(rows.length)
    return rows
  }
  try {
    expect(storeKinds(database, { chunk: CHUNK })).toBe(true)
  } finally {
    database.prepare = prepare
  }
  expect(Math.max(...read)).toBe(CHUNK)
  expect(read.reduce((sum, n) => sum + n, 0)).toBe(stale)
  expect(database.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n).toBe(0)
}, 60_000)

// What share of the pass holds the lock depends on the machine, so this runs only with WRITE_BUDGET_TIME=1.
it.runIf(process.env.WRITE_BUDGET_TIME === "1")(
  "works the kinds out without the lock: the writes hold it for a small share of the pass",
  async () => {
    const { store, database } = await storeWithPeople(Number(process.env.KINDS_BUDGET_PEOPLE ?? 20_000))
    await store.people.list({ limit: 1, kind: "all" })
    database.prepare("UPDATE persons SET kind = NULL WHERE id % 5 = 0").run()
    const began = performance.now()
    const writes = await kindWrites(() => store.people.list({ limit: 1, kind: "all" }))
    const took = performance.now() - began
    const held = writes.reduce((sum, write) => sum + write.heldMs, 0)
    expect(held / took).toBeLessThan(1 / 2)
  },
  300_000,
)
