import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CacheDatabase } from "../driver.js"
import { MIGRATIONS, type Migration, migrate } from "../migrations.js"
import { openCache } from "../open.js"
import { callerOf, read, write, writeBatch } from "./transaction.js"

const QUEUES = ["message_stems_pending", "mention_pending", "involvement_pending"] as const

const opened: CacheDatabase[] = []
afterEach(() => {
  for (const database of opened.splice(0)) database.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const fresh = async (): Promise<CacheDatabase> => {
  const database = await openCache(join(mkdtempSync(join(tmpdir(), "transaction-")), "store.db"))
  migrate(database)
  opened.push(database)
  return database
}

const queued = (database: CacheDatabase): Record<string, number> =>
  Object.fromEntries(
    QUEUES.map((queue) => [queue, Number(database.prepare(`SELECT count(*) AS n FROM ${queue}`).get()?.n)]),
  )

const count = (database: CacheDatabase, table: string): number =>
  Number(database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)

let chats = 0
const saveMessage = (database: CacheDatabase, text = "Call Anna at +7 900 000-00-01"): void => {
  chats += 1
  const account = database
    .prepare(
      "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('telegram', ?, 0, 0) RETURNING id",
    )
    .get(`a${chats}`)
  const chat = database
    .prepare(
      "INSERT INTO chats (account_id, external_id, kind, title, created_at, updated_at) VALUES (?, ?, 'group', 'Synthetic', 0, 0) RETURNING id",
    )
    .get(Number(account?.id), String(chats))
  database
    .prepare(
      "INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, normalized_text, normalizer_version, outgoing, " +
        "created_at, source, updated_at) VALUES (?, ?, '1', 0, ?, lower(?), 1, 1, 0, 'test', 0)",
    )
    .run(Number(chat?.id), Number(account?.id), text, text)
}

describe("write", () => {
  it("drains every queue the triggers filled when the outermost write commits", async () => {
    const database = await fresh()
    let during: Record<string, number> = {}
    write(database, () => {
      write(database, () => saveMessage(database))
      during = queued(database)
    })
    expect(Object.values(during).every((n) => n > 0)).toBe(true)
    expect(queued(database)).toEqual({ message_stems_pending: 0, mention_pending: 0, involvement_pending: 0 })
  })

  it("rolls a nested write back to its savepoint and keeps the outer one", async () => {
    const database = await fresh()
    write(database, () => {
      saveMessage(database)
      expect(() =>
        write(database, () => {
          saveMessage(database)
          throw new Error("refused")
        }),
      ).toThrow("refused")
    })
    expect(count(database, "messages")).toBe(1)
  })

  it("keeps the nesting depth per connection", async () => {
    const outer = await fresh()
    const other = await fresh()
    expect(() =>
      write(outer, () => {
        saveMessage(outer)
        write(other, () => saveMessage(other))
        throw new Error("refused")
      }),
    ).toThrow("refused")
    expect(count(outer, "messages")).toBe(0)
    expect(count(other, "messages")).toBe(1)
    expect(queued(other)).toEqual({ message_stems_pending: 0, mention_pending: 0, involvement_pending: 0 })
  })

  it("rethrows the error that ended the transaction when SQLite has already rolled it back", async () => {
    const database = await fresh()
    const fail = (sql: string) => () => {
      database.exec(sql)
      throw new Error("disk I/O error")
    }
    expect(() => write(database, fail("ROLLBACK"))).toThrow("disk I/O error")
    expect(() => write(database, () => write(database, fail("ROLLBACK")))).toThrow("disk I/O error")
    expect(() => read(database, fail("ROLLBACK TO r1; RELEASE r1"))).toThrow("disk I/O error")
    write(database, () => saveMessage(database))
    expect(count(database, "messages")).toBe(1)
  })

  it("leaves the lock free a moment after a write that had to wait for it, so the next waiter gets in", async () => {
    const database = await fresh()
    let busy = true
    let committed = 0
    const contended: CacheDatabase = {
      ...database,
      prepare: (sql) => database.prepare(sql),
      exec: (sql) => {
        if (sql === "BEGIN IMMEDIATE" && busy) {
          busy = false
          throw Object.assign(new Error("database is locked"), { errcode: 5 })
        }
        database.exec(sql)
        if (sql === "COMMIT") committed = performance.now()
      },
    }
    write(contended, () => saveMessage(database))
    expect(performance.now() - committed).toBeGreaterThanOrEqual(2)
    expect(count(database, "messages")).toBe(1)
  })

  it("**prints each write that holds the lock past `WIRECAT_LOCK_SLOW_MS`** with its parts, what it drained and its caller", async () => {
    const database = await fresh()
    const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "0")

    const savesOne = () => write(database, () => saveMessage(database))
    savesOne()
    expect(() => writeBatch(database, () => database.exec("SELECT nothing FROM nowhere"))).toThrow()

    const lines = printed.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("lock "))
    expect(lines[0]).toMatch(
      /^lock \d+ ms commit, body \d+ ms drain \d+ ms check \d+ ms commit \d+ ms, waited \d+ ms, drained stems 1, mentions 1, involvements \d+: savesOne /,
    )
    expect(lines[1]).toMatch(/^lock \d+ ms rollback, waited \d+ ms, \d+\.\d ms after the last commit: /)
  })

  it("times the automatic checkpoint apart from the lock, since SQLite runs it after the lock is released", async () => {
    const database = await fresh()
    const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "0")
    database.exec("PRAGMA wal_autocheckpoint = 2")

    write(database, () => saveMessage(database))

    const line = printed.mock.calls.map(([text]) => String(text)).find((text) => text.startsWith("lock "))
    expect(line).toMatch(/ commit \d+ ms, checkpoint after the lock \d+ ms, waited /)
    const wal = database.prepare("PRAGMA wal_checkpoint(NOOP)").get()
    expect(wal?.checkpointed).toBe(wal?.log)
    expect(database.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint).toBe(2)
  })

  it("puts the automatic checkpoint back when the commit fails", async () => {
    const database = await fresh()
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "0")
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    database.exec(`PRAGMA wal_autocheckpoint = 2; CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (parent INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)`)

    expect(() => write(database, () => database.exec("INSERT INTO children VALUES (1)"))).toThrow("FOREIGN KEY")

    expect(database.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint).toBe(2)
  })

  it("prints nothing without `WIRECAT_LOCK_SLOW_MS`, or for a write shorter than it", async () => {
    const database = await fresh()
    const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

    write(database, () => saveMessage(database))
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "60000")
    write(database, () => saveMessage(database))

    expect(printed.mock.calls.filter(([line]) => String(line).startsWith("lock "))).toEqual([])
  })

  it("says when a write gave up waiting for the lock another connection held", async () => {
    const database = await fresh()
    const holder = new DatabaseSync(String(database.prepare("PRAGMA database_list").get()?.file))
    const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "0")
    database.exec("PRAGMA busy_timeout = 20")
    holder.exec("BEGIN IMMEDIATE")
    try {
      expect(() => write(database, () => saveMessage(database))).toThrow("database is locked")
    } finally {
      holder.exec("ROLLBACK")
      holder.close()
    }

    expect(printed.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(/^lock wait \d+ ms failed: /),
    )
  })

  it("names a slow write's callers a few frames up, not the store's own lock machinery", async () => {
    const database = await fresh()
    const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.stubEnv("WIRECAT_LOCK_SLOW_MS", "0")
    const storeMethod = () => writeBatch(database, () => saveMessage(database))
    const syncStep = () => storeMethod()
    syncStep()

    const line = printed.mock.calls.map(([text]) => String(text)).find((text) => text.startsWith("lock "))
    expect(line).toMatch(/: storeMethod .* < syncStep /)
    expect(line).not.toMatch(/\b(reportHold|transact|writeBatch) \(/)
  })

  it("reads a bundled build's stack, where every frame is in one file", () => {
    const bundle = "/usr/lib/node_modules/@wirecat/wirecat/dist/bundle/index-B0i4FTtQ.js"
    const stack = [
      "Error",
      `    at Object.rebuild (${bundle}:52011:14)`,
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
      `    at async embedMeetingTranscripts (${bundle}:61200:22)`,
      `    at async attempt (${bundle}:90010:9)`,
      `    at async Command.<anonymous> (${bundle}:90120:11)`,
      `    at async main (${bundle}:99000:3)`,
    ].join("\n")
    expect(callerOf(stack)).toBe(
      `Object.rebuild (${bundle}:52011:14) < async embedMeetingTranscripts (${bundle}:61200:22) < ` +
        `async attempt (${bundle}:90010:9) < async Command.<anonymous> (${bundle}:90120:11)`,
    )
    expect(callerOf(undefined)).toBe("unknown")
  })

  it("refuses to write inside a read, where nothing would drain", async () => {
    const database = await fresh()
    expect(() => read(database, () => write(database, () => saveMessage(database)))).toThrow("inside a read")
    expect(count(database, "messages")).toBe(0)
    write(database, () => saveMessage(database))
    expect(count(database, "messages")).toBe(1)
  })
})

describe("a write that finds another process writing", () => {
  const holder = (path: string) => {
    const script = join(path, "..", "holder.mjs")
    writeFileSync(
      script,
      `import { DatabaseSync } from "node:sqlite"
const db = new DatabaseSync(${JSON.stringify(path)})
db.exec("PRAGMA busy_timeout = 5000")
console.log("ready")
const end = Date.now() + 9000
while (Date.now() < end) {
  db.exec("BEGIN IMMEDIATE")
  const stop = Date.now() + 20
  while (Date.now() < stop);
  db.exec("COMMIT")
  const next = performance.now() + 0.3
  while (performance.now() < next);
}
`,
    )
    return spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] })
  }

  it("gets in between a writer's back-to-back transactions instead of failing after busy_timeout", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "transaction-busy-")), "store.db")
    const database = await openCache(path)
    opened.push(database)
    migrate(database)
    const other = holder(path)
    try {
      await new Promise((resolve) => other.stdout.once("data", resolve))
      await new Promise((resolve) => setTimeout(resolve, 200))
      const started = Date.now()
      write(database, () => saveMessage(database))
      expect(Date.now() - started).toBeLessThan(1000)
      expect(database.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 })
    } finally {
      other.kill()
    }
  }, 20_000)

  it("migrates in between a writer's back-to-back transactions", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "migrate-busy-")), "store.db")
    const database = await openCache(path)
    opened.push(database)
    migrate(database)
    // A small next version: the time measured is the wait for the lock, not version 73's table copies.
    const last = MIGRATIONS.at(-1) as Migration
    const next = [
      ...MIGRATIONS,
      { version: last.version + 1, minCompatible: last.minCompatible, statements: ["CREATE TABLE later (id INTEGER)"] },
    ]
    const other = holder(path)
    try {
      await new Promise((resolve) => other.stdout.once("data", resolve))
      await new Promise((resolve) => setTimeout(resolve, 200))
      const started = Date.now()
      migrate(database, { migrations: next })
      expect(Date.now() - started).toBeLessThan(1000)
      expect(database.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v).toBe(last.version + 1)
    } finally {
      other.kill()
    }
  }, 20_000)
})

describe("opening a current store while another connection holds the write lock", () => {
  it("checks the schema and the recorded client without waiting for the lock", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "migrate-current-")), "store.db")
    const database = await openCache(path)
    opened.push(database)
    migrate(database, { command: "tg", version: "1.0.0" })
    const other = new DatabaseSync(path)
    other.exec("BEGIN IMMEDIATE")
    try {
      const started = Date.now()
      migrate(database)
      migrate(database, { command: "tg", version: "1.0.0" })
      expect(Date.now() - started).toBeLessThan(1000)
    } finally {
      other.exec("ROLLBACK")
      other.close()
    }
  })
})

describe("a rebuildable write", () => {
  const synchronous = (database: CacheDatabase) => Number(database.prepare("PRAGMA synchronous").get()?.synchronous)

  it("commits without syncing the WAL, and the connection syncs every other write again after it", async () => {
    const database = await fresh()
    const before = synchronous(database)
    expect(before).toBeGreaterThan(1)
    expect(write(database, () => synchronous(database), { rebuildable: true })).toBe(1)
    expect(synchronous(database)).toBe(before)
    expect(() =>
      write(
        database,
        () => {
          throw new Error("invented failure")
        },
        { rebuildable: true },
      ),
    ).toThrow("invented failure")
    expect(synchronous(database)).toBe(before)
  })

  it("inside another write is that write's part, synced as it is", async () => {
    const database = await fresh()
    const before = synchronous(database)
    expect(write(database, () => write(database, () => synchronous(database), { rebuildable: true }))).toBe(before)
  })
})
