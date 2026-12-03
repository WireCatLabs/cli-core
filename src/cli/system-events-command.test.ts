import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { openCache } from "../store/open.js"
import { openStore } from "../store/store.js"
import { SYSTEM_EVENT_TYPES } from "../system-events/types.js"
import { sectionOf } from "./help/sections.js"
import { run } from "./program.js"
import { followSystemEvents, systemEventsCommand } from "./system-events-command.js"

const app = { command: "tg", appName: "app-cli", envPrefix: "APP", description: "Synthetic CLI", version: "1.0.0" }

const setUp = async () => {
  const dir = mkdtempSync(join(tmpdir(), "system-events-command-"))
  const path = join(dir, "wirecat.db")
  const env = { ...process.env, APP_STATE_DIR: dir, MESSAGING_STORE: path }
  const store = await openStore({ path })
  await store.systemEvents.emit({ type: "sync.started", tool: "tg", profile: "work" })
  await store.systemEvents.emit({ type: "auth.expired", tool: "mail", profile: "home", data: { code: "x" } })
  await store.systemEvents.emit({ type: "server.started", tool: "tg", profile: "home" })
  await store.close()
  return { path, env }
}

const json = async (argv: string[], env: NodeJS.ProcessEnv) => {
  const streams = captureStreams()
  const code = await run([...argv, "--json"], { app, commands: () => [systemEventsCommand(app)] }, { streams, env })
  return { code, body: JSON.parse(streams.stdout.join("\n") || "{}"), stderr: streams.stderr.join("\n") }
}

describe("system-events", () => {
  it("lists every profile's events with the reader's place, or one profile's when it is typed first", async () => {
    const { env } = await setUp()
    const all = await json(["system-events", "list", "level:(notice OR error)"], env)
    expect(all.code).toBe(0)
    expect(all.body.page).toMatchObject({ mode: "cursor", has_more: false })
    expect(all.body.items.map((event: { type: string }) => event.type)).toEqual(["auth.expired", "server.started"])

    const home = await json(["home", "system-events", "list", "--cursor", "1"], env)
    expect(home.body.items.map((event: { seq: number; profile: string }) => [event.seq, event.profile])).toEqual([
      [2, "home"],
      [3, "home"],
    ])
  })

  it("narrows by type pattern, tool, category and level, and pages from a cursor", async () => {
    const { env } = await setUp()
    const page = await json(["system-events", "list", "type:sync.*", "tool:(tg OR mail)", "--cursor", "0"], env)
    expect(page.body.items.map((event: { type: string }) => event.type)).toEqual(["sync.started"])

    const auth = await json(["system-events", "list", "category:auth", "level:ERROR"], env)
    expect(auth.body.items.map((event: { type: string }) => event.type)).toEqual(["auth.expired"])

    const first = await json(["system-events", "list", "--cursor", "0", "--limit", "2"], env)
    expect(first.body.page).toMatchObject({ has_more: true, next_cursor: "2" })
    const rest = await json(["system-events", "list", "--cursor", first.body.page.next_cursor], env)
    expect(rest.body.items.map((event: { seq: number }) => event.seq)).toEqual([3])
    expect(rest.body.page.has_more).toBe(false)
  })

  it("narrows --json to the event's own fields", async () => {
    const { env } = await setUp()
    const streams = captureStreams()
    await run(
      ["system-events", "list", "--json=type,level"],
      { app, commands: () => [systemEventsCommand(app)] },
      { streams, env },
    )
    expect(JSON.parse(streams.stdout.join("\n")).items[0]).toEqual({ type: "sync.started", level: "info" })
  })

  it("refuses a type the registry does not have, and names the command that lists them", async () => {
    const { env } = await setUp()
    for (const typo of ["type:sync.strted", "type:sync", "type:nothing.*"]) {
      const answer = await json(["system-events", "list", typo], env)
      expect(answer.code).not.toBe(0)
      expect(answer.stderr).toContain("`tg system-events types` lists them")
    }
  })

  it("says the store was replaced when a cursor is past the newest event", async () => {
    const { env } = await setUp()
    const ahead = await json(["system-events", "list", "level:error", "--cursor", "812"], env)
    expect(ahead.code).not.toBe(0)
    expect(ahead.stderr).toContain("system-events.ahead")
    expect(ahead.stderr).toContain("`tg system-events list level:error --cursor 0`")
  })

  it("watch is a stream: --json is refused with the --jsonl line, and a missing store names doctor", async () => {
    const { env } = await setUp()
    const refused = await json(["system-events", "watch", "level:(warning OR error)"], env)
    expect(refused.stderr).toContain("`tg system-events watch 'level:(warning OR error)' --jsonl`")

    const empty = mkdtempSync(join(tmpdir(), "system-events-none-"))
    const none = await json(["system-events", "watch", "--jsonl"], { ...env, MESSAGING_STORE: join(empty, "x.db") })
    expect(none.code).not.toBe(0)
    expect(none.stderr).toContain("`tg doctor` says what to set up first")
  })

  it("refuses a query it would read another way, and names the shape it takes", async () => {
    const { env } = await setUp()
    const either = await json(["system-events", "list", "level:error OR tool:tg"], env)
    expect(either.code).not.toBe(0)
    expect(either.stderr).toMatch(/field:value terms joined by AND, and field:\(a OR b\)/)

    const twice = await json(["system-events", "list", "level:error", "level:info"], env)
    expect(twice.stderr).toMatch(/level only once here/)

    const pattern = await json(["system-events", "list", "type:*sync*"], env)
    expect(pattern.stderr).toMatch(/type takes a type or an area and \.\*/)
  })

  it("says which command goes on when the events after a cursor were pruned", async () => {
    const { path, env } = await setUp()
    const database = await openCache(path)
    database.prepare("INSERT INTO store_settings (key, value, at) VALUES ('events_floor', '2', 0)").run()
    database.close()
    const late = await json(["work", "system-events", "list", "--cursor", "1"], env)
    expect(late.code).not.toBe(0)
    expect(late.stderr).toContain("validation_error")
    expect(late.stderr).toContain("`tg work system-events list --cursor 2`")
    expect(late.stderr).toContain("`tg work system-events list --cursor 3`")

    const bad = await json(["system-events", "list", "--cursor", "next"], env)
    expect(bad.stderr).toMatch(/not \\?"next\\?"; `tg system-events list --cursor 0` lists from the oldest kept/)
  })

  it("prints the registry", async () => {
    const { env } = await setUp()
    const { body } = await json(["system-events", "types"], env)
    expect(body.items).toHaveLength(SYSTEM_EVENT_TYPES.length)
    expect(body.items).toContainEqual(
      expect.objectContaining({ type: "auth.expired", category: "auth", level: "error", notifiable: true }),
    )
  })

  it("follows what another connection writes, and says reset when the file is replaced", async () => {
    const { path } = await setUp()
    const stop = new AbortController()
    const seen: string[] = []
    const writer = await openStore({ path })
    let ticks = 0
    const steps: (() => Promise<void>)[] = [
      async () => {
        await writer.systemEvents.emit({ type: "sync.failed", tool: "tg", data: { code: "timeout" } })
        await writer.systemEvents.emit({ type: "sync.started", tool: "max" })
      },
      async () => {
        await writer.close()
        renameSync(path, `${path}.old`)
        rmSync(`${path}-wal`, { force: true })
        rmSync(`${path}-shm`, { force: true })
        const fresh = await openStore({ path })
        await fresh.systemEvents.emit({ type: "store.reset", tool: "tg" })
        await fresh.close()
      },
    ]
    await followSystemEvents({
      open: () => openStore({ path, readOnly: true }),
      fileOf: () => {
        const stat = statSync(path, { throwIfNoEntry: false })
        return stat ? `${stat.dev}:${stat.ino}` : undefined
      },
      filter: { tools: ["tg"] },
      signal: stop.signal,
      onEvent: (event) => seen.push(`${event.seq} ${event.type}`),
      onReset: (position, reason) => seen.push(`${reason} at ${position.head}`),
      wait: async () => {
        const step = steps[ticks++]
        if (step) await step()
        else stop.abort()
      },
    })
    expect(seen).toEqual(["4 sync.failed", "replaced at 1", "1 store.reset"])
  })

  it("goes on from the floor, and says so, when events it had not read were pruned", async () => {
    const { path } = await setUp()
    const database = await openCache(path)
    database.prepare("INSERT INTO store_settings (key, value, at) VALUES ('events_floor', '2', 0)").run()
    database.prepare("DELETE FROM system_events WHERE id <= 2").run()
    database.close()
    const stop = new AbortController()
    const seen: string[] = []
    await followSystemEvents({
      open: () => openStore({ path, readOnly: true }),
      fileOf: () => "same",
      filter: {},
      since: 0,
      signal: stop.signal,
      onEvent: (event) => seen.push(`${event.seq} ${event.type}`),
      onReset: (position, reason) => seen.push(`${reason} at ${position.floor}`),
      wait: async () => stop.abort(),
    })
    expect(seen).toEqual(["truncated at 2", "3 server.started"])
  })

  it("is listed under Automate in a CLI's commands, next to runs", () => {
    const program = new Command("tg").addCommand(systemEventsCommand(app))
    expect(program.commands.map(sectionOf)).toEqual(["automate"])
  })
})
