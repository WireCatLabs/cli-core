import { mkdtempSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { memoryKeyring } from "@wirecat/cli-base/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { aiKeys, aiSettingOf, aiSettingPath, writeAiSetting } from "../models/ai.js"
import { writeSharedSection } from "../store/shared-config.js"
import { type TranscriptionEngineDeps, transcriptionEngine } from "./engine.js"
import { sharedTranscribeEngine } from "./engine-lazy.js"
import { SAMPLE_RATE, type SpeechCutter } from "./recognize.js"
import { writeSharedSpeech } from "./shared-setting.js"

const app = { command: "beeline", appName: "beeline-cli", envPrefix: "BEELINE", description: "", version: "1" }
const KEY = "sk-synthetic-engine-41c9"

const machine = () => {
  const root = mkdtempSync(join(tmpdir(), "speech-engine-"))
  return {
    WIRECAT_STATE_DIR: root,
    WIRECAT_CONFIG_DIR: join(root, "wirecat"),
    MESSAGING_STORE: join(root, "store.db"),
    BEELINE_CONFIG_DIR: join(root, "config"),
    BEELINE_STATE_DIR: join(root, "state"),
  } as NodeJS.ProcessEnv
}

/** Two stretches of synthetic speech, found where they are; no real detector or recording. */
const cutter = (): SpeechCutter => ({
  cut: () => [
    { start: 0.5, end: 1.5 },
    { start: 3, end: 4 },
  ],
  free: () => {},
})

const silence = { samples: new Float32Array(SAMPLE_RATE * 5), rate: SAMPLE_RATE }

let server: Server | undefined
afterEach(() => server?.close())

/** A fake OpenAI-compatible `/v1/audio/transcriptions` on this computer. */
const fakeService = async (answer: (request: IncomingMessage, response: ServerResponse) => void) => {
  const seen: { path: string; authorization: string | undefined; model: string | undefined }[] = []
  const listening = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => {
      body += chunk.toString("latin1")
    })
    request.on("end", () => {
      seen.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        model: /name="model"\r\n\r\n([^\r]+)/.exec(body)?.[1],
      })
      answer(request, response)
    })
  })
  server = listening
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve))
  const port = (listening.address() as AddressInfo).port
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1` }
}

const json = (status: number, body: unknown) => (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

const setUp = (
  configured: TranscriptionEngineDeps["configured"],
  options: { baseUrl?: string; key?: boolean } = {},
) => {
  const env = machine()
  const keyring = memoryKeyring()
  if (options.baseUrl)
    writeAiSetting(
      aiSettingPath(env),
      aiSettingOf({ provider: "openai", model: "gpt-5-mini", baseUrl: options.baseUrl }),
    )
  if (options.key) aiKeys(app, env, keyring).write(new URL(options.baseUrl ?? "https://api.openai.com").origin, KEY)
  const notify = vi.fn()
  const deps: TranscriptionEngineDeps = {
    app,
    profile: "work",
    env,
    keyring,
    configured,
    model: "gigaam-v3",
    notify,
    cutter: () => cutter(),
  }
  return { deps, notify }
}

const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(CliError)
  return error
}

describe("the engine a profile transcribes with", () => {
  it("**is the local model unless the profile sets openai**, and names the download when it is missing", () => {
    const { deps } = setUp({})
    expect(() => transcriptionEngine(deps)).toThrow(
      "the speech model gigaam-v3 is not on this computer; download it once: `beeline models download gigaam-v3`",
    )
    const local = transcriptionEngine({ ...deps, speech: { isInstalled: () => true } })
    expect(local).toMatchObject({ name: "local", label: "the local model gigaam-v3" })
  })

  it("**follows the shared speech setting** when the profile sets nothing, and its errors name that level", async () => {
    const service = await fakeService(json(429, { error: { code: "insufficient_quota" } }))
    const { deps, notify } = setUp({})
    writeSharedSpeech(deps.env, { engine: "openai", model: "whisper-large-v3", base_url: service.baseUrl })
    const engine = transcriptionEngine(deps)

    expect(engine).toMatchObject({ name: "openai", chosenIn: "shared", recognition: { model: "whisper-large-v3" } })
    const failure = engine.failure(await failureOf(engine.recognize(silence)), "meetings transcribe id:1")
    expect(failure).toMatchObject({ fix: "wcat models speech set local", stopsRun: true })
    expect(failure?.message).toContain("chosen in the shared speech setting")
    expect(notify.mock.calls[0]?.[0]).toContain("as the shared speech setting chose (`wcat models speech show`)")
    const unknown = engine.failure(
      new CliError("validation_error", "any", { reason: "transcription.model-unknown" }),
      "meetings transcribe id:1",
    )
    expect(unknown?.fix).toBe(`wcat models speech set openai --base-url ${service.baseUrl}`)
    expect(unknown?.message).toContain("set in the shared speech setting")
  })

  it("**lets the profile win setting by setting** over the shared one", () => {
    const { deps } = setUp({ transcribe_model: "whisper-1", transcribe_url: "https://own.example.test/v1" })
    writeSharedSpeech(deps.env, { engine: "openai", model: "shared-model", base_url: "https://shared.example.test/v1" })
    aiKeys(app, deps.env, deps.keyring).write("https://own.example.test", KEY)
    const engine = transcriptionEngine(deps)
    expect(engine).toMatchObject({ chosenIn: "shared", label: "own.example.test (whisper-1)" })
    const network = engine.failure(
      new CliError("validation_error", "any", { reason: "network.failed" }),
      "meetings transcribe id:2",
    )
    expect(network?.message).toContain("its address is set in the profile's config")
    expect(network?.message).toContain("(`beeline work config show`)")

    const local = transcriptionEngine({
      ...setUp({ transcribe_engine: "local" }).deps,
      speech: { isInstalled: () => true },
    })
    expect(local).toMatchObject({ name: "local", chosenIn: "profile" })
  })

  it("**tells a host with its own local pipeline which engine the shared setting chose**", async () => {
    const { deps } = setUp({})
    expect(await sharedTranscribeEngine(deps.env)).toBe("local")
    writeSharedSpeech(deps.env, { engine: "openai" })
    expect(await sharedTranscribeEngine(deps.env)).toBe("openai")
  })

  it("**refuses a broken shared setting** with the command that clears it, and a fully set profile never reads it", () => {
    const { deps } = setUp({})
    writeSharedSection(aiSettingPath(deps.env), "speech", { engine: "openai", base_url: `https://u:${KEY}@x.test` })
    const refused = (() => {
      try {
        transcriptionEngine(deps)
      } catch (error) {
        return String(error)
      }
    })()
    expect(refused).toContain("`wcat models speech unset`")
    expect(refused).not.toContain(KEY)
    const own = { transcribe_engine: "local" }
    expect(transcriptionEngine({ ...deps, configured: own, speech: { isInstalled: () => true } }).name).toBe("local")
    aiKeys(app, deps.env, deps.keyring).write("https://own.example.test", KEY)
    const full = {
      transcribe_engine: "openai",
      transcribe_model: "whisper-1",
      transcribe_url: "https://own.example.test/v1",
    }
    expect(transcriptionEngine({ ...deps, configured: full })).toMatchObject({ name: "openai", chosenIn: "profile" })
  })

  it("**refuses a model or address kept beside a shared local engine**, which a profile's openai would use", () => {
    const { deps } = setUp({ transcribe_engine: "openai" })
    writeSharedSection(aiSettingPath(deps.env), "speech", { engine: "local", base_url: "https://hidden.example.test" })
    expect(() => transcriptionEngine(deps)).toThrow("(speech.base_url); choose it again, or clear it")
  })

  it("**names the shared setting** when only the address or the model came from it", async () => {
    const { deps, notify } = setUp({ transcribe_engine: "openai" })
    writeSharedSpeech(deps.env, { engine: "openai", base_url: "https://shared.example.test/v1" })
    expect(() => transcriptionEngine(deps)).toThrow(
      "the shared speech setting chose this address (`wcat models speech show`)",
    )

    const service = await fakeService(json(200, { text: "тест" }))
    const { deps: own } = setUp({ transcribe_engine: "openai", transcribe_url: service.baseUrl })
    writeSharedSpeech(own.env, { engine: "openai", model: "whisper-large-v3" })
    await transcriptionEngine({ ...own, notify }).recognize(silence)
    expect(notify.mock.calls.at(-1)?.[0]).toContain("as the shared speech setting chose (`wcat models speech show`)")
  })

  it("**says the shared setting chose the service** when it refuses before any audio, with its way back", () => {
    const { deps } = setUp({})
    writeSharedSpeech(deps.env, { engine: "openai" })
    expect(() => transcriptionEngine(deps)).toThrow(
      "the shared speech setting chose this service, and `wcat models speech set local` keeps recordings",
    )
  })

  it("**under --offline refuses a service, shared or the profile's, before any audio**, and keeps local working", () => {
    const { deps, notify } = setUp({})
    writeSharedSpeech(deps.env, { engine: "openai" })
    expect(() => transcriptionEngine({ ...deps, offline: true })).toThrow(
      "--offline keeps recordings on this computer, and the shared speech setting sends them to a transcription " +
        "service (transcribe_engine openai); run it without --offline to send them, or transcribe on this computer: " +
        "`wcat models speech set local`",
    )
    const own = { ...deps, offline: true, configured: { transcribe_engine: "openai" } }
    expect(() => transcriptionEngine(own)).toThrow("`beeline work config set transcribe_engine local`")
    const local = { ...deps, offline: true, configured: { transcribe_engine: "local" } }
    expect(transcriptionEngine({ ...local, speech: { isInstalled: () => true } }).name).toBe("local")
    expect(notify).not.toHaveBeenCalled()
  })

  it("**refuses an engine it does not know**, naming the command that sets it back", () => {
    const { deps } = setUp({ transcribe_engine: "whisper" })
    expect(() => transcriptionEngine(deps)).toThrow("`beeline work config set transcribe_engine local`")
  })

  it("**sends the speech to the user's own compatible service**, with the profile's model, and says so once", async () => {
    const service = await fakeService(json(200, { text: "алло, это тест" }))
    const { deps, notify } = setUp(
      { transcribe_engine: "openai", transcribe_model: "whisper-large-v3" },
      { baseUrl: service.baseUrl },
    )
    const engine = transcriptionEngine(deps)

    expect(engine).toMatchObject({
      name: "openai",
      label: `${new URL(service.baseUrl).host} (whisper-large-v3)`,
      recognition: { engine: new URL(service.baseUrl).host, model: "whisper-large-v3" },
    })
    expect(await engine.recognize(silence)).toEqual([
      { start: 0.5, end: 1.5, text: "алло, это тест" },
      { start: 3, end: 4, text: "алло, это тест" },
    ])
    expect(service.seen.map(({ path, model }) => [path, model])).toEqual([
      ["/v1/audio/transcriptions", "whisper-large-v3"],
      ["/v1/audio/transcriptions", "whisper-large-v3"],
    ])
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it("**sends the stored key and never shows it**; a refused key names the exact command that stores it", async () => {
    const service = await fakeService(json(401, { error: { code: "invalid_api_key", message: `bad ${KEY}` } }))
    const { deps, notify } = setUp({ transcribe_engine: "openai" }, { baseUrl: service.baseUrl, key: true })
    const engine = transcriptionEngine(deps)
    const error = await failureOf(engine.recognize(silence))
    const failure = engine.failure(error, "meetings transcribe id:4494")

    expect(service.seen[0]?.authorization).toBe(`Bearer ${KEY}`)
    expect(failure).toEqual({
      reason: "auth.failed",
      message:
        `${new URL(service.baseUrl).host} (gpt-transcribe) refused the key; store the right one: ` +
        `\`wcat models ai keys set ${new URL(service.baseUrl).origin}\``,
      fix: `wcat models ai keys set ${new URL(service.baseUrl).origin}`,
      stopsRun: true,
    })
    expect(JSON.stringify([failure, notify.mock.calls, String(error)])).not.toContain(KEY)
  })

  it("**says the quota is used up** and how to go on with the local model", async () => {
    const service = await fakeService(json(429, { error: { code: "insufficient_quota" } }))
    const { deps } = setUp({ transcribe_engine: "openai" }, { baseUrl: service.baseUrl })
    const engine = transcriptionEngine(deps)
    const failure = engine.failure(await failureOf(engine.recognize(silence)), "meetings transcribe id:1")

    expect(failure).toMatchObject({
      reason: "transcription.quota-exhausted",
      fix: "beeline work config set transcribe_engine local",
      stopsRun: true,
    })
    expect(failure?.message).toContain("no credit or spend limit left")
    expect(service.seen).toHaveLength(1)
  })

  it("**lists a piece refused as too large against that recording alone**, and the run goes on", async () => {
    const service = await fakeService(json(413, { error: { type: "invalid_request_error" } }))
    const { deps } = setUp({ transcribe_engine: "openai" }, { baseUrl: service.baseUrl })
    const engine = transcriptionEngine(deps)
    const failure = engine.failure(await failureOf(engine.recognize(silence)), "meetings transcribe id:1")

    expect(failure).toMatchObject({ reason: "transcription.too-large", stopsRun: false })
    expect(failure?.message).toContain("refused a piece of the recording as too large")
  })

  it("**without a key for an address off this computer, refuses before any audio**, naming wcat's command", () => {
    const { deps } = setUp({ transcribe_engine: "openai" })
    expect(() => transcriptionEngine(deps)).toThrow(
      "no key for api.openai.com — `wcat models ai keys set https://api.openai.com`, or OPENAI_API_KEY",
    )
  })

  it("**sends to the profile's transcribe_url**, and an unreachable one points at the profile's config", async () => {
    const service = await fakeService(json(200, { text: "алло" }))
    const { deps } = setUp(
      { transcribe_engine: "openai", transcribe_url: service.baseUrl },
      { baseUrl: "https://shared.example.test/v1" },
    )
    const engine = transcriptionEngine(deps)

    expect(engine.label).toBe(`${new URL(service.baseUrl).host} (gpt-transcribe)`)
    await engine.recognize(silence)
    expect(service.seen[0]?.path).toBe("/v1/audio/transcriptions")
    const failure = engine.failure(
      new CliError("validation_error", "any", { reason: "network.failed" }),
      "meetings transcribe id:7",
    )
    expect(failure?.message).toContain("(`beeline work config show`)")
  })

  it("**names the network, the rate limit and an unreadable format** with the command that runs the recording again", () => {
    const { deps } = setUp({ transcribe_engine: "openai" }, { key: true })
    const engine = transcriptionEngine(deps)
    const failed = (reason: string) =>
      engine.failure(new CliError("validation_error", "any", { reason }), "meetings transcribe id:7")

    expect(failed("network.failed")).toMatchObject({
      fix: "beeline work meetings transcribe id:7",
      stopsRun: true,
    })
    expect(failed("network.failed")?.message).toContain("api.openai.com (OpenAI's own address) could not be reached")
    expect(failed("provider.rate-limited")?.message).toContain("api.openai.com (gpt-transcribe) is limiting")
    expect(failed("audio.unreadable")).toMatchObject({ stopsRun: false, fix: null })
    expect(failed("audio.needs-ffmpeg")?.message).toContain("install ffmpeg")
    expect(failed("transcription.model-unknown")).toMatchObject({
      fix: "beeline work config set transcribe_engine local",
      stopsRun: true,
    })
    expect(failed("transcription.model-unknown")?.message).toContain("transcribe_url")
    const named = transcriptionEngine({ ...deps, configured: { ...deps.configured, transcribe_model: "whisper-9" } })
    expect(
      named.failure(new CliError("validation_error", "any", { reason: "transcription.model-unknown" }), "any"),
    ).toMatchObject({ fix: "beeline work config unset transcribe_model" })
    expect(failed("network.failed")?.message).toContain("`wcat models ai show`")
    expect(engine.failure(new Error("library text"), "meetings transcribe id:7")).toBeUndefined()
  })

  it("**without the voice detector, refuses before any audio goes out**, naming the download", () => {
    const { deps } = setUp({ transcribe_engine: "openai" }, { key: true })
    const { cutter: _, ...real } = deps
    expect(() => transcriptionEngine(real)).toThrow("`beeline models download gigaam-v3`")
  })

  it("**in bundle mode needs no voice detector and sends each piece the host gives as one request**", async () => {
    const service = await fakeService(json(200, { text: "встреча началась" }))
    const { deps } = setUp({ transcribe_engine: "openai" }, { baseUrl: service.baseUrl })
    const { cutter: _, model: __, ...real } = deps
    const engine = transcriptionEngine({ ...real, bundle: true })

    expect(await engine.recognize(silence)).toEqual([{ start: 0, end: 5, text: "встреча началась" }])
    expect(service.seen).toHaveLength(1)
  })

  it("**asks for a local model by name** when the profile transcribes locally and none is given", () => {
    const { deps } = setUp({ transcribe_engine: "local" })
    const { model: _, ...unnamed } = deps
    expect(() => transcriptionEngine(unnamed)).toThrow("name the local speech model with --model")
  })
})
