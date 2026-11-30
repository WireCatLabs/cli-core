import type { Command } from "commander"

const words = new WeakMap<Command, readonly string[]>()
const refs = new WeakSet<Command>()

const at = (root: Command, path: readonly string[]): Command | undefined => {
  let found: Command | undefined = root
  for (const word of path) found = found?.commands.find((one) => one.name() === word)
  return found
}

/**
 * Words MCP tools search finds the command by, beside its help's: the word a task is typed in that the help never
 * says ("unread mail"). Only search reads them, so a CLI may add them to a shared command: its help, examples and
 * behaviour stay cli-core's. @experimental
 */
export const searchWords = <T extends Command>(command: T, more: readonly string[]): T => {
  words.set(command, [...new Set([...(words.get(command) ?? []), ...more])])
  return command
}

/** `searchWords` by command path under `root`, as an MCP catalogue asks it. */
export const searchWordsAt =
  (root: Command) =>
  (path: readonly string[]): readonly string[] => {
    const command = at(root, path)
    return (command && words.get(command)) ?? []
  }

/**
 * Over MCP the command's first argument may come as `ref`, the reference an answer gave, as it does for cli-core's own
 * show commands. The command line keeps its plain argument. @experimental
 */
export const takesRef = <T extends Command>(command: T): T => {
  refs.add(command)
  return command
}

/** `takesRef` by command path under `root`, as an MCP catalogue and run ask it. */
export const takesRefAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    const command = at(root, path)
    return command !== undefined && refs.has(command)
  }
