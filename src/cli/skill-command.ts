import { annotate } from "@wirecat/cli-base/commands"
import { skillCommand as sharedSkillCommand } from "@wirecat/cli-base/skill"
import type { Command } from "commander"
import type { AppIdentity } from "../ports/app.js"
import { environmentOf, outputFor } from "./context.js"
import { grantsAuthority } from "./effects.js"
import { printItem } from "./envelope.js"
import { upkeepCommand } from "./upkeep.js"

const skillSources = new WeakMap<Command, URL>()
// zm and memo mount their own `skill` command in place of this one (`customizeSharedCommand`), from the same file.
const skillSourcesByApp = new Map<string, URL>()

/** The SKILL.md a program's `skill` command installs, so a run can refresh old copies of it. */
export const skillSourceOf = (program: Command, appName: string): URL | undefined => {
  const command = program.commands.find((sub) => sub.name() === "skill")
  return command ? (skillSources.get(command) ?? skillSourcesByApp.get(appName)) : undefined
}

/**
 * `skill show` and `skill install`. `skill` is the CLI's own SKILL.md, shipped beside `dist/` in the
 * package and in a checkout alike, so the skill printed is always this version's.
 */
export const skillCommand = upkeepCommand((app: AppIdentity, skill: URL): Command => {
  const command = sharedSkillCommand(
    app,
    skill,
    (command) => {
      const { env } = environmentOf(command)
      const output = outputFor(command)
      // cli-base prints each answer bare; the envelope is cli-core's.
      const renderer = { ...output.renderer, result: (value: unknown) => printItem(output, value) }
      return { ...output, renderer, ...(env ? { env } : {}) }
    },
    app.messenger === false ? {} : SHARED_SKILLS,
  )
  skillSources.set(command, skill)
  skillSourcesByApp.set(app.appName, skill)
  // An installed skill is instructions every later agent follows.
  const install = command.commands.find((sub) => sub.name() === "install")
  if (install) {
    grantsAuthority(install)
    annotate(install, { examples: [`${app.command} skill install --for agents`] })
  }
  const show = command.commands.find((sub) => sub.name() === "show")
  if (show)
    annotate(show, {
      examples: [
        `${app.command} skill show`,
        ...(app.messenger === false ? [] : [`${app.command} skill show follow-ups`]),
      ],
    })
  return command
})

/**
 * Skills this package ships for the messenger CLIs, printed by `skill show <name>`: `skills/` beside `dist/` and `src/`.
 * Both work on chats, so a CLI without them offers neither.
 */
const SHARED_SKILLS = {
  "follow-ups": new URL("../../skills/follow-ups/SKILL.md", import.meta.url),
  // A shared skill has no folder of its own to show parts from, so its linked files get names here.
  "follow-ups-agenda": new URL("../../skills/follow-ups/references/agenda.md", import.meta.url),
  "follow-ups-tasks": new URL("../../skills/follow-ups/references/tasks.md", import.meta.url),
  "link-conversations": new URL("../../skills/link-conversations/SKILL.md", import.meta.url),
}
