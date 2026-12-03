import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { brokenKeyring, type KeyringStore, memoryKeyring } from "@wirecat/cli-base"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { aiKeys, aiSettingPath } from "../models/ai.js"
import { writeLocalOnly } from "../models/local-only.js"
import type { Body } from "./envelope.js"
import { speechSettingCommand } from "./speech-setting-command.js"

const app = { command: "wcat", appName: "wcat", envPrefix: "WCAT", description: "synthetic", version: "1.0.0" }
const KEY = "synthetic-speech-key"

const fixture = (extra: NodeJS.ProcessEnv = {}, keyring: KeyringStore = memoryKeyring()) => {
  const root = mkdtempSync(join(tmpdir(), "speech-setting-"))
  const env: NodeJS.ProcessEnv = {
    WIRECAT_STATE_DIR: root,
    WIRECAT_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "store.db"),
    ...extra,
  }
  const answers: Body[] = []
  const lines: string[] = []
  const run = (...words: string[]) => {
    const speech = speechSettingCommand(app, {
      env: () => env,
      keyring,
      output: (body) => answers.push(body),
      diagnostic: (line) => lines.push(line),
    })
    return new Command("wcat").addCommand(speech).parseAsync(["speech", ...words], { from: "user" })
  }
  const last = () => {
    const body = answers.at(-1)
    return body && "item" in body ? (body.item as Record<string, unknown>) : {}
  }
  return { env, run, last, lines, keyring }
}

describe("models speech", () => {
  it("shows local until the owner chooses a service", async () => {
    const { run, last } = fixture()
    await run("show")
    expect(last()).toEqual({
      engine: "local",
      chosen: false,
      model: null,
      base_url: null,
      address_from: null,
      origin: null,
      leaves_computer: false,
      key: { stored: false, source: null },
    })
  })

  it("keeps a service for every tool, says the audio leaves, and names the key command when none is stored", async () => {
    const { run, last, lines, env, keyring } = fixture()
    await run("set", "openai", "--model", "whisper-large-v3", "--base-url", "https://speech.example.test/v1/")

    expect(last()).toMatchObject({
      engine: "openai",
      model: "whisper-large-v3",
      base_url: "https://speech.example.test/v1",
      address_from: "speech",
      leaves_computer: true,
      key: { stored: false },
      changed: true,
    })
    expect(lines.join("\n")).toContain("`wcat models ai keys set https://speech.example.test`")
    expect(JSON.parse(readFileSync(aiSettingPath(env), "utf8")).speech).toEqual({
      engine: "openai",
      model: "whisper-large-v3",
      base_url: "https://speech.example.test/v1",
    })

    aiKeys(app, env, keyring).write("https://speech.example.test", KEY)
    await run("show")
    expect(last()).toMatchObject({ key: { stored: true } })
    expect(JSON.stringify(last())).not.toContain(KEY)
  })

  it("refuses an address with a key in it without showing it, a model for local, and local only", async () => {
    const { run } = fixture()
    const refused = run("set", "openai", "--base-url", `https://u:${KEY}@speech.example.test/v1`)
    await expect(refused).rejects.toMatchObject({ details: { reason: "model.address-refused" } })
    await expect(refused).rejects.not.toThrow(KEY)
    await expect(run("set", "local", "--model", "m")).rejects.toThrow("--model and --base-url are for an openai engine")
    await expect(run("set", "whisper")).rejects.toThrow("`wcat models speech set local`")

    const strict = fixture()
    writeLocalOnly(strict.env, true)
    await expect(strict.run("set", "openai")).rejects.toThrow("local only is on")
    await strict.run("set", "openai", "--base-url", "http://127.0.0.1:8000/v1")
    expect(strict.last()).toMatchObject({ leaves_computer: false })
  })

  it("refuses an agent, unless Desktop says the owner clicked", async () => {
    const { run, last } = fixture({ CLAUDECODE: "1" })
    for (const words of [["set", "local"], ["unset"]])
      await expect(run(...words)).rejects.toMatchObject({ details: { reason: "ai.owner-only" } })
    await run("set", "openai", "--from-app")
    expect(last()).toMatchObject({ engine: "openai", address_from: "openai" })
  })

  it("follows the AI model's address, and says when nothing changed", async () => {
    const { run, last, env } = fixture()
    mkdirSync(dirname(aiSettingPath(env)), { recursive: true })
    writeFileSync(
      aiSettingPath(env),
      JSON.stringify({ ai: { provider: "openai", model: "gpt-5-mini", base_url: "https://gateway.example.test/v1" } }),
    )
    await run("set", "openai")
    expect(last()).toMatchObject({ address_from: "ai-model", origin: "https://gateway.example.test", changed: true })
    await run("set", "openai")
    expect(last()).toMatchObject({ changed: false })
  })

  it("still answers when the keyring does not, with whether a key is stored left unknown", async () => {
    const { run, last, lines } = fixture({}, brokenKeyring())
    await run("set", "openai", "--base-url", "https://speech.example.test/v1")
    expect(last()).toMatchObject({ engine: "openai", key: { stored: null, source: null } })
    expect(lines.join("\n")).toContain("the keyring did not answer")
    expect(lines.join("\n")).not.toContain("models ai keys set")
  })

  it("clears a broken section, and keeps the stored key", async () => {
    const { run, last, env, keyring } = fixture()
    aiKeys(app, env, keyring).write("https://api.openai.com", KEY)
    mkdirSync(dirname(aiSettingPath(env)), { recursive: true })
    writeFileSync(aiSettingPath(env), JSON.stringify({ speech: { engine: "cloud" } }))
    await expect(run("show")).rejects.toMatchObject({ details: { reason: "ai.setting-invalid" } })

    await run("unset")

    expect(last()).toMatchObject({ engine: "local", changed: true })
    expect(JSON.parse(readFileSync(aiSettingPath(env), "utf8")).speech).toBeUndefined()
    expect(aiKeys(app, env, keyring).read("https://api.openai.com")?.key).toBe(KEY)
  })
})
