import { CliError, type KeyringStore } from "@wirecat/cli-base"
import type { Settings } from "../cli/settings.js"
import { type Fetch, OPENAI_URL } from "../embeddings/remote.js"
import { type AiSetting, aiKeys, aiOrigin, aiSettingPath, readAiSetting } from "../models/ai.js"
import { modelAddressAllowed, onThisComputer } from "../models/endpoint.js"
import { localOnly, localOnlyRefusal } from "../models/local-only.js"
import { type AppIdentity, readOnlyLockOf, readOnlyRefusal } from "../ports/app.js"
import { typedCommand } from "../runs/scope.js"
import type { Pcm } from "./decode.js"
import { OPENAI_TRANSCRIBE_MODEL } from "./models.js"
import type { SpeechCutter, TimedText } from "./recognize.js"

export interface CloudSpeechDeps {
  app: AppIdentity
  env: NodeJS.ProcessEnv
  keyring?: KeyringStore | undefined
  /**
   * The profile's settings. Only the profile's own `transcribeWith: "openai"` turns cloud speech on, never the shared
   * defaults: sending a business's calls away is decided for one profile at a time. `transcribeUrl` is the service's
   * address, when the profile sets one.
   */
  settings: Pick<Settings, "configured">
  /** The profile the refusals' commands name; the run's when not given. */
  profile?: string | undefined
  /** Called once, before the first audio leaves the computer, with the line the run shows on stderr. */
  notify: (line: string) => void
  fetch?: Fetch
  signal?: AbortSignal | undefined
  /** The voice detector model that cuts the speech into pieces; the shared models directory's when not given. */
  vadModel?: string
  /** A test's voice detector in place of the real one, which needs its model file and engine. */
  cutter?: (vadModel: string) => SpeechCutter
}

export interface CloudSpeech {
  /**
   * One channel's speech as timed pieces. Each stretch of speech is sent alone, at most ten minutes, under the
   * provider's 25 MB per request; `bundle` sends fewer, longer pieces when the turns do not matter.
   */
  recognize(audio: Pcm, options?: { bundle?: boolean }): Promise<TimedText[]>
  /** What a host keeps with the transcript: `openai`, or the host name of a compatible service, and the model. */
  recognition: { engine: string; model: string }
  /** The address the audio goes to: the profile's `transcribe_url`, the shared AI model's `--base-url`, or OpenAI's. */
  baseUrl: string
  /** The address came from the profile's `transcribe_url`, not from the shared AI model. */
  ownAddress?: boolean
  /** False only for a compatible service on this computer. */
  leavesComputer: boolean
  /**
   * The exact command that stores the key for this address and changes nothing else. Optional so a host's own fake of
   * `cloudSpeech` still fits; without it a key failure names no command.
   */
  keyCommand?: string
  /** @deprecated Never set: `keyCommand` stores the key alone. */
  keyChangesModel?: boolean
}

/**
 * The profile's own `transcribe_url`, checked. A value that is not an allowed address is refused, never skipped: the
 * audio would go to another service than the one the owner meant. The refusal shows no more than its scheme and host,
 * since a hand-edited address may carry a key.
 */
const ownAddressOf = (value: unknown, toLocal: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined
  const given = typeof value === "string" ? value.trim().replace(/\/+$/, "") : ""
  if (modelAddressAllowed(given)) return given
  const url = URL.canParse(given) ? new URL(given) : undefined
  const shown = url?.host && ["https:", "http:"].includes(url.protocol) ? ` (${url.protocol}//${url.host})` : ""
  throw new CliError(
    "validation_error",
    `transcribe_url${shown} is refused: it has to be an https address, or http only on this computer, without a user ` +
      `name, key or query in it. Set it again, or transcribe on this computer: \`${toLocal}\``,
    { reason: "model.address-refused" },
  )
}

const sharedAddressOf = (setting: AiSetting | undefined): string =>
  setting?.provider === "openai" && setting.base_url ? setting.base_url : OPENAI_URL

/** `models ai keys` lives in wcat alone, so a call or meeting CLI names wcat's. */
const keyCommandOf = (origin: string): string => `wcat models ai keys set ${origin}`

/**
 * Speech to text by an OpenAI-compatible `/audio/transcriptions`, for a host that transcribes recordings (calls,
 * meetings). `null` unless the profile set `transcribeWith` to `openai`: the default is a local model and nothing
 * leaves the computer. Refuses, before any audio is read, in a read-only process, with local only on for an address
 * off this computer, and without a key for the address.
 */
export const cloudSpeech = (deps: CloudSpeechDeps): CloudSpeech | null => {
  const { configured } = deps.settings
  if (configured.transcribeWith !== "openai") return null
  const own = ownAddressOf(
    configured.transcribeUrl,
    typedCommand(deps.app.command, "config set transcribe_engine local", deps.profile),
  )
  const baseUrl = own ?? sharedAddressOf(readAiSetting(aiSettingPath(deps.env)))
  const origin = aiOrigin({ provider: "openai", base_url: baseUrl })
  const host = new URL(origin).host
  const official = origin === "https://api.openai.com"
  const leavesComputer = !onThisComputer(baseUrl)
  const lock = readOnlyLockOf(deps.app, deps.env)
  if (lock && leavesComputer) throw readOnlyRefusal(lock, `send audio to ${host}`)
  if (leavesComputer && localOnly(deps.env)) throw localOnlyRefusal("the recordings", host)
  const apiKey = aiKeys(deps.app, deps.env, deps.keyring).read(origin)?.key
  const setKey = keyCommandOf(origin)
  if (!apiKey && leavesComputer)
    throw new CliError(
      "authentication_error",
      `no key for ${host} — \`${setKey}\`${official ? ", or OPENAI_API_KEY" : ""}`,
      { reason: "transcription.no-key" },
    )
  const configuredModel = configured.transcribeModel
  const model =
    typeof configuredModel === "string" && configuredModel.trim() ? configuredModel.trim() : OPENAI_TRANSCRIBE_MODEL
  let told = false
  return {
    baseUrl,
    ownAddress: own !== undefined,
    leavesComputer,
    keyCommand: setKey,
    recognition: { engine: official ? "openai" : host, model },
    recognize: async (audio, options = {}) => {
      if (!told) {
        told = true
        deps.notify(
          leavesComputer
            ? `the recordings' audio leaves this computer: it goes to ${host} (${model}) to be transcribed`
            : `the recordings' audio goes to ${host} on this computer (${model}) to be transcribed`,
        )
      }
      const { transcribeOpenAI } = await import("./openai.js")
      return transcribeOpenAI(audio, {
        apiKey: apiKey ?? "",
        model,
        baseUrl,
        label: official ? "OpenAI" : host,
        keyHint: setKey,
        env: deps.env,
        ...(options.bundle ? { bundle: true } : {}),
        ...(deps.vadModel ? { vadModel: deps.vadModel } : {}),
        ...(deps.cutter ? { cutter: deps.cutter } : {}),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
    },
  }
}
