import { existsSync } from "node:fs"
import { CliError, isCliError, type KeyringStore } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { typedCommand } from "../runs/scope.js"
import { type CloudSpeech, type CloudSpeechDeps, cloudSpeech } from "./cloud.js"
import type { Pcm } from "./decode.js"
import { TRANSCRIBE_ENGINES, type TranscribeEngineName } from "./engine-names.js"
import { isInstalled, modelsDirectory, vadPath } from "./install.js"
import { localSpeechRecognitionModel, recognizeLocalPieces } from "./local.js"
import { DEFAULT_ORDER, findModel } from "./models.js"
import type { TimedText } from "./recognize.js"

export interface TranscriptionSpeech {
  findModel: typeof findModel
  isInstalled: typeof isInstalled
  modelsDirectory: typeof modelsDirectory
  localSpeechRecognitionModel: typeof localSpeechRecognitionModel
  recognizeLocalPieces: typeof recognizeLocalPieces
  cloudSpeech: typeof cloudSpeech
  vadPath: typeof vadPath
  existsSync: (path: string) => boolean
}

export interface TranscriptionEngineDeps {
  app: AppIdentity
  profile: string | undefined
  env: NodeJS.ProcessEnv
  keyring?: KeyringStore | undefined
  /**
   * The profile's own section, never the shared defaults: sending a business's recordings away is decided for one
   * profile at a time.
   */
  configured: { transcribe_engine?: unknown; transcribe_model?: unknown; transcribe_url?: unknown }
  /** The local speech model; needed when the engine is local. */
  model?: string | undefined
  /**
   * The host sends pieces of at most ten minutes itself, each one request, and keeps no turns inside a piece: no
   * voice detector is needed, so none is asked for.
   */
  bundle?: boolean
  /** Called once, before the first audio leaves the computer. */
  notify: (line: string) => void
  signal?: AbortSignal | undefined
  /** A test's speech functions in place of the real ones, which need models hundreds of MB large. */
  speech?: Partial<TranscriptionSpeech> | undefined
  fetch?: CloudSpeechDeps["fetch"]
  cutter?: CloudSpeechDeps["cutter"]
}

export interface TranscriptionFailure {
  reason: string
  /** Fixed wording built from the reason: the engine, the cause and what to do; never a provider's or library's text. */
  message: string
  /** The exact command that fixes the cause, or that runs the recording again; `null` when no command can. */
  fix: string | null
  /** The same cause refuses every other recording too, so the run stops instead of listing it again for each. */
  stopsRun: boolean
}

export interface TranscriptionEngine {
  name: TranscribeEngineName
  /** Who hears the audio, as errors name it: `the local model gigaam-v3`, `api.openai.com (gpt-transcribe)`. */
  label: string
  recognition: { engine: string; model: string; version?: string }
  recognize(audio: Pcm, options?: { bundle?: boolean }): Promise<TimedText[]>
  /**
   * What a failed recording says, for an error this module knows; `undefined` for any other. `rerun` is the
   * command's words that run this one recording again, such as `meetings transcribe id:12`.
   */
  failure(error: unknown, rerun: string): TranscriptionFailure | undefined
}

const isEngine = (value: unknown): value is TranscribeEngineName =>
  TRANSCRIBE_ENGINES.some((engine) => engine === value)

const nameOf = (value: unknown, command: string): TranscribeEngineName => {
  if (value === undefined || value === null || value === "") return "local"
  if (isEngine(value)) return value
  throw new CliError("validation_error", `transcribe_engine is local or openai — \`${command}\``, {
    reason: "transcription.engine",
  })
}

const fixed = (reason: string, message: string, fix: string | null, stopsRun: boolean): TranscriptionFailure => ({
  reason,
  message: fix ? `${message}: \`${fix}\`` : message,
  fix,
  stopsRun,
})

/** The decoder's limits hold for every engine, so neither another engine nor a rerun helps. */
const audioFailure = (reason: string, rerun: string): TranscriptionFailure | undefined => {
  if (reason === "audio.needs-ffmpeg")
    return fixed(
      reason,
      "the recording is in a format only ffmpeg reads; install ffmpeg, then run it again",
      rerun,
      false,
    )
  if (reason === "audio.unreadable")
    return fixed(reason, "the recording's audio format cannot be read; it was left as it is", null, false)
  if (reason === "audio.empty") return fixed(reason, "the recording has no audio; it was left as it is", null, false)
  if (reason === "audio.too-long" || reason === "file.too-large")
    return fixed(
      reason,
      "the recording is longer or larger than one transcription reads; it was left as it is",
      null,
      false,
    )
  return undefined
}

const cloudFailure = (
  cloud: CloudSpeech,
  label: string,
  host: string,
  commands: { rerun: string; toLocal: string; unsetModel: string | undefined; showAddress: string },
  reason: string,
): TranscriptionFailure | undefined => {
  const { rerun, toLocal } = commands
  if (reason === "transcription.no-key")
    return fixed(
      reason,
      `${label} needs a key and none is stored for ${host}; store it`,
      cloud.keyCommand ?? null,
      true,
    )
  if (reason === "auth.failed")
    return fixed(reason, `${label} refused the key; store the right one`, cloud.keyCommand ?? null, true)
  if (reason === "transcription.quota-exhausted")
    return fixed(
      reason,
      `${label}: the account has no credit or spend limit left; top it up on the service's billing page, or ` +
        "transcribe on this computer",
      toLocal,
      true,
    )
  if (reason === "transcription.model-unknown")
    return fixed(
      reason,
      commands.unsetModel
        ? `${label} does not know that speech model; go back to the default one`
        : `${label} does not know its default speech model, or the address is not its base URL, which usually ends in ` +
            "/v1; set transcribe_model or transcribe_url, or transcribe on this computer",
      commands.unsetModel ?? toLocal,
      true,
    )
  if (reason === "access.denied")
    return fixed(
      reason,
      `${label} refused the request: the key's project may not use the model, or the region is not served; choose ` +
        "another model with transcribe_model, or transcribe on this computer",
      toLocal,
      true,
    )
  if (reason === "transcription.too-large")
    return fixed(
      reason,
      `${label} refused a piece of the recording as too large; transcribe it on this computer`,
      toLocal,
      false,
    )
  if (reason === "network.failed")
    return fixed(
      reason,
      `${host} could not be reached; check the connection and the address (\`${commands.showAddress}\`), then run ` +
        "it again",
      rerun,
      true,
    )
  if (reason === "provider.rate-limited")
    return fixed(reason, `${label} is limiting the requests; wait a few minutes, then run it again`, rerun, true)
  if (reason === "provider.unavailable")
    return fixed(reason, `${label} is unavailable; run it again later`, rerun, true)
  if (reason === "provider.refused" || reason === "provider.invalid-response")
    return fixed(reason, `${label} answered with an error for this recording; run it again`, rerun, false)
  return undefined
}

/**
 * The engine a profile transcribes recordings with: the local speech model, or the user's own OpenAI-compatible
 * service when the profile sets `transcribe_engine openai`. Every refusal comes before any recording is read: a model
 * not downloaded, the voice detector missing, no key, local only on, a read-only process.
 */
export const transcriptionEngine = (deps: TranscriptionEngineDeps): TranscriptionEngine => {
  const speech: TranscriptionSpeech = {
    findModel,
    isInstalled,
    modelsDirectory,
    localSpeechRecognitionModel,
    recognizeLocalPieces,
    cloudSpeech,
    vadPath,
    existsSync,
    ...deps.speech,
  }
  const command = (words: string) => typedCommand(deps.app.command, words, deps.profile)
  const toLocal = command("config set transcribe_engine local")
  const name = nameOf(deps.configured.transcribe_engine, toLocal)
  const directory = speech.modelsDirectory(deps.env)
  const download = (model = DEFAULT_ORDER[0]) => typedCommand(deps.app.command, `models download ${model}`, "")
  if (name === "local") {
    if (!deps.model)
      throw new CliError(
        "validation_error",
        `name the local speech model with --model; see \`${typedCommand(deps.app.command, "models list", "")}\``,
      )
    const model = deps.model
    const chosen = speech.findModel(model)
    if (!chosen)
      throw new CliError(
        "validation_error",
        `no speech model ${model}; see \`${typedCommand(deps.app.command, "models list", "")}\``,
      )
    if (!speech.isInstalled(chosen, directory))
      throw new CliError(
        "not_found",
        `the speech model ${model} is not on this computer; download it once: \`${download(model)}\``,
        { reason: "model.not-downloaded" },
      )
    const local = speech.localSpeechRecognitionModel(model)
    const label = `the local model ${model}`
    return {
      name,
      label,
      recognition: { engine: local.engine, model: local.model, version: local.version },
      recognize: (audio) =>
        speech.recognizeLocalPieces(model, audio, {
          env: deps.env,
          ...(deps.signal ? { signal: deps.signal } : {}),
        }),
      failure: (error, rerun) => {
        const reason = isCliError(error) && typeof error.details.reason === "string" ? error.details.reason : ""
        if (reason === "model.not-downloaded")
          return fixed(
            reason,
            `${label} is missing or broken on this computer; download it again`,
            download(model),
            true,
          )
        return audioFailure(reason, command(rerun))
      },
    }
  }
  const cloud = speech.cloudSpeech({
    app: deps.app,
    env: deps.env,
    keyring: deps.keyring,
    profile: deps.profile,
    settings: {
      configured: {
        transcribeWith: deps.configured.transcribe_engine,
        transcribeModel: deps.configured.transcribe_model,
        transcribeUrl: deps.configured.transcribe_url,
      },
    },
    notify: deps.notify,
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.cutter ? { cutter: deps.cutter } : {}),
  })
  if (!cloud) throw new CliError("configuration_error", "transcribe_engine openai did not choose a service")
  const host = new URL(cloud.baseUrl).host
  const label = `${host} (${cloud.recognition.model})`
  if (!deps.bundle && !deps.cutter && !speech.existsSync(speech.vadPath(directory)))
    throw new CliError(
      "not_found",
      `the voice detector that finds the speech before it goes to ${host} is not on this computer; it comes with ` +
        `any local speech model: \`${download(deps.model)}\``,
      { reason: "model.not-downloaded" },
    )
  return {
    name,
    label,
    recognition: cloud.recognition,
    recognize: (audio, options) => cloud.recognize(audio, deps.bundle ? { bundle: true } : options),
    failure: (error, rerun) => {
      const reason = isCliError(error) && typeof error.details.reason === "string" ? error.details.reason : ""
      const commands = {
        rerun: command(rerun),
        toLocal,
        unsetModel: deps.configured.transcribe_model ? command("config unset transcribe_model") : undefined,
        showAddress: cloud.ownAddress ? command("config show") : "wcat models ai show",
      }
      if (reason === "model.not-downloaded")
        return fixed(
          reason,
          "the voice detector is missing or broken on this computer; download it again",
          download(deps.model),
          true,
        )
      return cloudFailure(cloud, label, host, commands, reason) ?? audioFailure(reason, commands.rerun)
    },
  }
}
