import { metaOf } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { DEFAULT_COOPERATIVE_MS, DEFAULT_SYNC_MS } from "./execution.js"
import { LONG_TIMEOUT_SECTION, readLongTimeout } from "./long-timeout.js"

/**
 * Why a command may run long: it stops at its own pace (`cooperative`), it also answers `partial` with the command that
 * goes on (`resumable`), or it is one piece of work that cannot be split, such as hearing voice messages.
 */
export type LongKind = "cooperative" | "resumable" | "indivisible"

const marked = new WeakMap<Command, string | true>()
const ownLimits = new WeakMap<Command, number>()

/** How a long command is marked: the option that makes it long, and its own default limit. */
export interface RunsLong {
  option?: `--${string}`
  /**
   * The command's default limit in ms, in place of its kind's 5 minutes, for work whose size the command knows takes
   * longer (a full Telegram archive's import, ~6 min). The owner's shared bound, the variable and --timeout still win.
   */
  limitMs?: number
}

/**
 * Marks a command that cannot be split and can take minutes; with `option` (`--transcribe`), only when that option is
 * given. Over MCP it gets a `timeout` input, and a client that cannot poll a task is told it started. @experimental
 */
export const runsLong = <T extends Command>(command: T, marking?: `--${string}` | RunsLong): T => {
  const { option, limitMs } = typeof marking === "string" ? { option: marking, limitMs: undefined } : (marking ?? {})
  marked.set(command, option ?? true)
  if (limitMs !== undefined) ownLimits.set(command, limitMs)
  return command
}

const attributeOf = (flag: string) => flag.slice(2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
const fieldOf = (flag: string) => flag.slice(2).replace(/-/g, "_")

/** What makes this command long when `given` reads its options; `given` takes the option's long flag. */
export const longKindOf = (command: Command, given: (flag: string) => unknown): LongKind | undefined => {
  const { cooperative, partial } = metaOf(command)
  if (cooperative === true) return partial === true ? "resumable" : "cooperative"
  const mark = marked.get(command)
  if (mark === true) return "indivisible"
  if (mark !== undefined && given(mark) !== undefined && given(mark) !== false) return "indivisible"
  return undefined
}

/** The kind of a command as it was parsed. */
export const parsedLongKind = (command: Command): LongKind | undefined =>
  longKindOf(command, (flag) => command.getOptionValue(attributeOf(flag)))

/** The option that makes a command long, when only one does: `--transcribe`. */
export const longOption = (command: Command): string | undefined => {
  const mark = marked.get(command)
  return typeof mark === "string" ? mark : undefined
}

const at = (root: Command, path: readonly string[]): Command | undefined => {
  let found: Command | undefined = root
  for (const word of path) found = found?.commands.find((one) => one.name() === word)
  return found
}

/** Whether a command under `root` may run long, with some input: it is offered a `timeout`. */
export const mayRunLongAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    const command = at(root, path)
    return command !== undefined && longKindOf(command, () => true) !== undefined
  }

/** The kind of a command under `root` for one MCP call, whose fields are snake_case. */
export const longKindAt =
  (root: Command) =>
  (path: readonly string[], input: Readonly<Record<string, unknown>>): LongKind | undefined => {
    const command = at(root, path)
    return command && longKindOf(command, (flag) => input[fieldOf(flag)])
  }

const kindBound = (kind: LongKind) => (kind === "resumable" ? DEFAULT_SYNC_MS : DEFAULT_COOPERATIVE_MS)

/**
 * A long command's deadline when nobody set one and nobody waits on its answer: the owner's, else the command's own,
 * else its kind's.
 */
export const longBound = (kind: LongKind, env: NodeJS.ProcessEnv, command?: Command): number =>
  readLongTimeout(env) ?? (command && ownLimits.get(command)) ?? kindBound(kind)

const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`

const explained = new WeakSet<Command>()

/** A long command's help says how long it takes, what its limit does and how to go on (WC-LIFE-5). */
export const explainLong = (command: Command): void => {
  const kind = longKindOf(command, () => true)
  if (!kind || explained.has(command)) return
  explained.add(command)
  const option = longOption(command)
  const limit = `${minutes(ownLimits.get(command) ?? kindBound(kind))}, or the shared \`${LONG_TIMEOUT_SECTION}\``
  const lines = {
    cooperative: "it stops by itself before it, keeps what it did and says so; run it again to go on",
    resumable: "it stops by itself before it, keeps what it fetched and answers partial, with the command that goes on",
    indivisible: "it stops; what it finished is kept, so run it again to go on",
  }
  const mcp =
    kind === "indivisible"
      ? "an agent over MCP that cannot poll a task (not a bot's tools) is told after 20 s that it started, and " +
        "`runs show <id>` follows it"
      : "over MCP 45 s while the client waits on the answer"
  command.addHelpText(
    "after",
    `\nCan take minutes${option ? ` with ${option}` : ""}. Its limit is --timeout, else ${limit}; ${mcp}. ` +
      `At the limit ${lines[kind]}.`,
  )
}
