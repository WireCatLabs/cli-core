import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { appMcpCommand } from "../../cli/app-mcp-command.js"
import { type ProgramDefinition, run } from "../../cli/program.js"
import { settingsFor } from "../../cli/settings.js"
import { mailInboxCommand, mailReadCommands } from "./index.js"

const app = {
  command: "mail",
  appName: "mail-cli",
  envPrefix: "MAIL",
  description: "A test mail CLI",
  version: "1.0.0",
  messenger: false,
}
const configuration = settingsFor(app)
const reads = { app, read: async () => Promise.reject(new Error("no store in a search")) }

const definition: ProgramDefinition = {
  app,
  configuration,
  commands: () => [
    ...mailReadCommands(reads as never),
    mailInboxCommand(reads as never, { modelsCommand: "memo" }),
    appMcpCommand(app, configuration, { name: "Mail", untrusted: ["email text"], permissionExample: "review=deny" }),
  ],
}

const searched = async (query: string): Promise<string[]> => {
  const root = mkdtempSync(join(tmpdir(), "mail-agent-search-"))
  const env = { MAIL_CONFIG_DIR: join(root, "config"), MAIL_STATE_DIR: join(root, "state") }
  mkdirSync(env.MAIL_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.MAIL_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { ya: {} } }))
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let written = ""
  stdout.on("data", (chunk) => {
    written += chunk
  })
  for (const request of [
    {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "mail_tools_search", arguments: { query } } },
  ])
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`)
  stdin.end()
  await run(["ya", "mcp", "serve"], definition, { streams: captureStreams(), tty: false, env, stdin, stdout })
  const answer = written
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: number; result: { content: { text: string }[] } })
    .find((one) => one.id === 2)
  const { items } = JSON.parse(answer?.result.content[0]?.text ?? "{}") as { items: { command: string }[] }
  return items.map((one) => one.command)
}

describe("mail's tools search", () => {
  it('**finds review for "unread mail"**, the command an agent may run, among the first two', async () => {
    expect((await searched("unread mail")).slice(0, 2)).toContain("review")
  })
})
