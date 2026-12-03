import { CliError } from "@wirecat/cli-base"
import * as v from "valibot"
import { OPENAI_URL } from "../embeddings/remote.js"
import { type AiSetting, aiSettingPath, readAiSetting } from "../models/ai.js"
import { modelAddressAllowed } from "../models/endpoint.js"
import { readSharedSection, writeSharedSection } from "../store/shared-config.js"
import { TRANSCRIBE_ENGINES } from "./engine-names.js"

const SECTION = "speech"

/** `models speech` lives in wcat alone, so every tool's errors name wcat's. */
export const SPEECH_COMMAND = "wcat models speech"

// A model or address beside `local` would wait unseen and send a profile's openai audio there.
const shape = v.pipe(
  v.strictObject({
    engine: v.picklist(TRANSCRIBE_ENGINES),
    model: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))),
    base_url: v.optional(v.pipe(v.string(), v.check(modelAddressAllowed))),
  }),
  v.check((setting) => setting.engine === "openai" || (setting.model === undefined && setting.base_url === undefined)),
)

/**
 * The owner's transcription choice for every WireCat tool: the engine, and for `openai` the model and the service's
 * address. A profile's own `transcribe_engine`, `transcribe_model` or `transcribe_url` wins over it, field by field.
 */
export type SharedSpeechSetting = v.InferOutput<typeof shape>

/** Never the value itself in the refusal: a hand-edited address may carry a key. */
export const readSharedSpeech = (env: NodeJS.ProcessEnv): SharedSpeechSetting | undefined => {
  const path = aiSettingPath(env)
  const section = readSharedSection(path, SECTION)
  if (section === undefined || section === null) return undefined
  const checked = v.safeParse(shape, section)
  if (checked.success) return checked.output
  // The check across fields has no path: what is wrong is the model or address kept beside local.
  const beside = ["model", "base_url"].find((field) => (section as Record<string, unknown>)[field] !== undefined)
  const field = v.getDotPath(checked.issues[0]) ?? beside ?? "engine"
  throw new CliError(
    "configuration_error",
    `the shared speech setting in ${path} is invalid (speech.${field}); ` +
      `choose it again, or clear it: \`${SPEECH_COMMAND} unset\``,
    { reason: "ai.setting-invalid" },
  )
}

export const writeSharedSpeech = (env: NodeJS.ProcessEnv, setting: SharedSpeechSetting | undefined): void =>
  writeSharedSection(aiSettingPath(env), SECTION, setting)

/** What `models speech set` was given, checked; `local` takes neither a model nor an address. */
export const sharedSpeechOf = (given: { engine: string; model?: string; baseUrl?: string }): SharedSpeechSetting => {
  const engine = given.engine.trim()
  if (!TRANSCRIBE_ENGINES.some((one) => one === engine))
    throw new CliError("validation_error", `the engine is local or openai: \`${SPEECH_COMMAND} set local\``, {
      reason: "transcription.engine",
    })
  if (engine === "local" && (given.model !== undefined || given.baseUrl !== undefined))
    throw new CliError(
      "validation_error",
      `--model and --base-url are for an openai engine; local uses the speech model each tool downloads: ` +
        `\`${SPEECH_COMMAND} set local\`, or \`${SPEECH_COMMAND} set openai --base-url <address>\` for a service`,
      { reason: "transcription.engine" },
    )
  const model = given.model?.trim()
  const baseUrl = given.baseUrl?.trim().replace(/\/+$/, "")
  const checked = v.safeParse(shape, {
    engine,
    ...(model === undefined ? {} : { model }),
    ...(baseUrl === undefined ? {} : { base_url: baseUrl }),
  })
  if (checked.success) return checked.output
  const field = v.getDotPath(checked.issues[0])
  throw new CliError(
    "validation_error",
    field === "base_url"
      ? "this address is not allowed: use https, or http only on this computer, without a user name, key or query in " +
          `it, such as \`${SPEECH_COMMAND} set openai --base-url https://speech.example.com/v1\``
      : `name the model, 1 to 200 characters, such as \`${SPEECH_COMMAND} set openai --model whisper-1\``,
    { reason: field === "base_url" ? "model.address-refused" : "ai.setting-invalid" },
  )
}

/** The address when neither a profile nor the shared speech setting names one: the shared AI model's, else OpenAI's. */
export const fallbackSpeechAddress = (setting: AiSetting | undefined): string =>
  setting?.provider === "openai" && setting.base_url ? setting.base_url : OPENAI_URL

export const fallbackSpeechAddressOf = (env: NodeJS.ProcessEnv): string =>
  fallbackSpeechAddress(readAiSetting(aiSettingPath(env)))
