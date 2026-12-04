import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { captureStreams, type KeyringStore, memoryKeyring } from "@wirecat/cli-base"
import { Command } from "commander"
import { PNG } from "pngjs"
import { describe, expect, it, vi } from "vitest"
import { ocrImage } from "../attachments/ocr.js"
import { aiImageReader, aiKeys, aiSettingPath, aiTextReader } from "../models/ai.js"
import { aiModelCommand } from "./ai-model-command.js"
import { commandsCommand } from "./commands-command.js"
import type { Body } from "./envelope.js"
import { run as runProgram } from "./program.js"

const app = { command: "fixture", appName: "fixture", envPrefix: "FIXTURE", description: "synthetic", version: "1.0.0" }
const KEY = "synthetic-owner-key"

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const chat = (text: string) =>
  answer(200, { choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { total_tokens: 7 } })

const fixture = (
  extra: NodeJS.ProcessEnv = {},
  fetch?: typeof globalThis.fetch,
  keyring: KeyringStore = memoryKeyring(),
) => {
  const root = mkdtempSync(join(tmpdir(), "ai-model-"))
  const env: NodeJS.ProcessEnv = {
    WIRECAT_STATE_DIR: root,
    WIRECAT_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "store.db"),
    ...extra,
  }
  const answers: Body[] = []
  const lines: string[] = []
  let piped: string | undefined
  const run = (stdin: string | undefined, ...words: string[]) => {
    piped = stdin
    const ai = aiModelCommand(app, {
      env: () => env,
      keyring,
      stdin: () => (piped === undefined ? undefined : Readable.from([piped])),
      ...(fetch ? { fetch } : {}),
      output: (body) => answers.push(body),
      diagnostic: (line) => lines.push(line),
    })
    return new Command("fixture").addCommand(ai).parseAsync(["ai", ...words], { from: "user" })
  }
  const last = () => {
    const body = answers.at(-1)
    return body && "item" in body ? (body.item as Record<string, unknown>) : {}
  }
  return { env, run, last, lines, answers, keyring, root }
}

describe("models ai", () => {
  it("shows nothing chosen until the owner sets a model", async () => {
    const { run, last } = fixture()

    await run(undefined, "show")

    expect(last()).toMatchObject({ provider: null, model: null, images: false, key: { stored: false } })
  })

  it("keeps the key for the address it was set with, and never prints it", async () => {
    const { run, last, lines, answers, env, keyring } = fixture()

    await run(
      KEY,
      "set",
      "openai",
      "--model",
      "openai/gpt-4o-mini",
      "--base-url",
      "https://openrouter.ai/api/v1/",
      "--secret-stdin",
    )

    expect(last()).toMatchObject({
      provider: "openai",
      base_url: "https://openrouter.ai/api/v1",
      origin: "https://openrouter.ai",
      key: { stored: true, source: "keyring" },
      changed: true,
    })
    expect(aiKeys(app, env, keyring).read("https://openrouter.ai")?.key).toBe(KEY)
    expect(aiKeys(app, env, keyring).read("http://openrouter.ai")).toBeUndefined()
    expect(aiKeys(app, env, keyring).read("https://api.openai.com")).toBeUndefined()
    expect(JSON.stringify(answers) + lines.join("\n")).not.toContain(KEY)
  })

  it("refuses plain http to another computer, and allows it on this one", async () => {
    const { run, last } = fixture()

    for (const address of ["http://192.168.1.5:11434/v1", "http://localhost.evil.com/v1", "http://127.0.0.1.nip.io/v1"])
      await expect(run(undefined, "set", "openai", "--model", "m", "--base-url", address)).rejects.toMatchObject({
        details: { reason: "model.address-refused" },
      })
    await run(undefined, "set", "openai", "--model", "m", "--base-url", "http://localhost:1234/v1")
    expect(last()).toMatchObject({ origin: "http://localhost:1234" })
  })

  it("lets images go only to the model the owner agreed to, and says they leave the computer", async () => {
    const { run, last, lines } = fixture()

    await run(undefined, "set", "anthropic", "--model", "claude-haiku-4-5", "--allow-remote")
    expect(last()).toMatchObject({ images: true })
    expect(lines.join("\n")).toContain("leave this computer")

    await run(KEY, "set", "anthropic", "--model", "claude-haiku-4-5", "--secret-stdin")
    expect(last()).toMatchObject({ images: false, changed: true })

    await run(undefined, "set", "anthropic", "--model", "claude-sonnet-4-5", "--allow-remote")
    await run(undefined, "revoke")
    expect(last()).toMatchObject({ provider: "anthropic", images: false, changed: true })
    await run(undefined, "revoke")
    expect(last()).toMatchObject({ changed: false })
  })

  it("revokes only for the owner, and says when no model is chosen", async () => {
    const agent = fixture({ CLAUDECODE: "1" })
    await agent.run(undefined, "set", "anthropic", "--model", "m", "--allow-remote", "--from-app")
    await expect(agent.run(undefined, "revoke")).rejects.toMatchObject({ details: { reason: "ai.owner-only" } })

    await expect(fixture().run(undefined, "revoke")).rejects.toMatchObject({ details: { reason: "ai.not-set" } })
  })

  it("replaces a broken section instead of refusing to touch it", async () => {
    const { run, last, env } = fixture()
    mkdirSync(dirname(aiSettingPath(env)), { recursive: true })
    writeFileSync(aiSettingPath(env), JSON.stringify({ ai: { provider: "gemini", model: "x" } }))

    await expect(run(undefined, "show")).rejects.toMatchObject({ details: { reason: "ai.setting-invalid" } })
    await run(undefined, "set", "anthropic", "--model", "m")
    expect(last()).toMatchObject({ provider: "anthropic" })
  })

  it("removes a key, and says when an older one still answers for that address", async () => {
    const { run, last, lines } = fixture({ FIXTURE_ANTHROPIC_API_KEY: "synthetic-env-key" })
    await run(KEY, "set", "anthropic", "--model", "m", "--secret-stdin")

    await run(undefined, "remove")

    expect(last()).toMatchObject({ origin: "https://api.anthropic.com", removed: true, still_found: "environment" })
    expect(lines.join("\n")).toContain("still found in environment")
    await expect(run(undefined, "remove", "localhost:11434")).rejects.toMatchObject({ code: "validation_error" })
  })

  it("keys set stores a key for an address alone, leaving the chosen model as it is", async () => {
    const { run, last, answers, env, keyring } = fixture()
    await run(undefined, "set", "anthropic", "--model", "m")
    const before = readFileSync(aiSettingPath(env), "utf8")

    await run(KEY, "keys", "set", "https://speech.example.test/v1")

    expect(last()).toMatchObject({ origin: "https://speech.example.test", stored: true })
    expect(aiKeys(app, env, keyring).read("https://speech.example.test")?.key).toBe(KEY)
    expect(readFileSync(aiSettingPath(env), "utf8")).toBe(before)
    expect(JSON.stringify(answers)).not.toContain(KEY)

    await run(undefined, "keys", "remove", "https://speech.example.test/v1")

    expect(last()).toMatchObject({ origin: "https://speech.example.test", removed: true, still_found: null })
    expect(readFileSync(aiSettingPath(env), "utf8")).toBe(before)
  })

  it("keys remove takes a key from the file store when the keyring does not answer, and says what it could not check", async () => {
    const locked = {
      get: () => {
        throw new Error("synthetic keyring is locked")
      },
      set: () => {
        throw new Error("synthetic keyring is locked")
      },
      delete: () => {
        throw new Error("synthetic keyring is locked")
      },
    }
    const { run, last, lines } = fixture({}, undefined, locked)
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    try {
      await run(KEY, "keys", "set", "https://speech.example.test")
      expect(last()).toMatchObject({ source: "file" })

      await run(undefined, "keys", "remove", "https://speech.example.test")
      expect(last()).toEqual({
        origin: "https://speech.example.test",
        removed: true,
        removed_from: ["file"],
        still_found: null,
        keyring_answered: false,
      })
      expect(lines.join("\n")).toContain("removed the key for https://speech.example.test from file")
      expect(lines.join("\n")).toContain("the OS keyring did not answer")

      lines.length = 0
      await run(undefined, "keys", "remove", "https://speech.example.test")
      expect(last()).toMatchObject({ removed: false, removed_from: [], keyring_answered: false })
      expect(lines.join("\n")).toContain("no key for https://speech.example.test was in the file store")
    } finally {
      stderr.mockRestore()
    }
  })

  it("keys remove says so when no key was stored", async () => {
    const { run, last, lines } = fixture()
    await run(undefined, "keys", "remove", "https://speech.example.test")
    expect(last()).toEqual({
      origin: "https://speech.example.test",
      removed: false,
      removed_from: [],
      still_found: null,
      keyring_answered: true,
    })
    expect(lines).toContain("no key was stored for https://speech.example.test; nothing was removed")
  })

  it("keys set keeps a key for a service on this computer too", async () => {
    const { run, env, keyring } = fixture()
    await run(KEY, "keys", "set", "http://127.0.0.1:8000/v1")
    expect(aiKeys(app, env, keyring).read("http://127.0.0.1:8000")?.key).toBe(KEY)
  })

  it("keys set refuses plain http off this computer, an empty key and an agent", async () => {
    const { run } = fixture()
    await expect(run(KEY, "keys", "set", "http://speech.example.test")).rejects.toMatchObject({
      details: { reason: "model.address-refused" },
    })
    for (const address of [`https://user:${KEY}@speech.example.test`, `https://speech.example.test/?key=${KEY}`]) {
      const refused = run(KEY, "keys", "set", address)
      await expect(refused).rejects.toThrow("`fixture models ai keys set https://speech.example.test`")
      await expect(refused).rejects.not.toThrow(KEY)
    }
    await expect(run("  ", "keys", "set", "https://speech.example.test")).rejects.toThrow("no key was given")
    await expect(run(KEY, "keys", "set", "speech.example.test")).rejects.toThrow("https://host")

    const agent = fixture({ CLAUDECODE: "1" })
    for (const verb of ["set", "remove"])
      await expect(agent.run(KEY, "keys", verb, "https://speech.example.test")).rejects.toMatchObject({
        details: { reason: "ai.owner-only" },
      })
    await agent.run(KEY, "keys", "set", "https://speech.example.test", "--from-app")
    expect(agent.last()).toMatchObject({ stored: true })
    await expect(run(KEY, "keys", "set", "http://u:k@127.0.0.1:8000/v1")).rejects.toThrow(
      "`fixture models ai keys set http://127.0.0.1:8000`",
    )
  })

  it("refuses an agent, unless Desktop says the owner clicked", async () => {
    const { run, last } = fixture({ CLAUDECODE: "1" })

    await expect(run(undefined, "set", "anthropic", "--model", "m")).rejects.toMatchObject({
      details: { reason: "ai.owner-only" },
    })
    await run(undefined, "set", "anthropic", "--model", "m", "--from-app")
    expect(last()).toMatchObject({ provider: "anthropic" })
  })

  it("unsets the model and keeps the key", async () => {
    const { run, last, env, keyring } = fixture()
    await run(KEY, "set", "anthropic", "--model", "m", "--secret-stdin")

    await run(undefined, "unset")

    expect(last()).toMatchObject({ changed: true, key_kept: true })
    expect(aiKeys(app, env, keyring).read("https://api.anthropic.com")?.key).toBe(KEY)
    expect(JSON.parse(readFileSync(aiSettingPath(env), "utf8")).ai).toBeUndefined()
  })

  it.each([
    [401, "ai.key-rejected"],
    [402, "ai.no-credit"],
    [404, "ai.model-unknown"],
    [429, "ai.rate-limited"],
    [503, "ai.provider-error"],
    [400, "ai.failed"],
  ])("check reads a %i as %s, without the provider's text", async (status, reason) => {
    const fetch = vi.fn(async () => answer(status, { error: { message: `echo ${KEY}` } }))
    const { run, last, answers } = fixture({}, fetch)
    await run(KEY, "set", "openai", "--model", "gpt-4o-mini", "--secret-stdin")

    await run(undefined, "check")

    expect(last()).toMatchObject({ ok: false, reason })
    expect(JSON.stringify(answers)).not.toContain(KEY)
  })

  it("check says the key is missing before it sends anything, and ok when the model answers", async () => {
    const fetch = vi.fn(async () => chat("OK"))
    const { run, last } = fixture({}, fetch)
    await run(undefined, "set", "openai", "--model", "gpt-4o-mini")

    await run(undefined, "check")
    expect(last()).toMatchObject({ ok: false, reason: "ai.key-missing" })
    expect(fetch).not.toHaveBeenCalled()

    await run(undefined, "set", "ollama", "--model", "llava")
    await run(undefined, "check")
    expect(last()).toMatchObject({ ok: true, reason: "ai.ok", origin: "http://127.0.0.1:11434" })
  })
})

describe("aiImageReader", () => {
  const png = () => PNG.sync.write(new PNG({ width: 2, height: 2 }))

  it("says why it cannot read before any model is chosen or agreed to", async () => {
    const { run, env, keyring } = fixture()

    expect(aiImageReader({ app, env, keyring })).toEqual({ refused: "ai.not-set" })
    await run(undefined, "set", "openai", "--model", "gpt-4o-mini")
    expect(aiImageReader({ app, env, keyring })).toEqual({ refused: "ai.images-not-allowed" })
    await run(undefined, "set", "openai", "--model", "gpt-4o-mini", "--allow-remote")
    expect(aiImageReader({ app, env, keyring })).toEqual({ refused: "ai.key-missing" })
  })

  it("reads an image's text through the chosen model, sending the key only there", async () => {
    const fetch = vi.fn(async (_input: unknown, _init?: RequestInit) => chat("Invoice 42"))
    const { run, env, keyring } = fixture()
    await run(KEY, "set", "openai", "--model", "gpt-4o-mini", "--allow-remote", "--secret-stdin")

    const reader = aiImageReader({ app, env, keyring, fetch })
    if (!("pipeline" in reader)) throw new Error("no reader")
    const read = await ocrImage(png(), reader.pipeline)

    expect(reader.by).toBe("openai/gpt-4o-mini")
    expect(read).toMatchObject({ status: "extracted", text: "Invoice 42" })
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.openai.com/v1/chat/completions")
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${KEY}`)
  })
})

describe("aiTextReader", () => {
  it("sends text to the chosen model with no image consent, and says when it cannot", async () => {
    const fetch = vi.fn(async (_input: unknown, _init?: RequestInit) => chat("facts"))
    const { run, env, keyring } = fixture()
    expect(aiTextReader({ app, env, keyring })).toEqual({ refused: "ai.not-set" })
    await run(undefined, "set", "anthropic", "--model", "claude-haiku-4-5")
    expect(aiTextReader({ app, env, keyring })).toEqual({ refused: "ai.key-missing" })

    await run(KEY, "set", "openai", "--model", "gpt-4o-mini", "--secret-stdin")
    const reader = aiTextReader({ app, env, keyring, fetch })
    if ("refused" in reader) throw new Error(reader.refused)

    expect(reader).toMatchObject({ by: "openai/gpt-4o-mini", leavesComputer: true })
    expect(await reader.complete({ purpose: "sources", system: "s", prompt: "p", maxTokens: 10 })).toBe("facts")

    await run(undefined, "set", "ollama", "--model", "llama3.2")
    expect(aiTextReader({ app, env, keyring, fetch })).toMatchObject({ leavesComputer: false })
  })
})

// No messenger mounts models ai, so the shared lint never sees it; memo's does. "ai" is not yet a vocabulary noun.
it("passes the command lint, apart from the ai noun the vocabulary lacks", async () => {
  const streams = captureStreams()
  const models = new Command("models").description("models")
  models.addCommand(aiModelCommand(app, { env: () => ({}), output: () => undefined, diagnostic: () => undefined }))
  expect(
    await runProgram(
      ["commands", "--json"],
      { app, commands: () => [commandsCommand(app), models] },
      { streams, tty: false, env: {} },
    ),
  ).toBe(0)
  const folder = mkdtempSync(join(tmpdir(), "ai-lint-"))
  writeFileSync(join(folder, "commands.json"), streams.stdout.join(""))
  writeFileSync(join(folder, "overrides.json"), "[]")

  // From an empty folder, as a consumer runs it: inside this repository cli-dev also reads cli-core's own baseline.
  const lint = spawnSync(
    resolve("node_modules/.bin/cli-dev"),
    ["lint", "--commands", "commands.json", "--overrides", "overrides.json"],
    { encoding: "utf8", cwd: folder },
  )

  const found = `${lint.stdout}${lint.stderr}`
    .split("\n")
    .filter((line) => /^(high|medium|low)\s+\S+\s+models\b/.test(line))
  expect(found.map((line) => line.split(/\s+/).slice(0, 3).join(" "))).toEqual(["medium unknown-resource models"])
})
