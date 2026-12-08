import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import { type FakeCall, fakeApi, type ManifestOperation } from "@wirecat/cli-base/codegen"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { appMcpCommand } from "./app-mcp-command.js"
import { commandPermissions } from "./permission-keys.js"
import { run } from "./program.js"
import {
  type ServiceApiLimits,
  type ServiceApiOptions,
  serviceApiPermissions,
  serviceApiWriter,
  withoutFields,
} from "./service-api.js"
import type { ServiceApiManifest } from "./service-api-manifest.js"
import { settingsFor } from "./settings.js"
import { serviceApiCommand } from "./shared-command-exports.js"

const app = {
  command: "hub",
  appName: "hub-cli",
  envPrefix: "HUB",
  description: "a code host",
  version: "1.0.0",
  messenger: false,
}

const BASE = "https://api.hub.test"
const TOKEN = "hub-token"

const inPath = (name: string): ManifestOperation["parameters"][number] => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string" },
})

const operation = (
  command: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  extra: Partial<ManifestOperation> = {},
): ManifestOperation => ({
  id: command,
  command,
  binding: { kind: "http", method, path },
  effect: method === "GET" ? "read" : method === "DELETE" ? "destructive" : "write",
  tags: [],
  parameters: [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => inPath(name as string)),
  ...extra,
})

const operations: ManifestOperation[] = [
  operation("commits-get", "GET", "/repos/{owner}/{repo}/commits/{ref}"),
  operation("pulls-files-list", "GET", "/repos/{owner}/{repo}/pulls/{pull}/files", {
    parameters: [
      inPath("owner"),
      inPath("repo"),
      inPath("pull"),
      { name: "page", in: "query", required: false, schema: { type: "integer" } },
    ],
    pagination: { style: "page", page: { in: "query", name: "page" }, items: "", start: 1 },
  }),
  operation("hooks-get", "GET", "/repos/{owner}/{repo}/hooks/{hook}"),
  operation("events-list", "GET", "/repos/{owner}/{repo}/events"),
  operation("issues-search", "GET", "/search/issues", {
    parameters: [
      { name: "page", in: "query", required: false, schema: { type: "integer" } },
      { name: "per_page", in: "query", required: false, schema: { type: "integer" } },
    ],
    pagination: {
      style: "page",
      page: { in: "query", name: "page" },
      limit: { in: "query", name: "per_page" },
      items: "items",
      total: "total_count",
      start: 1,
    },
  }),
  operation("contents-get", "GET", "/repos/{owner}/{repo}/contents/{file}"),
  operation("blobs-get", "GET", "/repos/{owner}/{repo}/git/blobs/{sha}"),
  operation("gists-list", "GET", "/gists"),
  operation("issues-create", "POST", "/repos/{owner}/{repo}/issues"),
  operation("hooks-delete", "DELETE", "/repos/{owner}/{repo}/hooks/{hook}", {
    permissions: [{ key: "hooks.delete" }],
  }),
]

const manifest: ServiceApiManifest = {
  operations,
  servers: [{ url: BASE }],
  securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
  security: [{ bearer: [] }],
}

const limits: ServiceApiLimits = {
  effects: ["read"],
  leftOutPaths: ["contents", "git/blobs", "gists"],
  removedFields: ["patch", "config.secret"],
}

const PATCH = "@@ -1 +1 @@ -old +new"

const COMMIT = { sha: "abc", files: [{ filename: "a.ts", patch: PATCH }, { filename: "b.ts" }] }

const answers = {
  "commits-get": () => ({ body: COMMIT }),
  "pulls-files-list": (call: FakeCall) =>
    call.query.page === "3" ? { body: [] } : { body: [{ filename: `p${call.query.page ?? 1}.ts`, patch: PATCH }] },
  "issues-create": () => ({ body: { number: 1, patch: PATCH } }),
  "gists-list": () => ({ status: 403, body: { message: "no", patch: PATCH } }),
  "hooks-get": () => ({
    body: { id: 1, config: { url: "https://hooks.test/in", secret: "hook-secret" }, last_response: { secret: "kept" } },
  }),
  "events-list": () => ({
    body: [{ type: "PushEvent", payload: { ref: "refs/heads/main", before: "a1", head: "b2", patch: PATCH } }],
  }),
  // Every page is full, as a search with more matches than the service serves: 3 a page, 50 matching.
  "issues-search": (call: FakeCall) => ({
    body: {
      total_count: 50,
      items: [1, 2, 3].map((at) => ({ number: (Number(call.query.page ?? 1) - 1) * 3 + at })),
    },
  }),
}

const fixture = (given: ServiceApiLimits = limits, extra: Partial<ServiceApiOptions> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "service-api-limits-"))
  const env = {
    HUB_CONFIG_DIR: join(root, "config"),
    HUB_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "w.db"),
  }
  mkdirSync(env.HUB_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.HUB_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { work: {} } }))
  const fake = fakeApi({
    operations,
    definitions: {},
    baseUrl: BASE,
    auth: { header: "authorization", value: `Bearer ${TOKEN}` },
    answers,
  })
  const api = { manifest, limits: given }
  const quoted: unknown[] = []
  const configuration = settingsFor(app, { permissions: commandPermissions(serviceApiPermissions(api)) })
  const options = {
    ...api,
    app,
    configuration,
    service: "Hub",
    fetch: () => fake.fetch,
    token: () => TOKEN,
    schemas: async () => ({}),
    definitions: async () => ({}),
    failure: (_status: number, answer: unknown) => {
      quoted.push(answer)
      return undefined
    },
    ...extra,
  }
  let written: unknown
  const writer = new Command("write").action(async function (this: Command) {
    written = await serviceApiWriter(options)(this, "issues-create", {
      path: { owner: "o", repo: "r" },
      headers: {},
      query: {},
      fields: {},
    })
  })
  const definition = {
    app,
    configuration,
    commands: () => [
      serviceApiCommand(options),
      writer,
      appMcpCommand(app, configuration, { name: "Hub", untrusted: ["code"], permissionExample: "api=deny" }),
    ],
  }
  const cli = async (...args: string[]) => {
    const streams = captureStreams()
    const code = await run(args, definition, { streams, env, tty: false })
    const out = streams.stdout.join("")
    const err = streams.stderr.join("")
    return {
      code,
      out,
      json: out.startsWith("{") && !args.includes("--jsonl") ? JSON.parse(out) : undefined,
      error: err.includes('{"error"') ? JSON.parse(err.slice(err.indexOf('{"error"'))).error : undefined,
    }
  }
  /** `hub work mcp serve` as an agent runs it: requests on stdin, then stdin closes; the answers are on stdout. */
  const serve = async (requests: object[]) => {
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
    for (const request of [...handshake, ...requests])
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`)
    stdin.end()
    await run(["work", "mcp", "serve"], definition, { streams: captureStreams(), env, tty: false, stdin, stdout })
    const lines = written.split("\n").filter(Boolean)
    const text = (id: number) => {
      const line = lines.map((one) => JSON.parse(one)).find((one) => one.id === id)
      return line?.result?.content?.[0]?.text as string | undefined
    }
    return { text }
  }
  return { cli, serve, fake, quoted, written: () => written }
}

const commit = ["work", "api", "commits-get", "--owner", "o", "--repo", "r", "--ref", "main"]

describe("the api group's declared limits", () => {
  it("**offers only the operations the limits keep**, and names why for the rest", async () => {
    const { cli, fake } = fixture()
    const listed = await cli("work", "api", "list", "--json")
    expect(listed.json.items.map((one: { command: string }) => one.command)).toEqual([
      "commits-get",
      "pulls-files-list",
      "hooks-get",
      "events-list",
      "issues-search",
    ])
    const why = async (name: string) => (await cli("work", "api", "show", name, "--json")).error?.message
    expect(await why("contents-get")).toBe("contents-get is not offered: this CLI leaves out contents")
    expect(await why("blobs-get")).toBe("blobs-get is not offered: this CLI leaves out git/blobs")
    expect(await why("gists-list")).toBe("gists-list is not offered: this CLI leaves out gists")
    expect(await why("issues-create")).toBe("issues-create is not offered: this CLI offers only read operations")
    expect((await cli("work", "api", "contents-get", "--owner", "o", "--repo", "r", "--file", "f")).code).not.toBe(0)
    expect(fake.calls).toEqual([])
  })

  it("**gives no key or default to an operation it leaves out**", () => {
    const permissions = serviceApiPermissions({ manifest, limits })
    expect(permissions.extra).not.toContain("hooks.delete")
    expect(permissions.defaults["api.hooks-delete"]).toBeUndefined()
    expect(serviceApiPermissions({ manifest }).extra).toContain("hooks.delete")
  })

  it("**removes the fields at any depth and names them in `missing`** where they were, the rest whole", async () => {
    const { cli, fake } = fixture()
    const { code, out, json } = await cli(...commit, "--json")
    expect(code).toBe(0)
    expect(json.item.files).toEqual([{ filename: "a.ts" }, { filename: "b.ts" }])
    expect(json.missing).toEqual([{ field: "files.patch", why: "hub removes it from every api answer" }])
    expect(json.item.sha).toBe("abc")
    expect(out).not.toContain(PATCH)
    expect(fake.refusals).toEqual([])
  })

  it("**removes a dotted field only under its parent**, the same name elsewhere kept", async () => {
    const { cli } = fixture()
    const { json } = await cli("work", "api", "hooks-get", "--owner", "o", "--repo", "r", "--hook", "1", "--json")
    expect(json.item).toEqual({ id: 1, config: { url: "https://hooks.test/in" }, last_response: { secret: "kept" } })
    expect(json.missing).toEqual([{ field: "config.secret", why: "hub removes it from every api answer" }])
  })

  it("**prints no removed field to a person, nor when asked for it by name or whole**", async () => {
    const { cli } = fixture()
    for (const flags of [
      [],
      ["--json=files"],
      ["--json=patch"],
      ["--json=files.patch"],
      ["--full", "--json"],
      ["--jsonl"],
    ]) {
      const { code, out } = await cli(...commit, ...flags)
      expect(code).toBe(0)
      expect(out).not.toContain(PATCH)
    }
  })

  it("**removes the fields from every page --all reads**", async () => {
    const { cli, fake } = fixture()
    const { json } = await cli(
      "work",
      "api",
      "pulls-files-list",
      "--owner",
      "o",
      "--repo",
      "r",
      "--pull",
      "7",
      "--all",
      "--json",
    )
    expect(json.items).toEqual([{ filename: "p1.ts" }, { filename: "p2.ts" }])
    expect(json.missing).toEqual([{ field: "patch", why: "hub removes it from every api answer" }])
    expect(fake.calls.map((call) => call.query.page)).toEqual([undefined, "2", "3"])
  })

  it("**removes the fields from an agent's answer over MCP**", async () => {
    const { serve } = fixture()
    const { text } = await serve([
      {
        id: 2,
        method: "tools/call",
        params: {
          name: "hub_read",
          arguments: { command: "api commits-get", arguments: { owner: "o", repo: "r", ref: "main" } },
        },
      },
    ])
    const answer = JSON.parse(text(2) ?? "null")
    expect(answer.item.files).toEqual([{ filename: "a.ts" }, { filename: "b.ts" }])
    expect(answer.missing).toEqual([{ field: "files.patch", why: "hub removes it from every api answer" }])
    expect(text(2)).not.toContain(PATCH)
  })

  it("**gives a write's result and a refusal's answer without the fields**", async () => {
    const opened = fixture({ removedFields: ["patch"] })
    expect((await opened.cli("work", "write")).code).toBe(0)
    expect(opened.written()).toMatchObject({ result: { number: 1 } })
    expect(JSON.stringify(opened.written())).not.toContain(PATCH)
    expect((await opened.cli("work", "api", "gists-list", "--json")).code).not.toBe(0)
    expect(opened.quoted).toEqual([{ message: "no" }])
  })

  it("**matches a field by its path, not a key that holds a dot**, and walks a list at the top", () => {
    expect(
      withoutFields([{ config: [{ secret: "s", url: "u" }], "config.secret": "kept" }], ["config.secret"]),
    ).toEqual({
      value: [{ config: [{ url: "u" }], "config.secret": "kept" }],
      removed: ["config.secret"],
      at: ["config.secret"],
    })
    expect(withoutFields({ a: 1 }, ["secret"])).toEqual({ value: { a: 1 }, removed: [], at: [] })
    expect(withoutFields({ commit: { verification: { payload: "p" } } }, ["payload"]).at).toEqual([
      "commit.verification.payload",
    ])
  })

  it("**keeps a removed field in the answers of the operations that keep it**, the other removed fields still out", async () => {
    const events = ["work", "api", "events-list", "--owner", "o", "--repo", "r", "--json"]
    const strict = await fixture({ removedFields: ["patch", "payload"] }).cli(...events)
    expect(strict.json.item).toEqual([{ type: "PushEvent" }])
    expect(strict.json.missing.map((one: { field: string }) => one.field)).toEqual(["payload"])
    const { cli } = fixture({ removedFields: ["patch", "payload"], keptFields: { "events-list": ["payload"] } })
    const { json, out } = await cli(...events)
    expect(json.item).toEqual([{ type: "PushEvent", payload: { ref: "refs/heads/main", before: "a1", head: "b2" } }])
    expect(json.missing).toEqual([{ field: "payload.patch", why: "hub removes it from every api answer" }])
    expect(out).not.toContain(PATCH)
    expect((await cli(...commit, "--json")).json.missing.map((one: { field: string }) => one.field)).toEqual([
      "files.patch",
    ])
  })

  it("**stops --all at the most results the service serves**, says how many more match, and has_more", async () => {
    const { cli, fake } = fixture({ ...limits, mostResults: { "issues-search": 9 } })
    const { code, json } = await cli("work", "api", "issues-search", "--all", "--json")
    expect(code).toBe(0)
    expect(json.items.map((one: { number: number }) => one.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(json.page.has_more).toBe(true)
    expect(json.missing).toEqual([
      {
        field: "items",
        why: "Hub serves only the first 9 results, of 50 that match; narrow the query to read the rest",
      },
    ])
    expect(fake.calls.map((call) => call.query.page)).toEqual([undefined, "2", "3"])
  })

  it("**adds the CLI's own gaps to a read's `missing`**, after the removed fields, on one page and on --all", async () => {
    const gaps = () => [{ field: "items", why: "this sign-in sees only the repositories it was granted" }]
    const { cli } = fixture(limits, { gaps })
    expect((await cli(...commit, "--json")).json.missing).toEqual([
      { field: "files.patch", why: "hub removes it from every api answer" },
      ...gaps(),
    ])
    const all = await cli(
      "work",
      "api",
      "pulls-files-list",
      "--owner",
      "o",
      "--repo",
      "r",
      "--pull",
      "7",
      "--all",
      "--json",
    )
    expect(all.json.missing).toEqual([{ field: "patch", why: "hub removes it from every api answer" }, ...gaps()])
    expect((await cli("work", "api", "issues-search", "--page", "1", "--json")).json.missing).toEqual(gaps())
  })
})
