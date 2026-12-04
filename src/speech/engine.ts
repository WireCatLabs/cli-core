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
import { readSharedSpeech, SPEECH_COMMAND } from "./shared-setting.js"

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
   * The profile's own section, never a CLI's shared defaults. Each setting it leaves unset comes from the shared speech
   * setting, `wcat models speech` (owner, 2026-12-03).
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
  /** The command runs with `--offline`: a service chosen for transcription is refused before any audio is read. */
  offline?: boolean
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

/** Where a transcription setting came from: the profile's config, the shared speech setting, or neither. */
export type TranscribeLevel = "profile" | "shared" | "default"

export interface TranscriptionEngine {
  name: TranscribeEngineName
  /** Where the engine was chosen; `default` is the local model nobody chose. */
  chosenIn?: TranscribeLevel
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
  /** Where the engine, the model and the address came from, as the messages say it. */
  where: { engine: string; model: string | undefined; address: string; settings: string },
  reason: string,
): TranscriptionFailure | undefined => {
  const { rerun, toLocal } = commands
  const local = `transcribe on this computer (the service is chosen in ${where.engine})`
  if (reason === "transcription.no-key")
    return fixed(
      reason,
      `${label} needs a key and none is stored for ${host} (${where.address}); store it`,
      cloud.keyCommand ?? null,
      true,
    )
  if (reason === "auth.failed")
    return fixed(reason, `${label} refused the key; store the right one`, cloud.keyCommand ?? null, true)
  if (reason === "transcription.quota-exhausted")
    return fixed(
      reason,
      `${label}: the account has no credit or spend limit left; top it up on the service's billing page, or ${local}`,
      toLocal,
      true,
    )
  if (reason === "transcription.model-unknown")
    return fixed(
      reason,
      commands.unsetModel
        ? `${label} does not know that speech model, set in ${where.model}; go back to the default one`
        : `${label} does not know its default speech model, or the address (${where.address}) is not its base URL, ` +
            `which usually ends in /v1; set ${where.settings}, or ${local}`,
      commands.unsetModel ?? toLocal,
      true,
    )
  if (reason === "access.denied")
    return fixed(
      reason,
      `${label} refused the request: the key's project may not use the model, or the region is not served; choose ` +
        `another model, or ${local}`,
      toLocal,
      true,
    )
  if (reason === "transcription.too-large")
    return fixed(reason, `${label} refused a piece of the recording as too large; ${local}`, toLocal, false)
  if (reason === "network.failed")
    return fixed(
      reason,
      `${host} (${where.address}) could not be reached; check the connection and the address ` +
        `(\`${commands.showAddress}\`), then run it again`,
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

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== ""

const UNSET = { value: undefined, level: "default" } as const

/**
 * The engine a profile transcribes recordings with: the local speech model, or the user's own OpenAI-compatible
 * service when `transcribe_engine` is `openai`. Each setting is the profile's own, else the shared speech setting's.
 * Every refusal comes before any recording is read: a model not downloaded, the voice detector missing, no key, local
 * only on, a read-only process.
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
  const own = deps.configured
  // Read only when the profile leaves a setting to it, so a profile that names all three is not stopped by it.
  const shared =
    own.transcribe_engine === "local" ||
    (isSet(own.transcribe_engine) && isSet(own.transcribe_model) && isSet(own.transcribe_url))
      ? undefined
      : readSharedSpeech(deps.env)
  const pick = (mine: unknown, common: unknown): { value: unknown; level: TranscribeLevel } =>
    isSet(mine) ? { value: mine, level: "profile" } : isSet(common) ? { value: common, level: "shared" } : UNSET
  const engine = pick(own.transcribe_engine, shared?.engine)
  const toLocal =
    engine.level === "shared" ? `${SPEECH_COMMAND} set local` : command("config set transcribe_engine local")
  const name = nameOf(engine.value, command("config set transcribe_engine local"))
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
      chosenIn: engine.level,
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
  if (deps.offline)
    throw new CliError(
      "permission_error",
      `--offline keeps recordings on this computer, and ${engine.level === "shared" ? "the shared speech setting" : "the profile's config"} sends them to a transcription service (transcribe_engine ${name}); run it without --offline to send them, or transcribe on this computer: \`${toLocal}\``,
      { reason: "offline.refused" },
    )
  const model = pick(own.transcribe_model, shared?.model)
  const address = pick(own.transcribe_url, shared?.base_url)
  const fromShared = [engine, model, address].some(({ level }) => level === "shared")
  const sharedNote = `, as the shared speech setting chose (\`${SPEECH_COMMAND} show\`)`
  let cloud: CloudSpeech | null
  try {
    cloud = speech.cloudSpeech({
      app: deps.app,
      env: deps.env,
      keyring: deps.keyring,
      profile: deps.profile,
      settings: {
        configured: { transcribeWith: name, transcribeModel: model.value, transcribeUrl: address.value },
      },
      notify: fromShared ? (line) => deps.notify(`${line}${sharedNote}`) : deps.notify,
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.cutter ? { cutter: deps.cutter } : {}),
    })
  } catch (error) {
    // A refusal before any audio (no key, local only, read-only) must still say the shared setting chose the service
    // or its address; a refused profile address is the profile's, whatever chose the engine.
    if (!isCliError(error)) throw error
    if (error.details.reason === "model.address-refused" && address.level === "profile") throw error
    const note =
      engine.level === "shared"
        ? `the shared speech setting chose this service, and \`${toLocal}\` keeps recordings on this computer`
        : address.level === "shared"
          ? `the shared speech setting chose this address (\`${SPEECH_COMMAND} show\`)`
          : undefined
    if (!note) throw error
    throw new CliError(error.code, `${error.message}; ${note}`, error.details)
  }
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
  const levelText = (level: TranscribeLevel) =>
    level === "shared" ? "the shared speech setting" : "the profile's config"
  const where = {
    engine: levelText(engine.level),
    model: model.level === "default" ? undefined : levelText(model.level),
    address:
      address.level !== "default"
        ? `its address is set in ${levelText(address.level)}`
        : new URL(cloud.baseUrl).origin === "https://api.openai.com"
          ? "OpenAI's own address"
          : "the shared AI model's address",
    settings:
      engine.level === "shared"
        ? `the shared speech setting's --model or --base-url (\`${SPEECH_COMMAND} set openai\`)`
        : "transcribe_model or transcribe_url",
  }
  const sharedBaseUrl = shared?.base_url ? ` --base-url ${shared.base_url}` : ""
  return {
    name,
    chosenIn: engine.level,
    label,
    recognition: cloud.recognition,
    recognize: (audio, options) => cloud.recognize(audio, deps.bundle ? { bundle: true } : options),
    failure: (error, rerun) => {
      const reason = isCliError(error) && typeof error.details.reason === "string" ? error.details.reason : ""
      const commands = {
        rerun: command(rerun),
        toLocal,
        unsetModel:
          model.level === "profile"
            ? command("config unset transcribe_model")
            : model.level === "shared"
              ? `${SPEECH_COMMAND} set openai${sharedBaseUrl}`
              : undefined,
        showAddress:
          address.level === "profile"
            ? command("config show")
            : address.level === "shared"
              ? `${SPEECH_COMMAND} show`
              : "wcat models ai show",
      }
      if (reason === "model.not-downloaded")
        return fixed(
          reason,
          "the voice detector is missing or broken on this computer; download it again",
          download(deps.model),
          true,
        )
      return cloudFailure(cloud, label, host, commands, where, reason) ?? audioFailure(reason, commands.rerun)
    },
  }
}
