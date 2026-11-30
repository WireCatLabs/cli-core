import type { NextStep } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import { hasOwnAction, isHidden } from "./commander-internals.js"
import { lineOf } from "./steps.js"

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

const groupAt = (program: Command, rest: readonly string[]) => {
  const path: string[] = []
  let at = program
  let index = -1
  for (const [position, token] of rest.entries()) {
    if (token.startsWith("-")) continue
    const next = at.commands.find((one) => one.name() === token || one.aliases().includes(token))
    if (!next) break
    path.push(token)
    at = next
    index = position
  }
  return { group: at, path: path.join(" "), after: rest.slice(index + 1) }
}

/**
 * An unknown word right after a command group: the group's commands, and when it has `all <query...>`, the search
 * an agent most likely meant (`wcat search MBA` → `wcat search all 'MBA'`). Never run, only told.
 */
export const unknownSubcommand = (
  program: Command,
  rest: readonly string[],
  message: string,
): { message: string; next: NextStep[] } => {
  const { group, path, after } = groupAt(program, rest)
  const commands = group.commands.filter((one) => !isHidden(one) && one.name() !== "help")
  if (path === "" || commands.length === 0 || hasOwnAction(group)) return { message, next: [] }
  const listed = `${message.trimEnd()} — ${path} has ${commands.map((one) => one.name()).join(", ")}`
  const all = commands.find((one) => one.name() === "all")
  const query = all?.registeredArguments.at(-1)
  const unknown = /unknown command '([^']+)'/.exec(message)?.[1]
  const from = unknown === undefined ? [] : after.slice(Math.max(0, after.indexOf(unknown)))
  const end = from.findIndex((token) => token.startsWith("-"))
  const words = (end === -1 ? from : from.slice(0, end)).join(" ")
  if (!all || !query?.variadic || words === "" || message.includes("(Did you mean"))
    return { message: listed, next: [] }
  const step: NextStep = {
    kind: "command",
    step: "command.group-all",
    command: `${path} all`,
    args: { [query.name()]: words },
    why: `${path} is a group; ${path} all searches`,
    safe_to_auto_execute: false,
  }
  return { message: `${listed}; to search: ${lineOf(program, `${path} all`)} ${shellQuoted(words)}`, next: [step] }
}
