import { writes } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import type { DiscoveredCommand as CommandInfo } from "../command-availability.js"
import { findCommand } from "../command-contract.js"
import { SECTIONS, sectionOf } from "./sections.js"

const DESCRIPTION = 90
const COLUMN = 52

/** The first clause that fits: a line per command is the point, the whole text is in `--help`. */
export const short = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim()
  if (line.length <= DESCRIPTION) return line
  const cut = line.slice(0, DESCRIPTION)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), DESCRIPTION / 2))}…`
}

/** About 1,800 tokens: past it an agent pays for the whole list to use one group of it (WC-GUIDE). */
export const COMMANDS_TEXT_BYTES = 8192

const runs = (info: CommandInfo): CommandInfo[] => [
  ...(info.commands.length === 0 || info.runnable ? [info] : []),
  ...info.commands.flatMap(runs),
]

const bySectionOf = (root: Command, infos: readonly CommandInfo[]) => {
  const bySection = new Map<keyof typeof SECTIONS, CommandInfo[]>(
    Object.keys(SECTIONS).map((key) => [key as keyof typeof SECTIONS, []]),
  )
  for (const info of infos) bySection.get(sectionOf(findCommand(root, info.path)))?.push(info)
  return [...bySection].filter(([, listed]) => listed.length > 0)
}

const fullList = (root: Command, commands: readonly CommandInfo[], scope?: readonly string[]): string => {
  const cli = root.name()
  const where = scope ? `${cli} ${scope.join(" ")}` : cli
  const lines = [
    `${where} commands, by section. One command's arguments and options: ${cli} <command> --help.`,
    `As JSON: ${cli} commands${scope ? ` ${scope.join(" ")}` : ""} --json. (writes) marks a command that changes something.`,
  ]
  for (const [section, infos] of bySectionOf(root, commands.flatMap(runs))) {
    lines.push("", SECTIONS[section])
    for (const { usage, summary, description, effects, availability } of infos) {
      const what = short(summary ?? description)
      const mark = effects === undefined || writes(effects) ? " (writes)" : ""
      const access = availability?.available === false ? ` [unavailable: ${availability.reason}]` : ""
      lines.push(`  ${usage.padEnd(COLUMN)}  ${what}${mark}${access}`.trimEnd())
    }
  }
  return `${lines.join("\n")}\n`
}

/** One line per group under `scope` with how many commands it holds; a command on its own keeps its own line. */
const groupIndex = (root: Command, children: readonly CommandInfo[], scope?: readonly string[]): string => {
  const cli = root.name()
  const total = children.flatMap(runs).length
  const label = (info: CommandInfo) => info.path.join(" ")
  const width = children.reduce((most, info) => Math.max(most, label(info).length), 0)
  const lines = [
    `${[cli, ...(scope ?? [])].join(" ")} has ${total} commands, too many for one list. Its groups, by section:`,
  ]
  for (const [section, infos] of bySectionOf(root, children)) {
    lines.push("", SECTIONS[section])
    for (const info of infos) {
      const count = runs(info).length
      const size = info.commands.length === 0 ? "" : `${count} ${count === 1 ? "command" : "commands"}`
      lines.push(
        `  ${label(info).padEnd(width)}  ${size.padEnd(12)}  ${short(info.summary ?? info.description)}`.trimEnd(),
      )
    }
  }
  lines.push("", `One group's commands: ${cli} commands <group as listed>; one command: ${cli} <command> --help.`)
  return `${lines.join("\n")}\n`
}

/**
 * `<tool> commands` for a person or an agent reading text: every command that runs, one line each, under its
 * section. `scope` is the group asked for (`commands messages`), whose commands are all listed. A list over
 * `COMMANDS_TEXT_BYTES` becomes an index of its groups; a flat group has nothing to index by and is listed whole.
 */
export const commandsText = (root: Command, commands: readonly CommandInfo[], scope?: readonly string[]): string => {
  const full = fullList(root, commands, scope)
  if (Buffer.byteLength(full) <= COMMANDS_TEXT_BYTES) return full
  const children = scope ? (commands[0]?.commands ?? []) : commands
  return children.some((info) => info.commands.length > 0) ? groupIndex(root, children, scope) : full
}
