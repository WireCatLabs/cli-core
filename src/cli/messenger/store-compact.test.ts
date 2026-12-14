import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { holdersOf } from "../../background/processes.js"
import { ENTITIES } from "../../entities/index.js"
import { compactMarkPath, compactStore, copyPath, keptPath, readCompactMark } from "../../store/compact.js"
import { migrate } from "../../store/migrations.js"
import { openCache } from "../../store/open.js"
import { openStore } from "../../store/store.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { storeCommand } from "./archive-commands.js"
import type { Messenger } from "./context.js"
import { lockPath } from "./serve-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }

const envFor = () => {
  const root = mkdtempSync(join(tmpdir(), "store-compact-"))
  return {
    CHAT_STATE_DIR: join(root, "state"),
    CHAT_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "m.db"),
  }
}

const ROWS = 3_000

/** A store at this build's schema whose messages were written and two thirds deleted: a third of it is free pages. */
const fragmented = async (path: string) => {
  const database = await openCache(path)
  try {
    migrate(database)
    database.exec(
      `INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'chat', '500', 0, 0)`,
    )
    database.exec(
      `INSERT INTO chats (id, account_id, external_id, kind, title, updated_at, created_at)
       VALUES (1, 1, '7', 'group', 'Synthetic', 0, 0)`,
    )
    const insert = database.prepare(
      `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, created_at, source, updated_at)
       VALUES (1, 1, ?, ?, ?, 0, 'fetch', 0)`,
    )
    database.exec("BEGIN")
    for (let n = 1; n <= ROWS; n++) insert.run(String(n), n * 1000, `synthetic message ${n} `.repeat(60))
    database.exec("COMMIT")
    database.exec("DELETE FROM messages WHERE CAST(external_id AS INTEGER) % 3 != 0")
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  } finally {
    database.close()
  }
}

const kept = async (path: string) => {
  const database = await openCache(path)
  try {
    return database
      .prepare("SELECT external_id, text FROM messages ORDER BY CAST(external_id AS INTEGER)")
      .all()
      .map((row) => `${row.external_id}:${String(row.text).length}`)
  } finally {
    database.close()
  }
}

const call = async (argv: string[], env: NodeJS.ProcessEnv) => {
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect: async () => {
      throw new Error("a compact never connects")
    },
    chatArgument: "a chat",
  }
  const streams = captureStreams()
  const code = await run(argv, { app, commands: () => [storeCommand(messenger)] }, { streams, tty: false, env })
  const body = JSON.parse(streams.stdout[0] ?? "null")
  const entity = argv[1] === "info" ? ENTITIES.store_info : ENTITIES.store_compact
  if (body?.item) v.parse(entity as v.GenericSchema, body.item)
  return { code, answer: body?.item, stderr: streams.stderr.join("\n") }
}

const sizeOf = (path: string) => statSync(path).size

/** Another process writing one row, as a second CLI would: `busy` when it waited past its timeout. */
const writeFromAnotherProcess = (path: string, id: string) =>
  spawnSync(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite")
       const database = new DatabaseSync(${JSON.stringify(path)})
       database.exec("PRAGMA busy_timeout = 100")
       try {
         database.prepare("INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, created_at, source, updated_at) VALUES (1, 1, ?, 0, 'late', 0, 'fetch', 0)").run(${JSON.stringify(id)})
         console.log("written")
       } catch (error) {
         console.log(/locked|busy/i.test(error.message) ? "busy" : error.message)
       }
       database.close()`,
    ],
    { encoding: "utf8" },
  ).stdout.trim()

describe("store compact", () => {
  it("**keeps every row, gives the free pages back, and records when**", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const before = await kept(path)
    const bytes = sizeOf(path)

    const dry = await call(["store", "compact", "--dry-run", "--json"], env)
    expect(dry.code, dry.stderr).toBe(0)
    expect(dry.answer).toMatchObject({ dry_run: true, worth: true, enough_disk: true, in_use: false })
    expect(dry.answer.free_percent).toBeGreaterThanOrEqual(20)
    expect(sizeOf(path)).toBe(bytes)

    const { code, answer, stderr } = await call(["store", "compact", "--json"], env)
    expect(code, stderr).toBe(0)
    expect(answer).toMatchObject({ dry_run: false, bytes_before: bytes, kept_at: null })
    expect(answer.bytes_after).toBeLessThan(bytes * 0.75)
    expect(sizeOf(path)).toBe(answer.bytes_after)
    expect(await kept(path)).toEqual(before)
    expect(readdirSync(dirname(path)).filter((name) => name.includes("compact"))).toEqual([
      basename(compactMarkPath(path)),
    ])
    expect(readCompactMark(path)).toMatchObject({ tool: "chat", bytes_before: bytes, bytes_after: answer.bytes_after })

    const info = await call(["store", "info", "--json"], env)
    expect(info.answer.compact).toMatchObject({ tool: "chat", bytes_before: bytes })
    expect(info.answer.journal_mode).toBe("wal")
    const store = await openStore({ path })
    await store.close()
  })

  it("keeps the store as it was with --keep-copy", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const before = await kept(path)

    const { code, answer } = await call(["store", "compact", "--keep-copy", "--json"], env)
    expect(code).toBe(0)
    expect(answer.kept_at).toBe(keptPath(path))
    expect(await kept(keptPath(path))).toEqual(before)
  })

  it("**a writer in another process gets busy while it runs, and its retry lands in the new file**", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    let during = ""

    await compactStore(path, {
      tool: "chat",
      hooks: { locked: () => (during = writeFromAnotherProcess(path, "late-1")) },
    })

    expect(during).toBe("busy")
    expect(writeFromAnotherProcess(path, "late-1")).toBe("written")
    expect((await kept(path)).filter((row) => row.startsWith("late-1"))).toHaveLength(1)
  })

  it("**a compact stopped mid-swap leaves a store that opens with every row, and the next one finishes**", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const before = await kept(path)

    await expect(
      compactStore(path, {
        tool: "chat",
        hooks: {
          swapped: () => {
            throw new Error("power cut")
          },
        },
      }),
    ).rejects.toThrow("power cut")

    expect(await kept(path)).toEqual(before)
    expect(existsSync(keptPath(path))).toBe(true)
    const again = await call(["store", "compact", "--json"], env)
    expect(again.code, again.stderr).toBe(0)
    expect(await kept(path)).toEqual(before)
    expect(existsSync(keptPath(path))).toBe(false)
  })

  it("a compact stopped while copying leaves the store untouched and no copy behind", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const bytes = sizeOf(path)

    await expect(
      compactStore(path, {
        tool: "chat",
        hooks: {
          locked: () => {
            throw new Error("stopped")
          },
        },
      }),
    ).rejects.toThrow("stopped")

    expect(sizeOf(path)).toBe(bytes)
    expect(readdirSync(dirname(path)).filter((name) => name.includes("compact"))).toEqual([])
  })

  it("**refuses when the copy would not fit on the disk**, changing nothing", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const bytes = sizeOf(path)

    await expect(compactStore(path, { tool: "chat", diskFree: () => 1024 })).rejects.toMatchObject({
      details: { reason: "store.low-disk" },
    })
    expect(sizeOf(path)).toBe(bytes)
  })

  it("counts what a stopped run left beside the store as free, and deletes it", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    // Sparse: the size counts, the disk is not used.
    writeFileSync(copyPath(path), "")
    truncateSync(copyPath(path), 256 * 1024 * 1024)

    await compactStore(path, { tool: "chat", diskFree: () => 0 })
    expect(existsSync(copyPath(path))).toBe(false)
  })

  it.skipIf(process.platform !== "linux")("**refuses while another process has the store open**", async () => {
    const env = envFor()
    const path = env.MESSAGING_STORE
    await fragmented(path)
    const holder = spawn(
      process.execPath,
      ["-e", `require("node:fs").openSync(${JSON.stringify(path)}, "r"); setInterval(() => {}, 1000)`],
      { stdio: "ignore" },
    )
    try {
      await expect.poll(() => holdersOf([realpathSync(path)])).toContain(holder.pid)
      const { code, stderr } = await call(["store", "compact", "--json"], env)
      expect(code).not.toBe(0)
      expect(stderr).toContain(`(process ${holder.pid})`)
      expect((await call(["store", "compact", "--dry-run", "--json"], env)).answer.in_use).toBe(true)
    } finally {
      holder.kill()
    }
  })

  it("refuses while this CLI's serve runs", async () => {
    const env = envFor()
    await fragmented(env.MESSAGING_STORE)
    const serve = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    try {
      const lock = lockPath(app, "default", env)
      mkdirSync(dirname(lock), { recursive: true })
      writeFileSync(lock, JSON.stringify({ pid: serve.pid, startedAt: new Date().toISOString() }))
      const { code, stderr } = await call(["store", "compact", "--json"], env)
      expect(code).not.toBe(0)
      expect(stderr).toContain("chat serve is running for default")
    } finally {
      serve.kill()
    }
  })
})
