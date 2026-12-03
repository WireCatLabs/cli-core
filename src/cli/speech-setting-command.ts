import { isCliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { aiKeys, aiOrigin, aiSettingPath } from "../models/ai.js"
import { onThisComputer } from "../models/endpoint.js"
import { refuseOffComputer } from "../models/local-only.js"
import type { AppIdentity } from "../ports/app.js"
import { OPENAI_TRANSCRIBE_MODEL } from "../speech/models.js"
import {
  fallbackSpeechAddressOf,
  readSharedSpeech,
  type SharedSpeechSetting,
  sharedSpeechOf,
  writeSharedSpeech,
} from "../speech/shared-setting.js"
import { readSharedSection } from "../store/shared-config.js"
import { type AiModelCommandOptions, ownerOnly } from "./ai-model-command.js"
import { grantsAuthority, LOCAL_READ, LOCAL_WRITE, NO_EFFECTS } from "./effects.js"
import { itemOf } from "./envelope.js"

const GROUP = "models speech"

// A broken section must not stop the owner from replacing or clearing it.
const previous = (env: NodeJS.ProcessEnv): SharedSpeechSetting | undefined => {
  try {
    return readSharedSpeech(env)
  } catch (error) {
    if (isCliError(error) && error.details.reason === "ai.setting-invalid") return undefined
    throw error
  }
}

// Whether a key is stored is a hint: a computer whose keyring does not answer still shows and saves the setting.
const storedKey = (app: AppIdentity, options: AiModelCommandOptions, origin: string) => {
  try {
    const key = aiKeys(app, options.env(), options.keyring).read(origin)
    return { stored: key !== undefined, source: key?.source ?? null }
  } catch (error) {
    if (!isCliError(error) || error.details.reason !== "keyring.unreachable") throw error
    options.diagnostic(`the keyring did not answer, so whether a key is stored for ${origin} is not known`)
    return { stored: null, source: null }
  }
}

/**
 * What every tool does with a profile that sets none of its own transcription settings. The address comes from the
 * same reading a run makes, so a broken AI model section fails here as it would there.
 */
const view = (app: AppIdentity, options: AiModelCommandOptions, setting: SharedSpeechSetting | undefined) => {
  const env = options.env()
  if (setting?.engine !== "openai")
    return {
      engine: "local",
      chosen: setting !== undefined,
      model: null,
      base_url: null,
      address_from: null,
      origin: null,
      leaves_computer: false,
      key: { stored: false, source: null },
    }
  const baseUrl = setting.base_url ?? fallbackSpeechAddressOf(env)
  const origin = aiOrigin({ provider: "openai", base_url: baseUrl })
  const leaves = !onThisComputer(baseUrl)
  const key = leaves ? storedKey(app, options, origin) : { stored: false, source: null }
  return {
    engine: "openai",
    chosen: true,
    model: setting.model ?? OPENAI_TRANSCRIBE_MODEL,
    base_url: baseUrl,
    address_from: setting.base_url ? "speech" : origin === "https://api.openai.com" ? "openai" : "ai-model",
    origin,
    leaves_computer: leaves,
    key,
  }
}

/**
 * `models speech`: how every WireCat tool transcribes recordings, kept in the shared config beside the AI model. A
 * profile's own `transcribe_engine`, `transcribe_model` or `transcribe_url` wins over it, setting by setting.
 */
export const speechSettingCommand = (app: AppIdentity, options: AiModelCommandOptions): Command => {
  const speech = annotate(new Command("speech"), { effects: NO_EFFECTS }).description(
    "how every WireCat tool transcribes recordings, unless a profile sets its own: on this computer or by a service",
  )
  annotate(speech.command("show"), {
    effects: LOCAL_READ,
    output: { entity: "speech_setting" },
    examples: [`${app.command} ${GROUP} show`],
  })
    .summary("show how every tool transcribes recordings")
    .description("the shared transcription engine, its model and address, and whether a key is stored for it")
    .action(function (this: Command) {
      options.output(itemOf(view(app, options, readSharedSpeech(options.env()))), this)
    })
  // Where every tool's recordings go and what the owner pays for: only the owner chooses it.
  grantsAuthority(
    annotate(speech.command("set"), {
      effects: LOCAL_WRITE,
      mcp: false,
      output: { entity: "speech_setting", view: "chosen" },
      examples: [
        `${app.command} ${GROUP} set local`,
        `${app.command} ${GROUP} set openai`,
        `${app.command} ${GROUP} set openai --base-url https://speech.example.com/v1 --model whisper-large-v3`,
      ],
    }),
  )
    .summary("transcribe recordings on this computer, or by an OpenAI-compatible service")
    .description(
      "choose how every WireCat tool transcribes recordings: local keeps the audio on this computer; openai sends it " +
        "to OpenAI or a service that works like it. A profile's own transcribe_* settings still win. The key is " +
        "stored apart: models ai keys set <address>",
    )
    .argument("<engine>", "local or openai")
    .option("--model <model>", `the service's speech model; ${OPENAI_TRANSCRIBE_MODEL} when absent`)
    .option(
      "--base-url <url>",
      "the service's address, usually ending in /v1; https, or http only on this computer. The shared AI model's " +
        "address, else OpenAI's, when absent",
    )
    .option("--from-app", "you did this in WireCat Desktop")
    .action(function (this: Command, engine: string, given: { model?: string; baseUrl?: string }) {
      const env = options.env()
      ownerOnly(this, env, "set", GROUP)
      const setting = sharedSpeechOf({ engine, ...given })
      const shown = view(app, options, setting)
      if (shown.base_url) refuseOffComputer(env, shown.base_url, "the recordings")
      const before = previous(env)
      writeSharedSpeech(env, setting)
      if (shown.leaves_computer && shown.base_url) {
        options.diagnostic(
          `recordings of every profile that does not set its own transcription now leave this computer for ${
            new URL(shown.base_url).host
          }`,
        )
        if (shown.key.stored === false)
          options.diagnostic(
            `no key is stored for ${shown.origin}: \`${app.command} models ai keys set ${shown.origin}\``,
          )
      }
      options.output(itemOf({ ...shown, changed: JSON.stringify(before) !== JSON.stringify(setting) }), this)
    })
  grantsAuthority(
    annotate(speech.command("unset"), {
      effects: LOCAL_WRITE,
      mcp: false,
      output: { entity: "speech_setting", view: "off" },
      examples: [`${app.command} ${GROUP} unset`],
    }),
  )
    .summary("go back to transcribing on this computer")
    .description("go back to transcribing on this computer; a stored key stays until models ai keys remove")
    .option("--from-app", "you did this in WireCat Desktop")
    .action(function (this: Command) {
      const env = options.env()
      ownerOnly(this, env, "unset", GROUP)
      const changed = (readSharedSection(aiSettingPath(env), "speech") ?? undefined) !== undefined
      writeSharedSpeech(env, undefined)
      options.output(itemOf({ ...view(app, options, undefined), changed }), this)
    })
  return speech
}
