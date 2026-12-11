import { processStreams, type Streams } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { movedRunStore } from "../store/path.js"

/**
 * `env` with the run's own store when `movedRunStore` says so, said once on stderr. The process's own env is changed
 * in place, so what the run starts (a serve, a worker, a notification after the command) opens the same store.
 */
export const keepOffOwnersStore = (
  app: Pick<AppIdentity, "command" | "envPrefix">,
  env: NodeJS.ProcessEnv,
  say: (line: string) => void,
  ownerHome?: string,
): NodeJS.ProcessEnv => {
  const folder = movedRunStore(app, env, ownerHome)
  if (folder === undefined) return env
  say(
    `${app.command}: this run's folders are moved but the shared store's are not, so it keeps its own WireCat store ` +
      `in ${folder} — set WIRECAT_STATE_DIR to choose the store`,
  )
  if (env !== process.env) return { ...env, WIRECAT_STATE_DIR: folder }
  process.env.WIRECAT_STATE_DIR = folder
  return env
}

/** `run()`'s options with the run's own store; `ownerHome` lets a test name a temp folder as the owner's home. */
export const withOwnStore = <O extends { env?: NodeJS.ProcessEnv; streams?: Streams; ownerHome?: unknown }>(
  app: Pick<AppIdentity, "command" | "envPrefix">,
  options: O,
): O => {
  const env = keepOffOwnersStore(
    app,
    options.env ?? process.env,
    (line) => (options.streams ?? processStreams).diagnostic(line),
    typeof options.ownerHome === "string" ? options.ownerHome : undefined,
  )
  return options.env === undefined || env === options.env ? options : { ...options, env }
}
