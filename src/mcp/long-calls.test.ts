import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { afterEach, describe, expect, it, vi } from "vitest"
import { appMcpCommand } from "../cli/app-mcp-command.js"
import { baseContext, environmentOf, outputFor } from "../cli/context.js"
import { FETCH, LOCAL_READ } from "../cli/effects.js"
import { itemOf, renderAnswer } from "../cli/envelope.js"
import { runsLong } from "../cli/long.js"
import { writeLongTimeout } from "../cli/long-timeout.js"
import { type ProgramDefinition, run } from "../cli/program.js"
import { runsCommand } from "../cli/runs/command.js"
import { settingsFor } from "../cli/settings.js"
import { findRun, runsDirFor } from "../runs/run.js"
import { STARTED_AFTER_MS } from "./surface.js"
import { TASKS_EXTENSION } from "./tasks.js"

const app = {
  command: "cal",
  appName: "cal-cli",
  envPrefix: "CAL",
  description: "A test calendar",
  version: "1.0.0",
  messenger: false,
}
const configuration = settingsFor(app)

/** What each long command saw, and the gate that holds it until a test opens it. */
let seen: { deadline?: number | undefined; signal?: AbortSignal }[] = []
let open: () => void = () => {}
let gate = Promise.resolve()
const hold = () => {
  gate = new Promise<void>((resolve) => {
    open = resolve
  })
}

const sync = () =>
  annotate(new Command("sync"), { effects: FETCH, cooperative: true, partial: true })
    .description("fetch everything")
    .action(async function (this: Command) {
      const environment = environmentOf(this)
      seen.push({
        deadline: environment.deadline?.()?.ms,
        ...(environment.signal ? { signal: environment.signal } : {}),
      })
      await gate
      renderAnswer(this, outputFor(this), itemOf({ synced: 3, stopped: environment.signal?.aborted === true }))
    })

const hear = () =>
  runsLong(annotate(new Command("hear"), { effects: LOCAL_READ }))
    .description("hear every voice message")
    .action(async function (this: Command) {
      const environment = environmentOf(this)
      seen.push({
        deadline: environment.deadline?.()?.ms,
        ...(environment.signal ? { signal: environment.signal } : {}),
      })
      const context = baseContext(this, configuration.resolveSettings)
      await context.run(async () => {
        await gate
      })
      renderAnswer(this, outputFor(this), itemOf({ heard: 2 }))
    })

const quick = () =>
  annotate(new Command("ping"), { effects: LOCAL_READ })
    .description("answer at once")
    .action(function (this: Command) {
      renderAnswer(this, outputFor(this), itemOf({ pong: true }))
    })

const definition: ProgramDefinition = {
  app,
  configuration,
  commands: () => [
    sync(),
    hear(),
    quick(),
    runsCommand(app),
    appMcpCommand(app, configuration, { name: "Calendar", untrusted: ["titles"], permissionExample: "sync=deny" }),
  ],
}

const home = (profile: Record<string, unknown> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "long-calls-"))
  const env = {
    CAL_CONFIG_DIR: join(root, "config"),
    CAL_STATE_DIR: join(root, "state"),
    CAL_CACHE_DIR: join(root, "cache"),
    MESSAGING_STORE: join(root, "m.db"),
  }
  mkdirSync(env.CAL_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.CAL_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { work: profile } }))
  return env
}

const envelope = (tasks: boolean) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": tasks ? { extensions: { [TASKS_EXTENSION]: {} } } : {},
})

type Answer = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }

/** `cal work mcp serve` over stdio, kept open while a test talks to it the way a 2026-07-28 client does. */
const serve = (env = home(), tasks = true) => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let written = ""
  stdout.on("data", (chunk) => {
    written += chunk
  })
  const streams = captureStreams()
  const code = run(["work", "mcp", "serve"], definition, { streams, tty: false, env, stdin, stdout })
  let ended = false
  void code.then(() => {
    ended = true
  })
  let next = 1
  const answers = () =>
    written
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Answer)
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<Answer> => {
    const id = next++
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope(tasks) } })}\n`)
    for (;;) {
      const found = answers().find((one) => one.id === id)
      if (found) return found
      // A cancelled request gets no answer; once the server is gone, none will come.
      if (ended) return { id }
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  const call = (command: string, args: Record<string, unknown> = {}) =>
    send("tools/call", { name: "cal_read", arguments: { command, arguments: args } })
  const text = (answer: Answer) =>
    JSON.parse(((answer.result?.content ?? []) as { text: string }[])[0]?.text ?? "null") as Record<string, unknown>
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve))
  }
  const cancel = (requestId: number) =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })}\n`)
  const lastId = () => next - 1
  const close = async () => {
    stdin.end()
    return code
  }
  return { send, call, text, until, cancel, lastId, close, streams, env }
}

type Served = ReturnType<typeof serve>

const busyOf = (answer: Record<string, unknown>) => {
  const error = answer.error as { code: string; reason: string; message: string }
  expect(error).toMatchObject({ code: "rate_limited", reason: "mcp.busy" })
  return error
}

/** The queue lets a command run again a moment after its run in the background ends. */
const whenFree = async (server: Served, command: string, args: Record<string, unknown> = {}): Promise<Answer> => {
  for (;;) {
    const answer = await server.call(command, args)
    const error = answer.result?.isError ? (server.text(answer).error as { reason?: string }) : undefined
    if (error?.reason !== "mcp.busy") return answer
    await new Promise((resolve) => setImmediate(resolve))
  }
}

afterEach(() => {
  vi.useRealTimers()
  open()
  seen = []
  gate = Promise.resolve()
})

describe("a long command over MCP", () => {
  it("**answers a client that polls tasks with a task at once**, which tasks/get later shows done", async () => {
    hold()
    const server = serve()
    const task = await server.call("sync")
    expect(task.result).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number) })
    const taskId = task.result?.taskId as string
    await server.until(() => seen.length === 1)
    // Nobody waits on the call, so the run gets a terminal's bound, not the 45 s of a waiting client.
    expect(seen[0]?.deadline).toBe(15 * 60_000)
    expect((await server.send("tasks/get", { taskId })).result).toMatchObject({ status: "working" })

    open()
    let done = await server.send("tasks/get", { taskId })
    while (done.result?.status === "working") {
      await new Promise((resolve) => setImmediate(resolve))
      done = await server.send("tasks/get", { taskId })
    }
    expect(done.result?.status).toBe("completed")
    const result = done.result?.result as { content: { text: string }[] }
    expect(JSON.parse(result.content[0]?.text ?? "null").item).toMatchObject({ synced: 3 })
    expect(await server.close()).toBe(0)
  })

  it("stops a task on tasks/cancel, and refuses an id it does not know", async () => {
    hold()
    const server = serve()
    const taskId = (await server.call("sync")).result?.taskId as string
    await server.until(() => seen.length === 1)
    expect((await server.send("tasks/cancel", { taskId })).error).toBeUndefined()
    expect(seen[0]?.signal?.aborted).toBe(true)
    expect((await server.send("tasks/get", { taskId: "not-a-task" })).error?.code).toBe(-32602)
    open()
    await server.close()
  })

  it("keeps today's answer for a client that cannot poll tasks: 45 s", async () => {
    const server = serve(home(), false)
    const answer = await server.call("sync")
    expect(answer.result?.resultType).toBe("complete")
    expect(server.text(answer).item).toMatchObject({ synced: 3 })
    expect(seen[0]?.deadline).toBe(45_000)
    await server.close()
  })

  it("**tells a client without tasks that a command which cannot be split started**, with its run", async () => {
    hold()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const server = serve(home(), false)
    const asked = server.call("hear")
    await server.until(() => seen.length === 1)
    // A read answers at once while the client still waits on the command.
    expect(server.text(await server.call("ping")).item).toEqual({ pong: true })
    await vi.advanceTimersByTimeAsync(STARTED_AFTER_MS)
    vi.useRealTimers()
    const answer = server.text(await asked)
    const item = answer.item as { state: string; run_id: string; message: string }
    expect(item.state).toBe("started")
    expect(item.message).toContain(`runs show ${item.run_id}`)
    expect(item.message).toContain("another hear is refused as busy; other commands run as usual")
    expect(answer.next).toEqual([expect.objectContaining({ command: "runs show", args: { run_id: item.run_id } })])
    // The record is on disk while the command still runs, so `runs show` finds it.
    expect(findRun(runsDirFor(app, server.env), item.run_id)?.metadata.status).toBe("running")
    expect(seen[0]?.deadline).toBe(5 * 60_000)

    const shown = server.text(await server.call("runs show", { run_id: item.run_id }))
    expect(shown.item).toMatchObject({ status: "running" })
    expect(server.text(await server.call("ping")).item).toEqual({ pong: true })

    // The same command again is refused at once rather than left waiting minutes past the client's own limit.
    const busy = busyOf(server.text(await server.call("hear")))
    expect(busy).toMatchObject({ run_id: item.run_id, retry: { safe: true } })
    expect(busy.message).toContain(`runs show ${item.run_id}`)
    expect(seen).toHaveLength(1)

    open()
    await server.until(() => findRun(runsDirFor(app, server.env), item.run_id)?.metadata.status === "success")
    expect(server.text(await whenFree(server, "hear")).item).toEqual({ heard: 2 })
    expect(await server.close()).toBe(0)
  })

  it("stops a started command the client cancels before it is told the command started", async () => {
    hold()
    const server = serve(home(), false)
    const asked = server.call("hear")
    await server.until(() => seen.length === 1)
    server.cancel(server.lastId())
    await server.until(() => seen[0]?.signal?.aborted === true)
    open()
    await server.close()
    await asked
  })

  it("stops a started command when the server closes", async () => {
    hold()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const server = serve(home(), false)
    const asked = server.call("hear")
    await server.until(() => seen.length === 1)
    await vi.advanceTimersByTimeAsync(STARTED_AFTER_MS)
    vi.useRealTimers()
    expect((server.text(await asked).item as { state: string }).state).toBe("started")
    expect(seen[0]?.signal?.aborted).toBe(false)
    const closed = server.close()
    await server.until(() => seen[0]?.signal?.aborted === true)
    open()
    await closed
  })

  it("tells the client a command started without a run to follow when the owner turned recording off", async () => {
    hold()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const server = serve(home({ record: false }), false)
    const asked = server.call("hear")
    await server.until(() => seen.length === 1)
    await vi.advanceTimersByTimeAsync(STARTED_AFTER_MS)
    vi.useRealTimers()
    const answer = server.text(await asked)
    expect(answer.item).toMatchObject({ state: "started" })
    expect(answer.item).not.toHaveProperty("run_id")
    expect(answer.next ?? []).toEqual([])
    // Recording off means no record forced to disk.
    expect(server.text(await server.call("runs list")).items).toEqual([])
    expect(busyOf(server.text(await server.call("hear"))).message).toContain("not recorded")
    open()
    expect(server.text(await whenFree(server, "hear")).item).toEqual({ heard: 2 })
    await server.close()
  })

  it("**answers other calls while a task runs**, refuses the same command as busy, and tasks/get still answers", async () => {
    hold()
    const server = serve()
    const taskId = (await server.call("sync")).result?.taskId as string
    await server.until(() => seen.length === 1)
    expect(server.text(await server.call("ping")).item).toEqual({ pong: true })
    // A second sync is refused, before a task that could only fail is made for it.
    const second = await server.call("sync")
    expect(second.result?.resultType).not.toBe("task")
    const refused = busyOf(server.text(second))
    expect(refused).toMatchObject({ details: { task_id: taskId } })
    expect(refused.message).toContain("a command that fetches from the service cannot run beside it")
    expect((await server.send("tasks/get", { taskId })).result).toMatchObject({ status: "working" })
    open()
    expect((await whenFree(server, "sync")).result?.resultType).toBe("task")
    await server.close()
  })

  it("answers as usual when a command that cannot be split ends before the client would be told it started", async () => {
    const server = serve(home(), false)
    expect(server.text(await server.call("hear")).item).toEqual({ heard: 2 })
    await server.close()
  })

  it("offers `timeout` only on a long command, and the owner's shared bound applies where nobody set one", async () => {
    const env = home()
    writeLongTimeout(env, "20m")
    hold()
    const server = serve(env)
    const search = await server.send("tools/call", {
      name: "cal_tools_search",
      arguments: { query: "sync", schema: true },
    })
    const listed = server.text(search).items as { command: string; arguments?: { properties?: object } }[]
    expect(listed.find((one) => one.command === "sync")?.arguments?.properties).toHaveProperty("timeout")
    const ping = await server.send("tools/call", { name: "cal_tools_search", arguments: { query: "ping" } })
    const pong = (server.text(ping).items as { command: string; arguments?: { properties?: object } }[]).find(
      (one) => one.command === "ping",
    )
    expect(pong?.arguments?.properties ?? {}).not.toHaveProperty("timeout")

    await server.call("sync")
    await server.until(() => seen.length === 1)
    expect(seen[0]?.deadline).toBe(20 * 60_000)
    open()
    hold()
    await whenFree(server, "sync", { timeout: "2m" })
    await server.until(() => seen.length === 2)
    expect(seen[1]?.deadline).toBe(2 * 60_000)
    open()
    await server.close()
  })
})
