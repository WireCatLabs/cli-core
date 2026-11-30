import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import type { ManifestOperation } from "@wirecat/cli-base/codegen"
import { hostFetch } from "@wirecat/cli-base/http"
import { describe, expect, it } from "vitest"
import { appMcpCommand } from "./app-mcp-command.js"
import { generatedApiCommand } from "./bot/api.js"
import { configCommand } from "./config-command.js"
import { commandPermissions } from "./permission-keys.js"
import { run } from "./program.js"
import { serviceApiPermissions } from "./service-api.js"
import type { ServiceApiManifest } from "./service-api-manifest.js"
import { settingsFor } from "./settings.js"
import { serviceApiCommand } from "./shared-command-exports.js"

const app = {
  command: "crm",
  appName: "crm-cli",
  envPrefix: "CRM",
  description: "a CRM",
  version: "1.0.0",
  messenger: false,
}

type Operation = ManifestOperation & { group?: string }

const operation = (command: string, method: "GET" | "POST" | "DELETE", path: string, group?: string): Operation => ({
  id: command,
  command,
  ...(group ? { group } : {}),
  binding: { kind: "http", method, path },
  effect: method === "GET" ? "read" : method === "DELETE" ? "destructive" : "write",
  tags: [],
  parameters: [],
  ...(method === "DELETE" ? { permissions: [{ key: "records.delete" }] } : {}),
})

const operations: Operation[] = [
  operation("contacts-list", "GET", "/contacts", "contacts"),
  operation("contacts-create", "POST", "/contacts", "contacts"),
  operation("contacts-delete", "DELETE", "/contacts/1", "contacts"),
  operation("move-page", "POST", "/pages/move", "pages"),
  operation("pages-list", "GET", "/pages", "pages"),
  operation("status", "GET", "/status"),
  operation("projects-v2-list", "GET", "/projects-v2", "projects-v2"),
  operation("reports-1-day", "GET", "/reports/1-day", "reports"),
]

const manifest: ServiceApiManifest = { operations, servers: [{ url: "https://api.crm.test" }] }

const fixture = (saved: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "service-api-groups-"))
  const env = {
    CRM_CONFIG_DIR: join(root, "config"),
    CRM_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "w.db"),
  }
  mkdirSync(env.CRM_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.CRM_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { work: { permissions: saved } } }))
  const sent: string[] = []
  const configuration = settingsFor(app, { permissions: commandPermissions(serviceApiPermissions({ manifest })) })
  const definition = {
    app,
    configuration,
    commands: () => [
      serviceApiCommand({
        manifest,
        app,
        configuration,
        service: "CRM",
        fetch: () =>
          hostFetch({
            hosts: ["api.crm.test"],
            fetch: async (input, init) => {
              sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`)
              return Response.json({ ok: true })
            },
          }),
        schemas: async () => ({}),
        definitions: async () => ({}),
      }),
      configCommand(app, configuration),
      appMcpCommand(app, configuration, { name: "CRM", untrusted: ["contact names"], permissionExample: "api=deny" }),
    ],
  }
  const cli = async (...args: string[]) => {
    const streams = captureStreams()
    const stdin = new PassThrough()
    stdin.end()
    const code = await run(args, definition, { streams, env, tty: false, stdin, stdout: new PassThrough() })
    const out = streams.stdout.join("")
    const err = streams.stderr.join("")
    return {
      code,
      json: out.startsWith("{") ? JSON.parse(out) : undefined,
      // A warning may come first on stderr.
      error: err.includes('{"error"')
        ? (JSON.parse(err.slice(err.indexOf('{"error"'))).error as { code: string; message: string })
        : undefined,
      err,
    }
  }
  return { cli, sent, definition, env }
}

/** `crm <profile> mcp serve` as an agent runs it: requests on stdin, then stdin closes; the answers are on stdout. */
const mcpServe = async (saved: Record<string, string>, requests: object[]) => {
  const { definition, env, sent } = fixture(saved)
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let written = ""
  stdout.on("data", (chunk) => {
    written += chunk
  })
  const handshake = [
    {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    },
    { method: "notifications/initialized" },
  ]
  for (const request of [...handshake, ...requests]) stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`)
  stdin.end()
  const code = await run(["work", "mcp", "serve"], definition, {
    streams: captureStreams(),
    env,
    tty: false,
    stdin,
    stdout,
  })
  const answers = written
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: number; result?: { content?: { text: string }[] } })
  const text = (id: number) => JSON.parse(answers.find((one) => one.id === id)?.result?.content?.[0]?.text ?? "null")
  return { code, text, sent }
}

const call = (id: number, name: string, command: string) => ({
  id,
  method: "tools/call",
  params: { name, arguments: { command } },
})

describe("api subgroups", () => {
  it("mounts a grouped operation as api <group> <command> and keeps the rest flat; the old path is gone", async () => {
    const { cli, sent } = fixture()
    expect((await cli("work", "api", "contacts", "list", "--json")).code).toBe(0)
    expect((await cli("work", "api", "pages", "move-page", "--json")).code).toBe(0)
    expect((await cli("work", "api", "status", "--json")).code).toBe(0)
    expect(sent).toEqual(["GET /contacts", "POST /pages/move", "GET /status"])
    expect((await cli("work", "api", "contacts-list", "--json")).code).not.toBe(0)
    expect(sent).toHaveLength(3)
  })

  it("lists the path and the group, and shows an operation by its path, its old name or its id", async () => {
    const { cli } = fixture()
    const { json } = await cli("work", "api", "list", "--json")
    expect(json.items.map((one: { command: string; group: string | null }) => [one.command, one.group])).toEqual([
      ["contacts list", "contacts"],
      ["contacts create", "contacts"],
      ["contacts delete", "contacts"],
      ["pages move-page", "pages"],
      ["pages list", "pages"],
      ["status", null],
      ["projects-v2 list", "projects-v2"],
      ["reports 1-day", "reports"],
    ])
    for (const name of ["contacts list", "contacts-list"])
      expect((await cli("work", "api", "show", name, "--json")).json.item.operation.id).toBe("contacts-list")
  })

  it("checks the path as the key, so one key covers a whole group", async () => {
    const { cli, sent } = fixture({ "api.contacts": "deny" })
    expect((await cli("work", "api", "contacts", "list", "--json")).error).toMatchObject({ code: "permission_error" })
    expect((await cli("work", "api", "contacts", "create", "--json")).error).toMatchObject({
      code: "permission_error",
    })
    expect((await cli("work", "api", "pages", "list", "--json")).code).toBe(0)
    expect(sent).toEqual(["GET /pages"])
  })

  it("refuses an old flat key and names the key to rename it to, whatever its level", async () => {
    for (const level of ["deny", "allow"]) {
      const old = fixture({ "api.contacts-list": level })
      const refused = await old.cli("work", "api", "pages", "list", "--json")
      expect(refused.error).toMatchObject({ code: "configuration_error" })
      expect(refused.error?.message).toContain("rename it to permissions.api.contacts.list")
      expect(old.sent).toEqual([])
    }
    const served = await fixture({ "api.contacts-list": "deny" }).cli("work", "mcp", "serve")
    expect(served.code).not.toBe(0)
    expect(served.err).toContain("rename it to permissions.api.contacts.list")
    const flagged = await fixture().cli("work", "mcp", "serve", "--permission", "api.contacts-list=deny")
    expect(flagged.code).not.toBe(0)
    expect(flagged.err).toContain("its command moved, so use api.contacts.list")
    const set = await fixture().cli("work", "config", "set", "permissions.api.contacts-list", "deny")
    expect(set.error?.message).toContain("its command moved, so use permissions.api.contacts.list")
  })

  it("**takes a saved key whose command name holds a digit**, and refuses that command in the CLI and in MCP", async () => {
    const saved = { "api.projects-v2.list": "deny", "api.reports.1-day": "deny" }
    const { cli, sent } = fixture(saved)
    for (const path of [
      ["projects-v2", "list"],
      ["reports", "1-day"],
    ]) {
      const refused = await cli("work", "api", ...path, "--json")
      expect(refused.error).toMatchObject({ code: "permission_error" })
      expect(refused.code).toBe(5)
    }
    expect((await cli("work", "api", "status", "--json")).code).toBe(0)
    expect((await fixture().cli("work", "config", "set", "permissions.api.reports.1-day", "deny")).code).toBe(0)

    const served = await mcpServe(saved, [
      call(2, "crm_read", "api projects-v2 list"),
      call(3, "crm_read", "api reports 1-day"),
      call(4, "crm_read", "api status"),
    ])
    expect(served.code).toBe(0)
    expect(served.text(2)).toMatchObject({ error: { code: "permission_error" } })
    expect(served.text(3)).toMatchObject({ error: { code: "permission_error" } })
    expect(served.text(4)).toMatchObject({ item: { ok: true } })
    expect(sent).toEqual(["GET /status"])
    expect(served.sent).toEqual(["GET /status"])
    const flagged = await fixture().cli("work", "mcp", "serve", "--permission", "api.reports.1-day=deny")
    expect(flagged.code).toBe(0)
  })

  it("puts the new key on a delete's default and in --dry-run, and the old key nowhere", () => {
    const permissions = serviceApiPermissions({ manifest })
    expect(permissions.defaults["api.contacts.delete"]).toBe("ask")
    expect(permissions.defaults["api.contacts-delete"]).toBeUndefined()
    expect(permissions.extra).not.toContain("api.contacts-list")
    expect(permissions.alsoChecks(["api", "contacts", "delete"])).toEqual(["records.delete"])
    expect(permissions.alsoChecks(["api", "status"])).toEqual([])
  })

  it("refuses a group and an operation of one name", () => {
    const clash = [operation("contacts", "GET", "/contacts"), ...operations]
    expect(() =>
      generatedApiCommand({ operations: clash, checkParameter: () => undefined, execute: async () => {} }),
    ).toThrow("api contacts is both a group and an operation")
  })
})
