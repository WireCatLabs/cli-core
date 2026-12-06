import { parseDuration } from "../domain/duration.js"
import { storePath } from "../store/path.js"
import { readSharedSection, sharedConfigPath, writeSharedSection } from "../store/shared-config.js"

/** Beside `ai` in the shared config, so every CLI on this computer reads the same bound. */
export const LONG_TIMEOUT_SECTION = "long_command_timeout"

export const longTimeoutPath = (env: NodeJS.ProcessEnv): string => sharedConfigPath(storePath(env), env)

/**
 * The owner's bound for a long command — a sync, hearing voice messages — where nobody set `--timeout`: at a
 * terminal, and for an agent whose client is not waiting on the call (a task, or a run it was told had started).
 * `undefined` keeps each kind's own default. A value that does not read as a duration fails the command, naming
 * the file.
 */
export const readLongTimeout = (env: NodeJS.ProcessEnv): number | undefined => {
  const path = longTimeoutPath(env)
  const value = readSharedSection(path, LONG_TIMEOUT_SECTION)
  if (value === undefined || value === null) return undefined
  return parseDuration(String(value), `${LONG_TIMEOUT_SECTION} in ${path}`)
}

export const writeLongTimeout = (env: NodeJS.ProcessEnv, value: string | undefined): void => {
  if (value !== undefined) parseDuration(value, LONG_TIMEOUT_SECTION)
  writeSharedSection(longTimeoutPath(env), LONG_TIMEOUT_SECTION, value)
}
