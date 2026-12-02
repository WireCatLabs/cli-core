import type { Command } from "commander"
import { commandPathOf } from "../command-contract.js"
import { hasOwnAction, isHidden } from "../commander-internals.js"
import { short } from "./commands-text.js"

/** A group's `--help` past either cap lists its sub-groups, not every command (WC-GUIDE, level L4). */
export const GROUP_HELP_BYTES = 4096
export const GROUP_HELP_LINES = 80

const visible = (command: Command): Command[] => command.commands.filter((child) => !isHidden(child))

const countRuns = (command: Command): number =>
  visible(command).reduce(
    (total, child) => total + (child.commands.length === 0 || hasOwnAction(child) ? 1 : 0) + countRuns(child),
    0,
  )

const rootOf = (command: Command): Command => {
  let at = command
  while (at.parent) at = at.parent
  return at
}

/**
 * The group's help as commander renders it when it fits; otherwise the same help with its `Commands:` section
 * replaced by its sub-groups and their sizes, or, for a flat group, by where the list is.
 */
export const fitGroupHelp = (command: Command, text: string): string => {
  const children = visible(command)
  if (children.length === 0) return text
  if (Buffer.byteLength(text) <= GROUP_HELP_BYTES && text.split("\n").length <= GROUP_HELP_LINES) return text
  const cli = rootOf(command).name()
  const path = commandPathOf(command).join(" ")
  const groups = children.filter((child) => visible(child).length > 0)
  const width = groups.reduce((most, group) => Math.max(most, group.name().length), 0)
  const index = groups.map((group) => {
    const count = countRuns(group)
    return `  ${group.name().padEnd(width)}  ${`${count} ${count === 1 ? "command" : "commands"}`.padEnd(12)}  ${short(group.summary() || group.description())}`.trimEnd()
  })
  const loose = children.length - groups.length
  const section = [
    `${countRuns(command)} commands${groups.length > 0 ? `, in ${groups.length} groups:` : ", too many to list here."}`,
    ...index,
    ...(groups.length > 0 && loose > 0 ? [`  and ${loose} more on their own: ${cli} commands ${path}`] : []),
    "",
    ...(groups.length > 0 ? [`One group's commands: ${cli} commands ${path} <group>`] : []),
    `The list, one line each: ${cli} commands ${path}`,
    `One command: ${cli} ${path} <command> --help`,
  ].join("\n")
  const lines = text.split("\n")
  const start = lines.indexOf("Commands:")
  if (start === -1) return `${text.trimEnd()}\n\n${section}\n`
  const after = lines.findIndex((line, at) => at > start && line !== "" && !line.startsWith(" "))
  const end = after === -1 ? lines.length : after
  const tail = lines.slice(end)
  return [...lines.slice(0, start), section, ...(tail.length > 0 ? ["", ...tail] : [""])].join("\n")
}

/**
 * The bytes and lines `<cli> <command> --help` prints, text added by hand included, as a piped run renders it
 * (80 columns, no colour). For `commands --json` only: it renders every command's help.
 */
export const helpSize = (command: Command): { help_bytes: number; help_lines: number } => {
  const saved = { ...command.configureOutput() }
  let text = ""
  command.configureOutput({
    writeOut: (part) => {
      text += part
    },
    getOutHelpWidth: () => 80,
    getOutHasColors: () => false,
  })
  try {
    command.outputHelp()
  } finally {
    command.configureOutput(saved)
  }
  const body = text.endsWith("\n") ? text.slice(0, -1) : text
  return { help_bytes: Buffer.byteLength(text), help_lines: body === "" ? 0 : body.split("\n").length }
}
