import { Command } from "commander"

export const descendants = (command: Command, into = new Set<Command>()): Set<Command> => {
  into.add(command)
  for (const child of command.commands) descendants(child, into)
  return into
}

/**
 * Wraps a factory: `each` sees every command it built or added under the command it was given, and all below them.
 * With `returned`, also the whole tree of a command it returns that was there before the call.
 */
export const onBuilt =
  <A extends unknown[], R>(
    factory: (...args: A) => R,
    each: (command: Command, args: A) => void,
    { returned = false }: { returned?: boolean } = {},
  ) =>
  (...args: A): R => {
    const first = args[0]
    const before = first instanceof Command ? descendants(first) : new Set<Command>()
    const result = factory(...args)
    const roots = new Set<Command>()
    const counted = (one: unknown): one is Command => one instanceof Command && (returned || !before.has(one))
    if (counted(result)) roots.add(result)
    else if (Array.isArray(result)) for (const one of result) if (counted(one)) roots.add(one)
    if (first instanceof Command)
      for (const command of descendants(first))
        if (!before.has(command) && command.parent && before.has(command.parent)) roots.add(command)
    for (const root of roots) for (const command of descendants(root)) each(command, args)
    return result
  }
