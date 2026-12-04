import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describeProgram } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import type { ServerSystem } from "../background/system.js"
import { notificationsCommand } from "../cli/notifications-command.js"
import { run } from "../cli/program.js"
import { toolsFromCommands } from "../mcp/agent.js"
import { openStore } from "../store/store.js"
import { NOTIFICATIONS_OFF, notifyAfterCommand, sendersFor } from "./after-command.js"
import { notifyEvents, RETRY_AFTER_MS, type Senders, sendDue } from "./engine.js"
import { quietUntil } from "./rules.js"

const app = { command: "tg", appName: "app-cli", envPrefix: "APP", description: "Synthetic CLI", version: "1.0.0" }
const HOUR = 3_600_000

const ownerEnv = (dir: string, path: string): NodeJS.ProcessEnv => {
  const {
    CLAUDECODE: _claude,
    AI_AGENT: _agent,
    CODEX_THREAD_ID: _codexThread,
    CODEX_SESSION_ID: _codexSession,
    CODEX_SANDBOX: _codexSandbox,
    OPENCLAW_SHELL: _openclaw,
    ...rest
  } = process.env
  return { ...rest, APP_STATE_DIR: dir, MESSAGING_STORE: path }
}

const setUp = async () => {
  const dir = mkdtempSync(join(tmpdir(), "notifications-"))
  const path = join(dir, "wirecat.db")
  const store = await openStore({ path })
  return { dir, path, store, env: ownerEnv(dir, path) }
}

const recording = (outcome: (route: string) => { ok: boolean; error?: string } = () => ({ ok: true })) => {
  const sent: { route: string; title: string }[] = []
  const senders: Senders = {
    os: async (title) => {
      sent.push({ route: "os", title })
      return true
    },
    outbound: async (route, title) => {
      sent.push({ route, title })
      return outcome(route)
    },
  }
  return { sent, senders }
}

const expired = async (store: Awaited<ReturnType<typeof openStore>>, profile = "work") => {
  await store.systemEvents.emit({ type: "auth.expired", tool: "tg", profile, subject: `profile:${profile}` })
  return (await store.systemEvents.list({ since: 0, limit: 100 })).items
}

describe("notifications engine", () => {
  it("tells a shipped rule's event once within its dedupe window, on this computer and to Desktop", async () => {
    const { store } = await setUp()
    const events = await expired(store)
    const now = Date.UTC(2026, 11, 3, 12)
    expect(notifyEvents(store, events, { now, language: "en" })).toHaveLength(1)
    expect(notifyEvents(store, events, { now: now + HOUR, language: "en" })).toHaveLength(0)
    const [made] = store.notifications.list({ limit: 10, offset: 0 }).items
    expect(made?.deliveries.map((one) => [one.route, one.status])).toEqual([
      ["os", "pending"],
      ["desktop", "sent"],
    ])
    expect(made?.body).toContain("tg work session start")

    const { sent, senders } = recording()
    expect(await sendDue(store, senders, { now, language: "en" })).toEqual({ sent: 1, failed: 0, waiting: 0 })
    expect(sent.map((one) => one.route)).toEqual(["os"])
    await store.close()
  })

  it("retries a failed send on its schedule, then fails it and writes notification.failed", async () => {
    const { store } = await setUp()
    store.notificationRules.save(
      {
        name: "tg-bot",
        body: { match: "type:auth.expired", filter: { types: ["auth.expired"] }, to: ["telegram-bot:work/1"] },
        enabled: true,
      },
      "tg",
    )
    store.notificationRules.save(
      {
        name: "sign-in",
        body: { match: "type:auth.expired", filter: { types: ["auth.expired"] }, to: ["os"] },
        enabled: false,
      },
      "tg",
    )
    const events = await expired(store)
    let now = Date.UTC(2026, 11, 3, 12)
    notifyEvents(store, events, { now, language: "en" })
    const { sent, senders } = recording(() => ({ ok: false, error: "telegram.refused" }))
    for (const wait of RETRY_AFTER_MS) {
      expect((await sendDue(store, senders, { now, language: "en" })).waiting).toBe(1)
      now += wait
    }
    expect(await sendDue(store, senders, { now, language: "en" })).toEqual({ sent: 0, failed: 1, waiting: 0 })
    expect(sent).toHaveLength(RETRY_AFTER_MS.length + 1)
    const failed = (await store.systemEvents.list({ since: 0, limit: 10 })).items.find(
      (event) => event.type === "notification.failed",
    )
    expect(failed?.data).toMatchObject({ route: "telegram-bot", code: "telegram.refused" })
    await store.close()
  })

  it("never sends what leaves the computer without an outbound sender, and keeps it for the owner's command", async () => {
    const { store } = await setUp()
    store.notificationRules.save(
      {
        name: "mail-me",
        body: { match: "type:auth.expired", filter: { types: ["auth.expired"] }, to: ["email:work/me@example.com"] },
        enabled: true,
      },
      "tg",
    )
    const now = Date.UTC(2026, 11, 3, 12)
    notifyEvents(store, await expired(store), { now, language: "en" })
    const os: string[] = []
    const report = await sendDue(store, { os: async (title) => Boolean(os.push(title)) }, { now, language: "en" })
    expect(report.sent).toBe(1)
    const mail = store.notifications
      .list({ limit: 10, offset: 0 })
      .items.flatMap((one) => one.deliveries)
      .find((one) => one.route.startsWith("email:"))
    expect(mail?.status).toBe("pending")
    await store.close()
  })
})

describe("quiet hours", () => {
  it("hold a notice to the window's end, across midnight", () => {
    const at = (hours: number, minutes = 0) => new Date(2026, 11, 3, hours, minutes).getTime()
    expect(quietUntil("22:00-08:00", at(23, 30))).toBe(new Date(2026, 11, 4, 8).getTime())
    expect(quietUntil("22:00-08:00", at(7, 59))).toBe(at(8))
    expect(quietUntil("22:00-08:00", at(12))).toBeUndefined()
  })

  const quietRule = (store: Awaited<ReturnType<typeof openStore>>, bypass = false) =>
    store.notificationRules.save(
      {
        name: "sign-in",
        body: {
          match: "type:auth.expired",
          filter: { types: ["auth.expired"] },
          to: ["os", "desktop"],
          quiet_hours: "22:00-08:00",
          ...(bypass ? { bypass_quiet: true } : {}),
        },
        enabled: true,
      },
      "tg",
    )
  const routes = (store: Awaited<ReturnType<typeof openStore>>) =>
    store.notifications.list({ limit: 10, offset: 0 }).items[0]?.deliveries.map((one) => [one.route, one.status])

  it("hold the desktop route too, and mark it sent when they end, by any run and with nothing sent", async () => {
    const { store } = await setUp()
    quietRule(store)
    const night = new Date(2026, 11, 3, 23, 30).getTime()
    const morning = new Date(2026, 11, 4, 8).getTime()
    notifyEvents(store, await expired(store), { now: night, language: "en" })
    expect(routes(store)).toEqual([
      ["os", "held"],
      ["desktop", "held"],
    ])

    const { sent, senders } = recording()
    await sendDue(store, senders, { now: night + 60_000, language: "en" })
    expect(sent).toEqual([])
    expect(routes(store)).toEqual([
      ["os", "held"],
      ["desktop", "held"],
    ])

    const os: string[] = []
    const agentRun: Senders = { os: async (title) => Boolean(os.push(title)) }
    expect(await sendDue(store, agentRun, { now: morning, language: "en" })).toEqual({ sent: 1, failed: 0, waiting: 0 })
    expect(os).toHaveLength(1)
    expect(routes(store)).toEqual([
      ["os", "sent"],
      ["desktop", "sent"],
    ])
    const types = (await store.systemEvents.list({ since: 0, limit: 10 })).items.map((event) => event.type)
    expect(types).not.toContain("notification.failed")
    await store.close()
  })

  it("let the desktop route through at once when the rule bypasses them", async () => {
    const { store } = await setUp()
    quietRule(store, true)
    notifyEvents(store, await expired(store), { now: new Date(2026, 11, 3, 23, 30).getTime(), language: "en" })
    expect(routes(store)).toEqual([
      ["os", "pending"],
      ["desktop", "sent"],
    ])
    await store.close()
  })

  it("release a held os notice in a Desktop run as suppressed, for Desktop to show", async () => {
    const { store } = await setUp()
    quietRule(store)
    notifyEvents(store, await expired(store), { now: new Date(2026, 11, 3, 23, 30).getTime(), language: "en" })
    const { sent, senders } = recording()
    await sendDue(
      store,
      { ...senders, desktopShowsOs: true },
      {
        now: new Date(2026, 11, 4, 8).getTime(),
        language: "en",
      },
    )
    expect(sent).toEqual([])
    expect(routes(store)).toEqual([
      ["os", "suppressed"],
      ["desktop", "sent"],
    ])
    await store.close()
  })

  it("show an os-only rule's notice in a Desktop run, and count a suppressed one as reaching the owner", async () => {
    const { store } = await setUp()
    const rule = (name: string, to: string[]) =>
      store.notificationRules.save(
        { name, body: { match: "type:auth.expired", filter: { types: ["auth.expired"] }, to }, enabled: true },
        "tg",
      )
    rule("sign-in", ["os", "desktop", "telegram-bot:work/1"])
    rule("own", ["os"])
    let now = Date.UTC(2026, 11, 3, 12)
    notifyEvents(store, await expired(store), { now, language: "en" })
    const { sent, senders } = recording(() => ({ ok: false, error: "telegram.refused" }))
    for (const wait of [...RETRY_AFTER_MS, 0]) {
      await sendDue(store, { ...senders, desktopShowsOs: true }, { now, language: "en" })
      now += wait
    }
    expect(sent.filter((one) => one.route === "os")).toHaveLength(1)
    const statuses = store.notifications
      .list({ limit: 10, offset: 0 })
      .items.map((one) => [one.rule, one.deliveries.map((delivery) => `${delivery.route}:${delivery.status}`)])
    expect(statuses).toEqual([
      ["own", ["os:sent"]],
      ["sign-in", ["os:suppressed", "desktop:sent", "telegram-bot:work/1:failed"]],
    ])
    const types = (await store.systemEvents.list({ since: 0, limit: 10 })).items.map((event) => event.type)
    expect(types).not.toContain("notification.failed")
    await store.close()
  })
})

describe("after a command", () => {
  it("starts at the head on a store's first look, then turns new events into notifications", async () => {
    const { store, env } = await setUp()
    await expired(store, "old")
    await store.close()
    const { sent, senders } = recording()
    await notifyAfterCommand({ app, env, senders })
    expect(sent).toEqual([])

    const again = await openStore({ path: env.MESSAGING_STORE as string })
    await expired(again, "work")
    await again.close()
    await notifyAfterCommand({ app, env, senders })
    expect(sent.map((one) => one.route)).toEqual(["os"])
  })

  it("sends outside the computer only from the owner's own command", () => {
    const dir = mkdtempSync(join(tmpdir(), "notifications-senders-"))
    const env = ownerEnv(dir, join(dir, "wirecat.db"))
    const system = {} as ServerSystem
    expect(sendersFor({ app, env, system }).outbound).toBeTypeOf("function")
    expect(sendersFor({ app, env: { ...env, AI_AGENT: "claude-code" }, system }).outbound).toBeUndefined()
    expect(sendersFor({ app, env: { ...env, CLAUDECODE: "1" }, system }).outbound).toBeUndefined()
    expect(sendersFor({ app, env: { ...env, APP_READ_ONLY: "1" }, system }).outbound).toBeUndefined()
  })

  it("suppresses this computer's notice in a run of WireCat Desktop, which shows its own", async () => {
    const { store, path, env: owner } = await setUp()
    await store.close()
    const env = { ...owner, WIRECAT_CALLER: "desktop" }
    const system = {
      platform: "linux",
      run: () => {
        throw new Error("no notice may be shown")
      },
    } as unknown as ServerSystem
    await notifyAfterCommand({ app, env, system })
    const again = await openStore({ path })
    await expired(again)
    await again.close()
    expect(await notifyAfterCommand({ app, env, system })).toEqual({ sent: 0, failed: 0, waiting: 0 })

    const after = await openStore({ path })
    const [made] = after.notifications.list({ limit: 10, offset: 0 }).items
    expect(made?.deliveries.map((one) => [one.route, one.status])).toEqual([
      ["os", "suppressed"],
      ["desktop", "sent"],
    ])
    await after.close()
  })

  it("does nothing in the sending CLI a notice started", async () => {
    const { store, env } = await setUp()
    await store.close()
    const { sent, senders } = recording()
    expect(await notifyAfterCommand({ app, env: { ...env, [NOTIFICATIONS_OFF]: "1" }, senders })).toBeUndefined()
    expect(sent).toEqual([])
  })

  it("gives a delivery to one sender only, and holds a route past 10 messages an hour", async () => {
    const { store } = await setUp()
    const now = Date.UTC(2026, 11, 3, 12)
    const made = notifyEvents(store, await expired(store), { now, language: "en" })
    const os = made[0]?.deliveries.find((one) => one.route === "os")?.id as number
    expect(store.notifications.claim([os], now)).toEqual([os])
    expect(store.notifications.claim([os], now)).toEqual([])

    const route = "telegram-bot:work/1"
    for (let at = 0; at < 10; at += 1)
      store.notifications.create({
        rule: "own",
        eventSeq: null,
        key: "event/sync.failed",
        level: "error",
        tool: "tg",
        profile: "work",
        subject: `s${at}`,
        title: "t",
        body: "b",
        deliveries: [{ route, status: "sent", sentAt: now - at * 1000 }],
      })
    store.notificationRules.save(
      {
        name: "bot",
        body: { match: "type:sync.failed", filter: { types: ["sync.failed"] }, to: [route] },
        enabled: true,
      },
      "tg",
    )
    await store.systemEvents.emit({ type: "sync.failed", tool: "tg", profile: "work", subject: "fresh" })
    notifyEvents(store, (await store.systemEvents.list({ since: 1, limit: 10 })).items, { now, language: "en" })
    const { sent, senders } = recording()
    expect((await sendDue(store, senders, { now, language: "en" })).waiting).toBeGreaterThan(0)
    expect(sent.filter((one) => one.route === route)).toEqual([])
    await store.close()
  })

  it("does nothing where there is no store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "notifications-none-"))
    expect(await notifyAfterCommand({ app, env: ownerEnv(dir, join(dir, "none.db")) })).toBeUndefined()
  })
})

const cli = async (argv: string[], env: NodeJS.ProcessEnv) => {
  const streams = captureStreams()
  const code = await run([...argv, "--json"], { app, commands: () => [notificationsCommand(app)] }, { streams, env })
  const body = JSON.parse(streams.stdout.join("\n") || "{}")
  const stderr = streams.stderr.join("\n")
  const error = stderr.startsWith("{") ? (JSON.parse(stderr).error?.message ?? stderr) : stderr
  return { code, body, item: body.item, stderr: error as string }
}

describe("notifications command", () => {
  it("lists, shows and marks notifications read; an agent may read and not mark", async () => {
    const { store, env } = await setUp()
    notifyEvents(store, await expired(store), { now: Date.now(), language: "en" })
    await store.close()
    const list = await cli(["notifications", "list", "read:false"], env)
    expect(list.code).toBe(0)
    expect(list.body.items[0]).toMatchObject({ rule: "sign-in", level: "error", read: false })
    const id = list.body.items[0].id

    const agent = await cli(["notifications", "mark-read", String(id)], { ...env, AI_AGENT: "claude-code" })
    expect(agent.code).not.toBe(0)
    expect(agent.stderr).toContain("only the owner marks notifications read")

    const desktop = await cli(["notifications", "mark-read", String(id), "--from-app"], { ...env, AI_AGENT: "x" })
    expect(desktop.item).toMatchObject({ marked: 1 })
    expect((await cli(["notifications", "mark-read", "all"], env)).item).toMatchObject({ marked: 0 })
    expect((await cli(["notifications", "list", "read:false"], env)).body.items).toEqual([])
    const missing = await cli(["notifications", "show", "99"], env)
    expect(missing.stderr).toContain("there is no notification 99")
  })

  it("lets WireCat Desktop past the owner guard with --from-app, never past the read-only lock or into MCP", async () => {
    const { store, env } = await setUp()
    await store.close()
    const agent = { ...env, AI_AGENT: "claude-code" }
    for (const words of ["mark-read 1", "retry 1", "rules create x --file -", "rules update x", "rules delete x"]) {
      const argv = ["notifications", ...words.split(" ")]
      expect((await cli(argv, agent)).stderr).toContain("only the owner")
      // Past the guard each fails on what comes next: no such notification or rule, no rule on stdin.
      expect((await cli([...argv, "--from-app"], agent)).stderr).not.toContain("only the owner")
      expect((await cli([...argv, "--from-app"], { ...env, APP_READ_ONLY: "1" })).stderr).toContain("read-only")
    }
    const tools = toolsFromCommands(describeProgram(new Command("tg").addCommand(notificationsCommand(app))))
    const owned = tools.filter((one) => /mark-read|retry|rules (create|update|delete)/.test(one.command))
    expect(owned).toHaveLength(5)
    for (const tool of owned) expect(Object.keys(tool.input.entries).join(" ")).not.toMatch(/from/i)
  })

  it("refuses a bad rule file with every problem, its fix and the command to run again", async () => {
    const { store, env, dir } = await setUp()
    await store.close()
    const file = join(dir, "bad.json")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(file, JSON.stringify({ match: "type:nothing.here", to: ["pager"], quiet_hours: "late" }))
    const answer = await cli(["notifications", "rules", "create", "tg-errors", "--file", file], env)
    expect(answer.code).not.toBe(0)
    expect(answer.stderr).toContain('rule "tg-errors" was not saved: 3 problems')
    expect(answer.stderr).toContain("- quiet_hours:")
    expect(answer.stderr).toContain(`Once fixed, run: tg notifications rules create tg-errors --file ${file}`)
  })

  it("saves a rule, tries it over stored events without sending, and keeps shipped rules", async () => {
    const { store, env, dir } = await setUp()
    await expired(store)
    await store.close()
    const file = join(dir, "rule.json")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(file, JSON.stringify({ match: "level:error tool:tg", to: ["os"], quiet_hours: "22:00-08:00" }))
    expect((await cli(["notifications", "rules", "create", "tg-errors", "--file", file], env)).item).toMatchObject({
      name: "tg-errors",
      created: true,
    })
    const tried = await cli(["notifications", "rules", "test", "tg-errors"], env)
    expect(tried.item).toMatchObject({ would_notify: 1, to: ["os"] })
    const after = await openStore({ path: env.MESSAGING_STORE as string })
    expect(after.notifications.list({ limit: 10, offset: 0 }).items).toEqual([])
    await after.close()

    const shipped = await cli(["notifications", "rules", "delete", "sign-in"], env)
    expect(shipped.stderr).toContain("tg notifications rules update sign-in --status disabled")
    await cli(["notifications", "rules", "update", "sign-in", "--status", "disabled"], env)
    const rules = await cli(["notifications", "rules", "list"], env)
    expect(rules.body.items.find((one: { name: string }) => one.name === "sign-in")).toMatchObject({
      enabled: false,
      changed: true,
    })
  })
})
