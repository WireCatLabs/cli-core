import { CliError } from "@wirecat/cli-base"
import { Command } from "commander"

/**
 * A top-level group that `run()` builds only when the typed words name it: gthb's `api` group is 598 commands, about
 * 50 ms of every start. `paths` lets the profile's permission keys be checked without it.
 * @experimental
 */
export interface LazyGroup {
  /** The group as it is mounted, named as its placeholder. */
  build: () => Command
  /** Every command path the built group holds, its own included: `["api"]`, `["api", "pulls", "list"]`. */
  paths: () => readonly (readonly string[])[]
}

const LAZY = new WeakMap<Command, LazyGroup>()
const DETACHED = new WeakMap<Command, Command>()

/** The placeholder `createProgram` mounts in place of the group until the typed words name it. @experimental */
export const lazyCommand = (name: string, group: LazyGroup): Command => {
  const placeholder = new Command(name)
  LAZY.set(placeholder, group)
  return placeholder
}

/** A placeholder not built in this program. */
export const isUnbuilt = (command: Command): boolean => LAZY.has(command)

export const declaredPaths = (placeholder: Command): readonly (readonly string[])[] =>
  (LAZY.get(placeholder) as LazyGroup).paths()

export const buildLazy = (placeholder: Command): Command => {
  const built = (LAZY.get(placeholder) as LazyGroup).build()
  if (built.name() !== placeholder.name())
    throw new CliError(
      "configuration_error",
      `the lazy group ${placeholder.name()} built a command named ${built.name()}`,
    )
  return built
}

/**
 * The group built under a root of its own, so a command path read from it starts at the group as it would in the
 * program. For what must see the real commands after all: an unknown permission key, a step into the group.
 */
export const detachedGroup = (placeholder: Command): Command => {
  let built = DETACHED.get(placeholder)
  if (!built) {
    let root = placeholder
    while (root.parent) root = root.parent
    built = buildLazy(placeholder)
    const holder = new Command(root.name())
    // A step's names include the program's own options, read off the root above the command.
    for (const option of root.options) holder.addOption(option)
    holder.addCommand(built)
    DETACHED.set(placeholder, built)
  }
  return built
}

const pathsOf = (command: Command, above: readonly string[] = []): string[][] => {
  const path = [...above, command.name()]
  return [path, ...command.commands.flatMap((child) => pathsOf(child, path))]
}

/** Refuses a group whose built commands differ from the paths it declared: a declared key would check nothing. */
export const assertDeclaredPaths = (built: Command, declared: readonly (readonly string[])[]): void => {
  const id = (path: readonly string[]) => path.join(" ")
  const real = new Set(pathsOf(built).map(id))
  const said = new Set(declared.map(id))
  const missing = [...real].filter((path) => !said.has(path))
  const extra = [...said].filter((path) => !real.has(path))
  if (missing.length > 0 || extra.length > 0)
    throw new CliError(
      "configuration_error",
      `the lazy group ${built.name()} declares other paths than it builds:` +
        `${missing.length > 0 ? ` not declared ${missing.slice(0, 5).join(", ")}` : ""}` +
        `${extra.length > 0 ? ` declared but not built ${extra.slice(0, 5).join(", ")}` : ""}`,
    )
}

// Commands that read the whole tree: help, the command list, completion, an MCP server's tools, the skill, the guide.
const WHOLE_TREE = new Set(["help", "--help", "-h", "--help-all", "commands", "complete", "mcp", "skill", "guide"])

/**
 * Whether the typed words need every command built: no words (a test, a manifest), a bare run, help, a command that
 * reads the tree, or a first command word none of the top-level `commands` is, whose hint names its neighbours.
 */
export const buildsWhole = (
  words: readonly string[] | undefined,
  commands: readonly Command[],
  valued: ReadonlySet<string>,
): boolean => {
  if (words === undefined) return true
  const known = new Set(commands.flatMap((one) => [one.name(), ...one.aliases()]))
  const end = words.indexOf("--")
  const typed = words.slice(0, end < 0 ? undefined : end)
  if (typed.some((word) => WHOLE_TREE.has(word))) return true
  let at = 0
  const skipOptions = () => {
    while (typed[at]?.startsWith("-")) at += valued.has(typed[at] as string) ? 2 : 1
  }
  skipOptions()
  // The first word is the profile whenever it is not a command.
  if (typed[at] !== undefined && !known.has(typed[at] as string)) {
    at += 1
    skipOptions()
  }
  const first = typed[at]
  return first === undefined || !known.has(first)
}

/** Whether the typed words name the group anywhere before `--`: building one too many is only slower. */
export const namesGroup = (words: readonly string[], group: Command): boolean => {
  const end = words.indexOf("--")
  const names = new Set([group.name(), ...group.aliases()])
  return words.slice(0, end < 0 ? undefined : end).some((word) => names.has(word))
}
