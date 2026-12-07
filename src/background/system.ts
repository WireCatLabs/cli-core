import { execFile, spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, resolve, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { CliError } from "@wirecat/cli-base"
import { installerOf } from "@wirecat/cli-base/update"

export interface Ran {
  code: number
  stdout: string
  stderr: string
}

/** What `server` asks of the machine. Tests hand one in; nothing else does. */
/** What a run may hand the program besides its words: text on its stdin, and a time after which it is stopped. */
export interface RunOptions {
  input?: string
  timeoutMs?: number
}

/** The exit code a program stopped at `RunOptions.timeoutMs` answers, as `timeout(1)` does. */
export const TIMED_OUT = 124

export interface ServerSystem {
  platform: NodeJS.Platform
  run: (argv: string[], env: NodeJS.ProcessEnv, options?: RunOptions) => Promise<Ran>
  /** The command line that starts this CLI: the node binary and the script, both absolute. */
  entry: string[]
  uid: number
  /** Starts `<cli> <argv>` apart from this process, writing to `log`, and answers its PID. */
  spawn: (argv: string[], env: NodeJS.ProcessEnv, log: string) => number
  /** The pause between two looks at whether `serve` is listening yet. */
  pause: () => Promise<void>
}

export const runProgram = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  { input, timeoutMs }: RunOptions = {},
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const [file = "", ...args] = argv
    const child = execFile(
      file,
      args,
      { env, encoding: "utf8", windowsHide: true, ...(timeoutMs ? { timeout: timeoutMs } : {}) },
      (error, stdout, stderr) => {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          reject(
            new CliError("configuration_error", `${file} was not found — this machine has no ${file} to run serve`),
          )
          return
        }
        const code = error?.killed ? TIMED_OUT : typeof error?.code === "number" ? error.code : error ? 1 : 0
        resolve({ code, stdout, stderr })
      },
    )
    // A program that does not read its stdin may close it first; that is no failure of the run.
    child.stdin?.on("error", () => {})
    if (input !== undefined) child.stdin?.end(input)
  })

/**
 * `~/.local/share/wirecat/node`: a link to nvm's default Node that the owner's setup keeps current, so a unit names
 * one path across `nvm install` and `nvm uninstall`: a unit naming a versioned folder died when that version went.
 */
export const stableNodeLink = (home: string): string => join(home, ".local", "share", "wirecat", "node")

/**
 * Rewrites paths inside the Node that runs now to the stable link, when the link leads to this very binary. A link to
 * another version leaves them as they are: a native module built for this Node would not load under that one.
 */
export const stablePaths = (home: string | undefined, execPath = process.execPath): ((path: string) => string) => {
  if (!home) return (path) => path
  const link = stableNodeLink(home)
  let target: string
  try {
    if (realpathSync(join(link, "bin", "node")) !== realpathSync(execPath)) return (path) => path
    target = realpathSync(link)
  } catch {
    return (path) => path
  }
  return (path) => {
    if (path === execPath) return join(link, "bin", "node")
    return path === target || path.startsWith(`${target}${sep}`) ? link + path.slice(target.length) : path
  }
}

export const stableSearchPath = (path: string, home: string | undefined, execPath = process.execPath): string => {
  const stable = stablePaths(home, execPath)
  return [...new Set(path.split(delimiter).map(stable))].join(delimiter)
}

/**
 * Moves a script inside pnpm's store (`<root>/.pnpm/<pkg>@<version>_…/node_modules/<pkg>/…`) to the package's link in
 * `<root>/node_modules`. pnpm 11's shim runs the store path itself, and the next upgrade or `pnpm store prune` removes
 * that versioned folder, while the link keeps its name. A link that leads elsewhere would start another version's code,
 * so then the path stays.
 */
export const stablePackagePath = (path: string): string => {
  const store = `${sep}.pnpm${sep}`
  const modules = `${sep}node_modules${sep}`
  // The last one: pnpm's own home may be named `.pnpm` too.
  const at = path.lastIndexOf(store)
  if (at < 0) return path
  const inside = path.slice(at + store.length)
  const after = inside.indexOf(modules)
  if (after < 0) return path
  const root = path.slice(0, at)
  const linked = join(
    basename(root) === "node_modules" ? root : join(root, "node_modules"),
    inside.slice(after + modules.length),
  )
  try {
    return realpathSync(linked) === realpathSync(path) ? linked : path
  } catch {
    return path
  }
}

/**
 * Where a global install of npm, pnpm or Bun keeps its packages. A CLI in any other node_modules belongs to a
 * project or a tool's private folder, which can be deleted at any time.
 */
export const globalRoots = (env: NodeJS.ProcessEnv, execPath = process.execPath): string[] => {
  const home = env.HOME ?? homedir()
  const bin = dirname(execPath)
  const npmPrefix = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX
  return [
    resolve(bin, "..", "lib", "node_modules"),
    resolve(bin, "node_modules"),
    ...(npmPrefix ? [resolve(npmPrefix, "lib", "node_modules"), resolve(npmPrefix, "node_modules")] : []),
    "/usr/lib/node_modules",
    "/usr/local/lib/node_modules",
    resolve(env.PNPM_HOME ?? join(home, ".local", "share", "pnpm"), "global"),
    resolve(env.BUN_INSTALL ?? join(home, ".bun"), "install", "global"),
  ]
}

/** Whether the script runs from a global install of npm, pnpm or Bun, the only install a timer may be pointed at. */
export const isGlobalInstall = (scriptPath: string, roots: string[]): boolean =>
  ["npm", "pnpm", "bun"].includes(installerOf(scriptPath)) &&
  roots.some((root) => scriptPath.startsWith(`${root}/`) || scriptPath.startsWith(`${root}\\`))

export const thisMachine = (home = process.env.HOME): ServerSystem => {
  // Not resolved: pnpm's package link and nvm's bin link keep their names across upgrades, while the folders they
  // point at are versioned and removed by the next upgrade, which would leave the unit dead.
  const stable = stablePaths(home)
  const entry = [stable(process.execPath), stable(stablePackagePath(resolve(process.argv[1] ?? "")))]
  return {
    platform: process.platform,
    run: runProgram,
    entry,
    uid: process.getuid?.() ?? 0,
    spawn: (argv, env, log) => {
      mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
      const out = openSync(log, "a", 0o600)
      try {
        const [file = "", ...rest] = entry
        const child = spawn(file, [...rest, ...argv], {
          detached: true,
          stdio: ["ignore", out, out],
          env,
          windowsHide: true,
        })
        child.unref()
        return child.pid ?? 0
      } finally {
        closeSync(out)
      }
    },
    pause: () => sleep(250),
  }
}
