import { realpathSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { resolvePaths } from "@wirecat/cli-base"

/** The folder the CLIs share: the store, its backups and the models. `WIRECAT_STATE_DIR` moves all of it. */
export const wirecatDirectory = (env: NodeJS.ProcessEnv = process.env, platform?: NodeJS.Platform): string =>
  resolvePaths({ appName: "WireCat", prefix: "WIRECAT", env, ...(platform ? { platform } : {}) }).state

/**
 * One file for every messenger and account. `MESSAGING_STORE` is read here and nowhere else: the
 * test sandbox and `bin/tg` point it away from the owner's real file. Not `messages.db`, the file of the schema
 * before this one: a build still installed would open that name and run its own migrations over these tables.
 */
export const storePath = (env: NodeJS.ProcessEnv = process.env): string =>
  env.MESSAGING_STORE ?? join(wirecatDirectory(env), "wirecat.db")

// The account's home from the user database, not HOME: the test sandbox moves HOME, and a worker thread's
// `os.homedir()` still answers the real one (the 2026-10-18 leak).
export const accountHome = (): string | undefined => {
  try {
    return userInfo().homedir
  } catch {
    return undefined
  }
}

/** Whether `file` is in the owner's real WireCat folder, whatever HOME or MESSAGING_STORE this process was given. */
export const inOwnerFolder = (file: string, home: string | undefined = accountHome()): boolean => {
  if (!home || file === ":memory:") return false
  return contains(wirecatDirectory({ HOME: home, USERPROFILE: home }), file)
}

const contains = (folder: string, path: string): boolean => {
  const within = (one: string, outer: string) => {
    const inside = relative(outer, one)
    return !(inside.startsWith("..") || isAbsolute(inside))
  }
  return within(resolve(path), folder) || within(settled(resolve(path)), settled(folder))
}

const tempFolders = (): string[] => [tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"])]

/**
 * Where a run with the tool's own folders moved (`<PREFIX>_STATE_DIR`, `_CACHE_DIR`, `_CONFIG_DIR`) keeps the shared
 * store when nothing moved that: a `wirecat-store` folder in its moved state folder, else the cache or config one.
 * `undefined` when the run keeps the store it would open: `WIRECAT_STATE_DIR` or `MESSAGING_STORE` chose it, no tool
 * folder moved, or that store is not the owner's real one. cli-testing's brief-list.ts moved only tg's folders and
 * wrote 50 invented messages into the owner's store (2026-12-11).
 */
export const movedRunStore = (
  app: { envPrefix: string },
  env: NodeJS.ProcessEnv,
  home: string | undefined = accountHome(),
): string | undefined => {
  if (app.envPrefix === "WIRECAT" || env.WIRECAT_STATE_DIR !== undefined || env.MESSAGING_STORE !== undefined)
    return undefined
  const moved = ["STATE", "CACHE", "CONFIG"].map((kind) => env[`${app.envPrefix}_${kind}_DIR`]).find(Boolean)
  if (moved === undefined || !inOwnerFolder(storePath(env), home)) return undefined
  return join(resolve(moved), "wirecat-store")
}

/**
 * The other way round: where a run that moved the shared store into a temp folder keeps the tool's own state (runs,
 * schedules, locks) when nothing moved that: an `<app>-state` folder beside the store. `undefined` when
 * `<PREFIX>_STATE_DIR` chose it, the store stayed or moved somewhere lasting (an owner may keep it on another disk), or
 * the tool's state is not in the owner's real folder anyway. A test run set only `WIRECAT_STATE_DIR` and wrote its run
 * records into the owner's `~/.local/share/wcat/runs` (2026-12-13).
 */
export const movedStoreState = (
  app: { command: string; appName: string; envPrefix: string },
  env: NodeJS.ProcessEnv,
  home: string | undefined = accountHome(),
): string | undefined => {
  if (!home || env[`${app.envPrefix}_STATE_DIR`] !== undefined) return undefined
  if (env.WIRECAT_STATE_DIR === undefined && env.MESSAGING_STORE === undefined) return undefined
  const file = storePath(env)
  if (file === ":memory:") return undefined
  const store = dirname(resolve(file))
  if (!tempFolders().some((temp) => contains(temp, store))) return undefined
  const paths = { appName: app.appName, prefix: app.envPrefix }
  const owners = resolvePaths({ ...paths, env: { HOME: home, USERPROFILE: home } }).state
  if (!contains(owners, resolvePaths({ ...paths, env }).state)) return undefined
  return join(store, `${app.command}-state`)
}

/** The path with every link in its existing part followed, so a link into the owner's folder is seen as one. */
export const settled = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(settled(parent), basename(path))
  }
}

/** Throws when a test is about to open a file in the owner's real WireCat folder. */
export const refuseOwnerStoreInTests = (
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string | undefined = accountHome(),
): void => {
  if (!env.VITEST || !inOwnerFolder(file, home)) return
  throw new Error(
    `a test tried to open ${file}, in the owner's real WireCat folder; give it a MESSAGING_STORE or HOME of its own`,
  )
}
