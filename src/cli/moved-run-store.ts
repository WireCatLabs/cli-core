import { processStreams, type Streams } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { movedRunStore, movedStoreState } from "../store/path.js"

/**
 * `env` with the run's own store when `movedRunStore` says so, and the tool's own state when `movedStoreState` says
 * so, each said once on stderr. The process's own env is changed in place, so what the run starts (a serve, a worker,
 * a notification after the command) opens the same folders.
 */
export const keepOffOwnersStore = (
  app: Pick<AppIdentity, "command" | "appName" | "envPrefix">,
  env: NodeJS.ProcessEnv,
  say: (line: string) => void,
  ownerHome?: string,
): NodeJS.ProcessEnv => {
  const folder = movedRunStore(app, env, ownerHome)
  const store = folder === undefined ? env : set(env, "WIRECAT_STATE_DIR", folder)
  if (folder !== undefined)
    say(
      `${app.command}: this run's folders are moved but the shared store's are not, so it keeps its own WireCat store ` +
        `in ${folder} — set WIRECAT_STATE_DIR to choose the store`,
    )
  const state = movedStoreState(app, store, ownerHome)
  if (state === undefined) return store
  const name = `${app.envPrefix}_STATE_DIR`
  say(
    `${app.command}: this run's shared store is in a temp folder but its own state is not, so it keeps its runs, ` +
      `schedules and locks in ${state} — set ${name} to choose its state folder`,
  )
  return set(store, name, state)
}

const set = (env: NodeJS.ProcessEnv, name: string, value: string): NodeJS.ProcessEnv => {
  if (env !== process.env) return { ...env, [name]: value }
  process.env[name] = value
  return env
}

/** `run()`'s options with the run's own store; `ownerHome` lets a test name a temp folder as the owner's home. */
export const withOwnStore = <O extends { env?: NodeJS.ProcessEnv; streams?: Streams; ownerHome?: unknown }>(
  app: Pick<AppIdentity, "command" | "appName" | "envPrefix">,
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
