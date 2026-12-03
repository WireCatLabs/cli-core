import type { TranscriptionEngine, TranscriptionEngineDeps } from "./engine.js"
import type { TranscribeEngineName } from "./engine-names.js"

/**
 * The engine `wcat models speech set` chose for every tool, `local` when unset: for a host that runs its own local
 * pipeline and calls `transcriptionEngine` only for a service, so a profile with no `transcribe_engine` follows it.
 */
export const sharedTranscribeEngine = async (env: NodeJS.ProcessEnv): Promise<TranscribeEngineName> =>
  (await import("./shared-setting.js")).readSharedSpeech(env)?.engine ?? "local"

/**
 * The engine's code loads on first use: every command of a CLI pays for what the package's entry loads, and only
 * `meetings transcribe` needs this.
 */
export const transcriptionEngine = async (deps: TranscriptionEngineDeps): Promise<TranscriptionEngine> =>
  (await import("./engine.js")).transcriptionEngine(deps)
