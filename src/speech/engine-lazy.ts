import type { TranscriptionEngine, TranscriptionEngineDeps } from "./engine.js"

/**
 * The engine's code loads on first use: every command of a CLI pays for what the package's entry loads, and only
 * `meetings transcribe` needs this.
 */
export const transcriptionEngine = async (deps: TranscriptionEngineDeps): Promise<TranscriptionEngine> =>
  (await import("./engine.js")).transcriptionEngine(deps)
