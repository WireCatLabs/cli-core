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
    const all = await json(["system-events", "list", "--level", "notice"], env)
    expect(all.code).toBe(0)
    expect(all.body.item).toMatchObject({ head: 3, floor: 0, profiles: "all", has_more: false })
    expect(all.body.item.store).toMatch(/^[0-9a-f]{32}$/)
    expect(all.body.item.events.map((event: { type: string }) => event.type)).toEqual([
      "auth.expired",
      "server.started",
    ])

    const home = await json(["home", "system-events", "list", "--since", "1"], env)
    expect(home.body.item.profiles).toBe("home")
    expect(home.body.item.events.map((event: { seq: number }) => event.seq)).toEqual([2, 3])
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
      filter: { level: "info", tool: "tg" },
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
