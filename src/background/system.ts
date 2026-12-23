import { execFile, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs"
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
  maxOutputBytes?: number
}

/** execFile's own limit is 1 MiB, which a long answer passes; the bound only keeps a runaway program out of memory. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

/** The exit code a program stopped at `RunOptions.timeoutMs` answers, as `timeout(1)` does. */
export const TIMED_OUT = 124

export interface ServerSystem {
  platform: NodeJS.Platform
  run: (argv: string[], env: NodeJS.ProcessEnv, options?: RunOptions) => Promise<Ran>
  /**
   * The command line that starts this CLI, absolute: the installer's program link, or the node binary and the script.
   */
  entry: string[]
  /** The Node and the script running now, when `entry` is a link: they say whether this is a global install. */
  running?: { node: string; script: string }
  uid: number
  /** Starts `<cli> <argv>` apart from this process, writing to `log`, and answers its PID. */
  spawn: (argv: string[], env: NodeJS.ProcessEnv, log: string) => number
  /** The pause between two looks at whether `serve` is listening yet. */
  pause: () => Promise<void>
}

export const runProgram = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  { input, timeoutMs, maxOutputBytes = MAX_OUTPUT_BYTES }: RunOptions = {},
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const [file = "", ...args] = argv
    const child = execFile(
      file,
      args,
      {
        env,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: maxOutputBytes,
        ...(timeoutMs ? { timeout: timeoutMs } : {}),
      },
      (error, stdout, stderr) => {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          reject(
            new CliError("configuration_error", `${file} was not found — this machine has no ${file} to run serve`),
          )
          return
        }
        if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ code: 1, stdout, stderr: `${file} printed more than ${maxOutputBytes} bytes and was stopped` })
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

const real = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * mise keeps `installs/node/24` as a link to the newest 24.x it installed and moves it on `mise upgrade`, which removes
 * the old folder. One major keeps one module ABI, so a native module built under 24.24 loads under 24.25.
 */
const versionAlias = (prefix: string): string | undefined => {
  const match = /^v?(\d+)\.\d+\.\d+$/.exec(basename(prefix))
  if (!match) return undefined
  const alias = join(dirname(prefix), match[1] ?? "")
  return real(alias) !== undefined && real(alias) === real(prefix) ? alias : undefined
}

/**
 * Rewrites paths inside the Node that runs now to a link that outlives its version: the owner's own
 * `~/.local/share/wirecat/node`, else the version manager's major alias. A link to another version leaves them as they
 * are: a native module built for this Node would not load under that one.
 */
export const stablePaths = (home: string | undefined, execPath = process.execPath): ((path: string) => string) => {
  const prefix = dirname(dirname(execPath))
  let link: string | undefined
  let target: string | undefined
  const own = home ? stableNodeLink(home) : undefined
  if (own && real(join(own, "bin", "node")) !== undefined && real(join(own, "bin", "node")) === real(execPath)) {
    link = own
    target = real(own)
  } else {
    link = versionAlias(prefix)
    target = link === undefined ? undefined : real(prefix)
  }
  if (link === undefined || target === undefined) return (path) => path
  const [from, to] = [target, link]
  return (path) => {
    if (path === execPath) return join(to, "bin", "node")
    if (path === prefix || path.startsWith(`${prefix}${sep}`)) return to + path.slice(prefix.length)
    return path === from || path.startsWith(`${from}${sep}`) ? to + path.slice(from.length) : path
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

/** The names the script's package gives it in `bin`. */
const binNames = (script: string): string[] => {
  for (let dir = dirname(script); dir !== dirname(dir); dir = dirname(dir)) {
    let manifest: { name?: string; bin?: string | Record<string, string> }
    try {
      manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
    } catch {
      continue
    }
    if (!manifest.name) continue
    const bins = typeof manifest.bin === "string" ? { [basename(manifest.name)]: manifest.bin } : (manifest.bin ?? {})
    return Object.entries(bins).flatMap(([name, target]) => (real(resolve(dir, target)) === script ? [name] : []))
  }
  return []
}

// pnpm's shim ends with the file it runs.
const SHIM_TARGET = /^# cmd-shim-target=(.+)$/m

const leadsTo = (program: string, script: string): boolean => {
  if (real(program) === script) return true
  try {
    if (statSync(program).size > 64 * 1024) return false
    const target = SHIM_TARGET.exec(readFileSync(program, "utf8"))?.[1]
    return target !== undefined && real(target.trim()) === script
  } catch {
    return false
  }
}

// A project's `node_modules/.bin` belongs to a checkout that may go at any time, never to a global install.
const onPath = (name: string, path: string): string | undefined =>
  path
    .split(delimiter)
    .filter((folder) => folder.startsWith("/") && !folder.split(sep).includes("node_modules"))
    .map((folder) => join(folder, name))
    .find((file) => existsSync(file))

/**
 * The program an installer put on PATH for this script: npm's and Bun's link or pnpm's shim, kept under one name while
 * each upgrade rewrites what it leads to. pnpm 11 keeps a global package in a folder named by a hash
 * (`global/v11/<hash>/`) that the next install replaces, so only its shim survives. The link finds Node on PATH, so it
 * is used only when that Node is the one running now: a unit then runs exactly what the owner's shell runs.
 */
export const programLink = (script: string, path: string, execPath = process.execPath): string | undefined => {
  const file = real(script)
  if (file === undefined || process.platform === "win32") return undefined
  const node = onPath("node", path)
  if (node === undefined || real(node) !== real(execPath)) return undefined
  for (const name of binNames(file)) {
    const found = onPath(name, path)
    if (found !== undefined && leadsTo(found, file)) return found
  }
  return undefined
}

/**
 * The words a unit starts this CLI with: the installer's program link when there is one, else Node and the script,
 * both through links that outlive an upgrade where those exist.
 */
export const programEntry = (script: string, env: NodeJS.ProcessEnv, execPath = process.execPath): string[] => {
  const stable = stablePaths(env.HOME, execPath)
  const link = programLink(script, env.PATH ?? "", execPath)
  return link ? [stable(link)] : [stable(execPath), stable(stablePackagePath(script))]
}

/** Whether a unit's program words start `script`, through a link or a shim as well as by name. */
export const startsScript = (words: string[], script: string): boolean => {
  const file = real(script)
  return file !== undefined && words.some((word) => word.startsWith("/") && leadsTo(word, file))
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
  const script = resolve(process.argv[1] ?? "")
  const entry = programEntry(script, { ...process.env, HOME: home })
  return {
    platform: process.platform,
    run: runProgram,
    entry,
    ...(entry.length === 1 ? { running: { node: process.execPath, script } } : {}),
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
