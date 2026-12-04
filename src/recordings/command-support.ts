import { existsSync, readFileSync } from "node:fs"
import { CliError, type KeyringStore } from "@wirecat/cli-base"
import type { Command, Option } from "commander"
import { environmentOf } from "../cli/context.js"
import { ownerOnlyOption } from "../cli/effects.js"
import type { Body } from "../cli/envelope.js"
import { acquireLock } from "../files/lock.js"
import type { AppIdentity } from "../ports/app.js"
import { agentOf } from "../runs/run-context.js"
import { storePath } from "../store/path.js"
import type { StoredRecordingRule } from "../store/sqlite/recording-rules.js"
import { type MessageStore, openStore } from "../store/store.js"
import { ruleArgument } from "./rule.js"

/** @experimental */
export interface RecordingsOptions {
  env: () => NodeJS.ProcessEnv
  output: (answer: Body, command: Command) => void
  diagnostic: (line: string) => void
  keyring?: KeyringStore
  /** Every model request; the real one unless a test hands one in. */
  fetch?: typeof globalThis.fetch
}

export const withStore = async <T>(
  env: NodeJS.ProcessEnv,
  work: (store: MessageStore) => T | Promise<T>,
  { readOnly = false } = {},
) => {
  const store = await openStore({ env, ...(readOnly && existsSync(storePath(env)) ? { readOnly } : {}) })
  try {
    return await work(store)
  } finally {
    await store.close()
  }
}

/** One process at a time runs rules or sends their outputs, so no write is sent twice. */
export const withRunLock = async <T>(env: NodeJS.ProcessEnv, work: () => Promise<T>): Promise<T> => {
  const lock = await acquireLock(`${storePath(env)}.recordings`).catch((error: unknown) => {
    if ((error as CliError).details?.reason !== "file.locked") throw error
    throw new CliError(
      "conflict",
      "another run is processing recordings now; nothing was started. Run the command again when it ends",
      { reason: "recordings.busy" },
    )
  })
  try {
    return await work()
  } finally {
    await lock.release()
  }
}

export const refuseAgent = (
  command: Command,
  env: NodeJS.ProcessEnv,
  what = "creates, changes, imports or deletes a recording rule",
) => {
  // A rule decides where the owner's calls go and what is spent on them; an agent may read rules, never change them.
  // --from-app is Desktop saying the owner clicked; like the other owner-only guards, it stops mistakes, not attacks.
  if ((environmentOf(command).agent || agentOf(env)) && !command.opts<{ fromApp?: boolean }>().fromApp)
    throw new CliError(
      "permission_error",
      `only the owner ${what}, not an agent; ask the owner to run this command in a terminal or in WireCat Desktop`,
      { reason: "recordings.owner-only" },
    )
}

/** Kept out of MCP tools, so an agent there cannot pass it to get past `refuseAgent`. */
export const fromAppOption = (): Option => ownerOnlyOption("--from-app", "you did this in WireCat Desktop")

/** A file's text, or stdin's for `-`; one that cannot be read is the caller's mistake, named with the file. */
export const readGiven = (file: string, param = "--file"): string => {
  try {
    return readFileSync(file === "-" ? 0 : file, "utf8")
  } catch (error) {
    throw new CliError(
      "validation_error",
      `cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}; check the path and run the command again`,
      { reason: "recordings.file-unreadable", param },
    )
  }
}

export const ruleOf = (store: MessageStore, ref: string, app: AppIdentity): StoredRecordingRule => {
  const rule = store.recordingRules.get(ref) ?? (/^\d+$/.test(ref) ? store.recordingRules.get(Number(ref)) : undefined)
  if (rule) return rule
  const names = store.recordingRules.list().map((one) => ruleArgument(one.name))
  throw new CliError(
    "not_found",
    names.length > 0
      ? `there is no recording rule ${ruleArgument(ref)}; the rules are ${names.join(", ")}`
      : `there is no recording rule yet; make one with: ${app.command} recordings rules create <name> --file <rule.json>`,
    { reason: "recordings.rule-not-found" },
  )
}
