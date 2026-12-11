import { realpathSync } from "node:fs"
import { userInfo } from "node:os"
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
  const owner = wirecatDirectory({ HOME: home, USERPROFILE: home })
  const within = (path: string, folder: string) => {
    const inside = relative(folder, path)
    return !(inside.startsWith("..") || isAbsolute(inside))
  }
  return within(resolve(file), owner) || within(settled(resolve(file)), settled(owner))
}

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
