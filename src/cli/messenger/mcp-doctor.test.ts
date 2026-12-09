import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { mcpCommand, redactTail } from "./mcp-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }

const doctorOf = async (script: string) => {
  const root = mkdtempSync(join(tmpdir(), "mcp-doctor-"))
  const scriptPath = join(root, "server.mjs")
  writeFileSync(scriptPath, script)
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect: async () => {
      throw new Error("mcp check must not connect")
    },
    chatArgument: "a chat",
  }
  const streams = captureStreams()
  const code = await run(["mcp", "check", "--json"], { app, commands: () => [mcpCommand(messenger)] }, {
    streams,
    tty: false,
    env: {
      HOME: root,
      CHAT_PROFILE: "default",
      CHAT_STATE_DIR: join(root, "state"),
      CHAT_CONFIG_DIR: join(root, "config"),
    },
    mcp: { execPath: process.execPath, scriptPath },
  } as Parameters<typeof run>[2])
  return { code, root, stdout: streams.stdout.join("\n"), stderr: streams.stderr.join("\n") }
}

const serverWithTools = (tools: { name: string; readOnly: boolean }[]) =>
  [
    "import { createInterface } from 'node:readline'",
    "const answer = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
    `const tools = ${JSON.stringify(
      tools.map(({ name, readOnly }) => ({
        name,
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: readOnly },
      })),
    )}`,
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  const { id, method } = JSON.parse(line)",
    "  if (method === 'initialize') answer(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })",
    "  else if (method === 'tools/list') answer(id, { tools })",
    "  else if (id !== undefined) answer(id, {})",
    "})",
  ].join("\n")

const addTo = async (flags: string[], sharedConfig?: object) => {
  const root = mkdtempSync(join(tmpdir(), "mcp-add-"))
  const scriptPath = join(root, "server.mjs")
  writeFileSync(
    scriptPath,
    serverWithTools([
      { name: "messages_search", readOnly: true },
      { name: "messages_send", readOnly: false },
      { name: "chats_delete", readOnly: false },
    ]),
  )
  mkdirSync(join(root, "shared"))
  if (sharedConfig) writeFileSync(join(root, "shared", "config.json"), JSON.stringify(sharedConfig))
  const calls: string[][] = []
  const client = (file: string, args: string[]) => {
    calls.push([file, ...args])
    return args[1] === "get"
      ? { status: 1, stdout: "", stderr: "No MCP server named chat" }
      : { status: 0, stdout: "", stderr: "" }
  }
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect: async () => {
      throw new Error("mcp add must not connect")
    },
    chatArgument: "a chat",
  }
  const streams = captureStreams()
  const code = await run(
    ["mcp", "add", "codex", "--json", ...flags],
    { app, commands: () => [mcpCommand(messenger)] },
    {
      streams,
      tty: false,
      env: {
        HOME: root,
        CHAT_PROFILE: "work",
        CHAT_STATE_DIR: join(root, "state"),
        CHAT_CONFIG_DIR: join(root, "config"),
        WIRECAT_CONFIG_DIR: join(root, "shared"),
        MESSAGING_STORE: join(root, "store.db"),
      },
      mcp: { execPath: process.execPath, scriptPath, run: client },
    } as Parameters<typeof run>[2],
  )
  return { code, calls, stdout: streams.stdout.join("\n"), stderr: streams.stderr.join("\n") }
}

describe("mcp add", () => {
  it("**installs a profile that may write without --allow-writes**, and says how many tools write and the switch (NEED-3032)", async () => {
    const { code, calls, stdout, stderr } = await addTo([])

    expect(code).toBe(0)
    expect(calls.some((call) => call[0] === "codex" && call[2] === "add")).toBe(true)
    expect(JSON.parse(stdout).item).toMatchObject({ client: "codex", potential_writes: 2 })
    expect(stderr).toContain("2 of its 3 tools may write")
    expect(stderr).toContain("chat config set writes off")
    expect(stderr).toContain("chat config set writes.all off")
  })

  it("still takes --allow-writes, which changes nothing", async () => {
    const { code, stdout } = await addTo(["--allow-writes"])
    expect(code).toBe(0)
    expect(JSON.parse(stdout).item).toMatchObject({ potential_writes: 2 })
  })

  it("says the tools refuse when WireCat writes are off for this tool", async () => {
    const { code, stderr } = await addTo([], { setup: { writes_off: ["chat"] } })
    expect(code).toBe(0)
    expect(stderr).toContain("WireCat writes are off for chat, so they refuse")
  })
})

describe("mcp check", () => {
  it("**shows the end of a server's stderr when it fails to start**, with the home folder, ids and tokens hidden", async () => {
    const { code, root, stderr } = await doctorOf(
      [
        "for (let i = 0; i < 40; i++) console.error('noise ' + i)",
        "console.error('cannot open ' + (process.env.HOME ?? process.env.USERPROFILE) + '/state/session for 123456789')",
        "console.error('token abcdefghijklmnopqrstuvwxyz0123456789ABCD')",
        "process.exit(1)",
      ].join("\n"),
    )

    expect(code).not.toBe(0)
    const { error } = JSON.parse(stderr)
    expect(error.message).toContain("exited before answering")
    expect(error.message).toContain("cannot open ~/state/session for [number]")
    expect(error.message).toContain("token [hidden]")
    expect(error.message).not.toContain("noise 5\n")
    expect(error.message).not.toContain(root)
  })

  it("**UX-67.c: does not call a profile healthy that has no account here**", async () => {
    const { code, stdout, stderr } = await doctorOf(
      [
        "import { createInterface } from 'node:readline'",
        "const answer = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const { id, method } = JSON.parse(line)",
        "  if (method === 'initialize') answer(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })",
        "  else if (method === 'tools/list') answer(id, { tools: [] })",
        "  else if (id !== undefined) answer(id, {})",
        "})",
      ].join("\n"),
    )

    expect(code).toBe(0)
    expect(JSON.parse(stdout).item).toMatchObject({ healthy: false, signed_in: false })
    expect(stderr).toContain("has no account on this computer yet")
  })

  it("keeps only the last lines, capped in length", () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i} ${"x".repeat(200)}`).join("\n")
    const tail = redactTail(text, undefined)
    expect(tail.length).toBeLessThanOrEqual(2000)
    expect(tail).toContain("line 99")
    expect(tail).not.toContain("line 70 ")
  })

  it("makes terminal control codes visible", () => {
    expect(redactTail("\u001b[2Kgone", undefined)).toBe("\\x1b[2Kgone")
  })
})
