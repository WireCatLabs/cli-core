import { CliError } from "@wirecat/cli-base"
import type { Level } from "../sends/permissions.js"
import { storePath } from "../store/path.js"
import { readSharedSection, sharedConfigPath, writeSharedSection } from "../store/shared-config.js"

/** One switch for every tool, the same on the command line and over MCP; "allow" leaves each profile as configured. */
export const PERMISSION_ANSWERS = ["readonly", "allow"] as const
/** @experimental */
export type PermissionAnswer = (typeof PERMISSION_ANSWERS)[number]

/**
 * The first-run answers every WireCat CLI shares. Languages live in the store (`search_stemmers`), so only the
 * fact that they were asked is kept here.
 * @experimental
 */
export interface SetupAnswers {
  languages?: true
  tools?: true
  permissions?: PermissionAnswer
  /** The tools whose writes the owner switched off one by one (`<cli> config set writes off`), by command. */
  writes_off?: string[]
}
export const QUESTIONS = ["languages", "tools", "permissions"] as const
export type Question = (typeof QUESTIONS)[number]

const SECTION = "setup"

/** @experimental */
export const readSetupAnswers = (path: string): SetupAnswers => {
  const section = readSharedSection(path, SECTION)
  if (section === undefined) return {}
  const answers = section as Record<string, unknown>
  if (
    section === null ||
    typeof section !== "object" ||
    Array.isArray(section) ||
    (answers.languages !== undefined && answers.languages !== true) ||
    (answers.tools !== undefined && answers.tools !== true) ||
    (answers.permissions !== undefined && !PERMISSION_ANSWERS.includes(answers.permissions as PermissionAnswer)) ||
    (answers.writes_off !== undefined &&
      !(Array.isArray(answers.writes_off) && answers.writes_off.every((tool) => typeof tool === "string")))
  )
    throw new CliError(
      "configuration_error",
      `${path}: ${SECTION} holds what setup asked — languages: true, tools: true, permissions: ${PERMISSION_ANSWERS.join(" | ")}, writes_off: a list of tools`,
    )
  return answers as SetupAnswers
}

export const unanswered = (answers: SetupAnswers): Question[] =>
  QUESTIONS.filter((question) => answers[question] === undefined)

/** A section written wrongly is replaced; a file that is not JSON at all still refuses, naming itself. */
export const writeSetupAnswers = (path: string, answers: SetupAnswers): void => {
  let kept: SetupAnswers = {}
  try {
    kept = readSetupAnswers(path)
  } catch (error) {
    if (!(error instanceof CliError) || !error.message.includes(`${SECTION} holds`)) throw error
  }
  writeSharedSection(path, SECTION, { ...kept, ...answers })
}

/**
 * The level no command of any WireCat tool goes above, or `undefined` when the owner did not choose "read only".
 * Only that explicit answer limits: a missing, unreadable or malformed file leaves every tool as each profile
 * allows, so a fresh install syncs (owner ruling, 2026-11-13).
 */
export const permissionCeiling = (path: string, command?: string): Level | undefined => {
  const { all, tool } = writesSwitches(path, command)
  return all && tool ? undefined : "readonly"
}

/**
 * The owner's two write switches: every WireCat tool, and this one. Each is on unless written off, by the same rule
 * as `permissionCeiling`. Desktop's switches and `config set writes` read and write these.
 */
export const writesSwitches = (path: string, command?: string): { all: boolean; tool: boolean } => {
  let answers: SetupAnswers
  try {
    answers = readSetupAnswers(path)
  } catch {
    return { all: true, tool: true }
  }
  return {
    all: answers.permissions !== "readonly",
    tool: command === undefined || !(answers.writes_off ?? []).includes(command),
  }
}

/** Where the ceiling came from, as `config show` names it: Desktop tells the global switch from a tool's by it. */
export const ceilingSource = (path: string, command?: string): string =>
  writesSwitches(path, command).all ? `writes switch for ${command}` : "setup answer"

/** Turns writes on or off for every tool (`command` left out) or for one. */
export const switchWrites = (path: string, on: boolean, command?: string): void => {
  if (command === undefined) {
    writeSetupAnswers(path, { permissions: on ? "allow" : "readonly" })
    return
  }
  let off: string[] = []
  try {
    off = readSetupAnswers(path).writes_off ?? []
  } catch {}
  const next = on ? off.filter((tool) => tool !== command) : [...new Set([...off, command])]
  writeSetupAnswers(path, { writes_off: next })
}

/** `permissionCeiling` of this machine's shared config, for a tool that keeps its own levels: add it as `CEILING_KEY`. */
export const setupPermissionCeiling = (env: NodeJS.ProcessEnv = process.env, command?: string): Level | undefined =>
  permissionCeiling(sharedConfigPath(storePath(env), env), command)

/** `writesSwitches` of this machine's shared config. */
export const setupWritesSwitches = (env: NodeJS.ProcessEnv = process.env, command?: string) =>
  writesSwitches(sharedConfigPath(storePath(env), env), command)
