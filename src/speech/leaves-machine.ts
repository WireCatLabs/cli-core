import { CliError } from "@wirecat/cli-base"
import type { ElsewhereContext } from "../cli/effects.js"
import { TRANSCRIBE_ENGINES, type TranscribeEngineName } from "./engine-names.js"
import { readSharedSpeech, type SharedSpeechSetting } from "./shared-setting.js"

export const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== ""

/**
 * The shared speech setting where the profile leaves one of its transcription settings to it: a profile that
 * transcribes locally, or names the engine, the model and the address, is not stopped by a broken shared file.
 */
export const sharedSpeechFor = (
  own: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
): SharedSpeechSetting | undefined =>
  own.transcribe_engine === "local" ||
  (isSet(own.transcribe_engine) && isSet(own.transcribe_model) && isSet(own.transcribe_url))
    ? undefined
    : readSharedSpeech(env)

export const engineNameOf = (value: unknown, command: string): TranscribeEngineName => {
  if (!isSet(value)) return "local"
  const known = TRANSCRIBE_ENGINES.find((engine) => engine === value)
  if (known) return known
  throw new CliError("validation_error", `transcribe_engine is local or openai — \`${command}\``, {
    reason: "transcription.engine",
  })
}

/**
 * The `when` of `processesElsewhereWhen` for a command that transcribes with `transcriptionEngine`: whether this run's
 * engine sends the audio to a service. The profile's `transcribe_engine` wins, else `wcat models speech`, else the
 * local model. `profileSettings: false` is for a CLI with no `transcribe_*` settings of its own, which hands
 * `transcriptionEngine` an empty `configured`. A setting that cannot be read counts as leaving: the run refuses it.
 */
export const speechLeavesMachine =
  ({ profileSettings = true }: { profileSettings?: boolean } = {}) =>
  ({ env, configured }: ElsewhereContext): boolean => {
    const own = profileSettings ? configured : {}
    try {
      const engine = isSet(own.transcribe_engine) ? own.transcribe_engine : sharedSpeechFor(own, env)?.engine
      return engineNameOf(engine, "transcribe_engine") !== "local"
    } catch {
      return true
    }
  }
