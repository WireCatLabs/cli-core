import { Readable } from "node:stream"
import { CliError, captureStreams, errorObjectOf } from "@wirecat/cli-base"
import {
  type ArgumentInfo,
  type CommandInfo,
  type CommandOutput,
  flatten,
  type OptionInfo,
} from "@wirecat/cli-base/commands"
import { queryDescription } from "@wirecat/cli-base/query"
import { type ErrorObject, writes } from "@wirecat/cli-base/standards"
import { VOCABULARY } from "@wirecat/cli-base/standards/tables"
import * as v from "valibot"
import {
  availabilityRefusal,
  type CommandAvailability,
  commandAvailability,
  judgeCommand,
} from "../cli/command-availability.js"
import { changesMessenger } from "../cli/effects.js"
import { QUERY_ARGUMENT } from "../cli/list-query.js"
import type { CommandPermissions } from "../cli/permission-keys.js"

export type { CommandAvailability } from "../cli/command-availability.js"

import { lentConnection } from "../cli/messenger/serve-relay.js"
import type { RunOptions } from "../cli/program.js"
import type { StdinField } from "../cli/stdin-field.js"
import { type AppErrors, failureContext } from "../errors/reasons.js"
import type { AgentViewOptions } from "../output-detail.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import { newRunId } from "../runs/run.js"
import type { RunCaller } from "../runs/run-context.js"
import { enclosingTraceId, inRun, traceOf } from "../runs/scope.js"
import { authorityAllowed, botApiAllowed, type Level, type PermissionKey } from "../sends/permissions.js"
import { currentCaller } from "./caller.js"

/** The CLI's own `run` — a fresh program on every call — and its command tree as `commands --json` describes it. */
export interface AgentProgram {
  run: (argv: string[], environment: RunOptions) => Promise<number>
  commands: readonly CommandInfo[]
}

/** @experimental */
export interface AgentContext {
  profile: string
  /** The CLI's own reasons and detail keys, so an error answers with them as the terminal's does. */
  errors?: AppErrors
  readOnly?: boolean
  env?: NodeJS.ProcessEnv
  /** The levels in force now, this server's stricter ones included; read on every call. */
  levels?: () => Readonly<Record<PermissionKey, Level>>
  /** The CLI's command word, `tg`: with it a refusal carries the terminal's fix line. */
  command?: string
  /** Where each of `levels` came from, as a refusal names it: `config file`, `--permission`. */
  permissionSources?: () => Readonly<Record<PermissionKey, string>>
  /** This server's own stricter levels, `key=level`, which the command's guard applies too. */
  overrides?: readonly string[]
  /** The key a CLI's own command is checked against, when `keyForCommand` does not know it. */
  keyOf?: (path: readonly string[]) => PermissionKey | null | undefined
  /** A declared CLI's keys and defaults (`configuration.permissions`); in place of `keyOf`. */
  permissions?: CommandPermissions | undefined
  authority?: CatalogueOptions["authority"]
  fetches?: CatalogueOptions["fetches"]
  /** The server's one open connection. The command borrows it: it cannot close it, and never opens its own. */
  connection?: () => Promise<MessengerAdapter>
  /** What a command reads on stdin, as the field an agent gives it in. */
  stdin?: (path: readonly string[]) => StdinField | undefined
  /** A CLI's own command that takes `ref` too (`takesRefAt`), as the catalogue offered it. */
  ref?: (path: readonly string[]) => boolean
  /** A command marked long, as the catalogue offered it (`mayRunLongAt`). */
  long?: (path: readonly string[]) => boolean
  /** More of the run's environment, read by the commands that look for it: the server's `spawnJob`, `embedders`. */
  environment?: Readonly<Record<string, unknown>>
  /** Who made the call (`callerOf`); the run records it rather than this server's environment. */
  caller?: RunCaller
  /** The server's profile came from the first word: a missing sign-in may be a typo (`AgentRun.typedProfile`). */
  typedProfile?: boolean
  /** The caller's cancellation: a run that is not cooperative stops on it, as it does on a terminal's Ctrl-C. */
  signal?: AbortSignal
  /** The answer goes out lean (`agentView`): cli-core's own servers set it on a read. */
  view?: AgentViewOptions
  /** Handed the command's own work, which may outlive its answer (`AgentRun.settled`). */
  settled?: (work: Promise<void>) => void
  /** The client does not wait on this call (`AgentRun.background`). */
  background?: boolean
  /** Called as the run doing the work starts, with its id when it is recorded (`AgentRun.started`). */
  started?: (runId: string | undefined) => void
}

/** @experimental */
export type AgentAnswer = { result: unknown } | { error: ErrorObject }

export interface AgentTool {
  availability?: () => CommandAvailability
  command: string
  /** From the program's root: `["bot", "messages", "send"]`. */
  path: readonly string[]
  title: string
  description: string
  /** The words of its help's examples, flags left out, and its `searchWords`: tools search reads them. */
  keywords?: readonly string[]
  writes: boolean
  input: v.ObjectSchema<v.ObjectEntries, undefined>
  /** The entity it answers with, when the command declares one. */
  output?: CommandOutput
}

export interface CatalogueOptions {
  /** Complete discovery, including blocked commands. Omit to preserve the legacy executable-only projection. */
  includeUnavailable?: boolean
  /** The subtree a server is built from: `["bot"]` for the bot server. */
  root?: readonly string[]
  /** Subtrees under the root left out: the personal server leaves out `["bot"]`. */
  exclude?: readonly (readonly string[])[]
  /** Current levels annotate availability without removing commands from discovery. */
  currentLevels?: () => Readonly<Record<PermissionKey, Level>>
  levels?: Readonly<Record<PermissionKey, Level>>
  /** Whether a read-only lock currently blocks messenger changes. */
  readOnly?: boolean
  keyOf?: (path: readonly string[]) => PermissionKey | null | undefined
  /** A declared CLI's keys and defaults (`configuration.permissions`); in place of `keyOf`. */
  permissions?: CommandPermissions | undefined
  /** Whether a command changes what a later run may do (`grantsAuthority`): execution requires `mcp.authority`. */
  authority?: (path: readonly string[]) => boolean
  /** Whether a command does not change the source (`readsOverMcpAt`): offered as a read. Unset, every write stays one. */
  fetchOnly?: (path: readonly string[]) => boolean
  /** Whether a command changes only this computer (`staysLocalAt`): setup's "read only" answer lets it run. */
  fetches?: (path: readonly string[]) => boolean
  /** Whether the read-only lock refuses a command as a change of the store (`storeChangeAt`). */
  storeChange?: (path: readonly string[]) => boolean
  /** Arguments left out of every tool, by name. */
  omit?: readonly string[]
  /** Offer `offline` on commands that read the messenger: answer from the copy on this machine. */
  offline?: boolean
  /** What a command reads on stdin, as the field an agent gives it in. */
  stdin?: (path: readonly string[]) => StdinField | undefined
  /** More words tools search finds a command by (`searchWordsAt`). */
  keywords?: (path: readonly string[]) => readonly string[]
  /** A CLI's own command that takes `ref` too (`takesRefAt`). */
  ref?: (path: readonly string[]) => boolean
  /** A command marked long (`runsLong`); with a cooperative one it is offered a `timeout` (`mayRunLongAt`). */
  long?: (path: readonly string[]) => boolean
}

const TYPES = new Map(VOCABULARY.flags.map((flag) => [flag.name, flag.type]))

// `<name|id>` is one argument: its field is `name_or_id`.
const snake = (name: string) => name.replaceAll("|", "_or_").replace(/[^a-z0-9]+/gi, "_")

const longOf = (option: OptionInfo): string | undefined => option.flags.match(/--[a-z0-9][a-z0-9-]*/)?.[0]

/**
 * What an agent reads names its fields, not the command line's flags: `--output-dir` is `"output_dir"`, and an
 * owner-only flag says it is the owner's, and a flag with no field here (`--json`, `--yes`) says it is the terminal's.
 * Text in backticks is a command someone runs in a terminal, and stays as it is.
 */
export const mcpWording = (
  info: Pick<CommandInfo, "options">,
  fields: ReadonlySet<string> = new Set(),
): ((text: string) => string) => {
  const options = new Map(info.options.map((option) => [longOf(option), option]))
  const field = (flag: string): string => {
    const own = options.get(flag)
    if (own) return own.mcp === false ? `${flag} (the owner's, in a terminal)` : `"${snake(flag.slice(2))}"`
    const positive = flag.startsWith("--no-") ? options.get(`--${flag.slice(5)}`) : undefined
    if (positive && positive.mcp !== false) return `"${snake(flag.slice(5))}": false`
    return fields.has(snake(flag.slice(2))) ? `"${snake(flag.slice(2))}"` : `${flag} (in a terminal)`
  }
  return (text) =>
    text
      .split(/(`[^`]*`)/)
      .map((part, at) => (at % 2 === 1 ? part : part.replace(/--[a-z0-9][a-z0-9-]*/g, field)))
      .join("")
}

const shown = (value: unknown): string | undefined =>
  value === undefined || value === null || value === false || value === "" || (Array.isArray(value) && !value.length)
    ? undefined
    : Array.isArray(value)
      ? value.map(String).join(",")
      : String(value)

const text = (description: string) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    // `-` alone reads stdin, which is the MCP transport.
    v.regex(/^(?!-$)[\s\S]+$/, "a value, and not only -"),
    v.description(description),
  )

type ValueKind = "switch" | "count" | "number" | "list" | "variadic" | "repeat" | "json" | "text"

interface Field {
  name: string
  required: boolean
  schema: v.GenericSchema
  argv: (value: unknown) => string[]
  positional: boolean
  /** Given to the command on stdin, not as an argument. */
  stdin?: true
  /** `ref` in place of this argument: one of the two is needed. */
  either?: string
}

/**
 * cli-core's commands that read one record by the reference an answer gives: an agent passes it as `ref` (55 calls of
 * `documents show` over MCP, 6 of `messages show`), so `ref` stands for the first argument. The CLI takes it there.
 */
const REF_OPENERS = new Set([
  "messages show",
  "messages context",
  "chats show",
  "contacts show",
  "conversations show",
  "tasks show",
  "documents show",
  "meetings show",
  "meetings passage",
  "people show",
  "organizations show",
  "deals show",
  "leads show",
])

/** The first argument made optional with `ref` beside it, for a command of `REF_OPENERS` or one the CLI marks. */
const withRef = (info: CommandInfo, fields: Field[], marked = false): Field[] => {
  const [first, ...rest] = fields
  if (!(marked || REF_OPENERS.has(info.path.join(" "))) || !first?.positional || !first.required) return fields
  if (fields.some((field) => field.name === "ref")) return fields
  const ref: Field = {
    ...first,
    name: "ref",
    required: false,
    schema: text(`the ref an answer gave, in place of ${first.name}; one of the two is needed`),
    either: first.name,
  }
  return [{ ...first, required: false }, ref, ...rest]
}

const optionKind = (option: OptionInfo, long: string): ValueKind => {
  if (!option.takes_value) return "switch"
  if (option.choices) return "text"
  const type = TYPES.get(long)
  if (type === "count" || type === "number" || type === "list") return type
  if (/<json>/.test(option.flags)) return "json"
  if (Array.isArray(option.default)) return "repeat"
  return /\.\.\.[>\]]/.test(option.flags) ? "variadic" : "text"
}

// The command line's own promise: `--location ""` clears the field, so an agent may send "" too.
const CLEARS = /\bempty clears\b/

const optionField = (
  option: OptionInfo,
  long: string,
  negated: OptionInfo | undefined,
  worded: (text: string) => string,
): Field => {
  const kind = optionKind(option, long)
  const described = negated ? `${option.description}; false: ${negated.description}` : option.description
  const fallback = kind === "switch" ? undefined : shown(option.default)
  // The terminal's help shows the default; an agent reads it here, unless the description already says it.
  const about = worded(
    fallback === undefined || /\bdefault\b/i.test(described) ? described : `${described}; default: ${fallback}`,
  )
  const schema =
    kind === "switch"
      ? v.pipe(v.boolean(), v.description(about))
      : option.choices
        ? v.pipe(v.picklist(option.choices as string[]), v.description(about))
        : kind === "count"
          ? // The command judges the range: `--thread-hops 0` is one, `--limit 0` is not.
            v.pipe(v.number(), v.integer(), v.minValue(0), v.description(about))
          : kind === "number"
            ? v.pipe(v.number(), v.description(about))
            : kind === "list" || kind === "repeat"
              ? // The command line takes `a,b` or the flag repeated; an agent may write one value, or a list.
                v.pipe(v.union([v.pipe(v.array(text("one value")), v.minLength(1)), text(about)]), v.description(about))
              : kind === "variadic"
                ? v.pipe(v.array(text("one value")), v.minLength(1), v.description(about))
                : kind === "json"
                  ? // A next step hands back the object an answer gave; the command takes it as JSON text.
                    v.pipe(v.union([v.string(), v.record(v.string(), v.unknown())]), v.description(about))
                  : CLEARS.test(about)
                    ? v.pipe(v.string(), v.regex(/^(?!-$)/, "not only -"), v.description(about))
                    : text(about)
  return {
    name: snake(long.slice(2)),
    required: option.mandatory,
    schema,
    positional: false,
    argv: (value) => {
      // `approval: false` where the command has `--no-approval` says so; elsewhere false is leaving the switch off.
      if (kind === "switch") return value === true ? [long] : negated ? [`--no-${long.slice(2)}`] : []
      if (kind === "variadic") return (value as unknown[]).map((one) => `${long}=${String(one)}`)
      if (kind === "repeat") return (Array.isArray(value) ? value : [value]).map((one) => `${long}=${String(one)}`)
      if (kind === "list") return [`${long}=${Array.isArray(value) ? value.map(String).join(",") : String(value)}`]
      if (kind === "json") return [`${long}=${typeof value === "string" ? value : JSON.stringify(value)}`]
      return [`${long}=${String(value)}`]
    },
  }
}

/** A list's query names its fields here: the help's Fields section, which its description points to, is not sent. */
const argumentField = (
  argument: ArgumentInfo,
  query: CommandInfo["query"] | undefined,
  worded: (text: string) => string,
): Field => {
  const own = argument.description || argument.name
  const terms = query && argument.name === "query" ? queryDescription(query) : undefined
  // A list that filters by nothing yet already says so in its own description, which the query's repeats.
  const about = worded(
    terms === undefined ? own : own === QUERY_ARGUMENT || terms.startsWith(own) ? terms : `${own}; ${terms}`,
  )
  const one = argument.choices ? v.pipe(v.picklist(argument.choices as string[]), v.description(about)) : text(about)
  return {
    name: snake(argument.name),
    required: argument.required,
    // A query is several words on the command line; an agent writes it as one string, which is one of them.
    schema: argument.variadic ? v.union([v.pipe(v.array(one), v.minLength(argument.required ? 1 : 0)), one]) : one,
    positional: true,
    argv: (value) => (Array.isArray(value) ? value.map(String) : [String(value)]),
  }
}

const OFFLINE: Field = {
  name: "offline",
  required: false,
  schema: v.pipe(v.boolean(), v.description("answer from the copy on this machine only")),
  positional: false,
  argv: (value) => (value === true ? ["--offline"] : []),
}

const TIMEOUT: Field = {
  name: "timeout",
  required: false,
  schema: v.pipe(
    v.string(),
    v.regex(/^\d+(ms|s|m|h|d)$/, "a duration: 90s, 10m, 1h"),
    v.description(
      "how long it may run: 90s, 10m, 1h. Unset, 45 s when the answer is awaited, else the owner's bound. At the " +
        "limit it stops and keeps what it did; run it again to go on",
    ),
  ),
  positional: false,
  argv: (value) => [`--timeout=${String(value)}`],
}

const stdinField = ({ name, description, json }: StdinField): Field => ({
  name,
  required: true,
  schema: json
    ? v.pipe(v.union([v.string(), v.record(v.string(), v.unknown())]), v.description(description))
    : v.pipe(v.string(), v.minLength(1), v.description(description)),
  positional: false,
  stdin: true,
  argv: () => [],
})

const fieldsOf = (
  info: CommandInfo,
  {
    omit = [],
    offline = false,
    stdin,
    ref,
    long,
  }: Pick<CatalogueOptions, "omit" | "offline" | "stdin" | "ref" | "long">,
) => {
  const offered = offline && info.effects?.remote === "read" && info.offline !== false
  const timed = info.cooperative === true || long?.(info.path) === true
  const worded = mcpWording(info, new Set([...(offered ? ["offline"] : []), ...(timed ? ["timeout"] : [])]))
  const fields: Field[] = info.arguments.map((argument) => argumentField(argument, info.query, worded))
  const read = stdin?.(info.path)
  if (read) fields.push(stdinField(read))
  const switches = new Map(info.options.filter((one) => !one.takes_value).map((one) => [longOf(one), one]))
  for (const option of info.options) {
    const long = longOf(option)
    if (!long || option.mcp === false) continue
    // `--x` false already says `--no-x`: one boolean, not two that could disagree.
    const positive = long.startsWith("--no-") ? switches.get(`--${long.slice(5)}`) : undefined
    if (positive && positive.mcp !== false) continue
    const field = optionField(
      option,
      long,
      option.takes_value ? undefined : switches.get(`--no-${long.slice(2)}`),
      worded,
    )
    // A positional and its flag alternative share one MCP input; emitting both supplies the value twice.
    if (!fields.some((existing) => existing.name === field.name)) fields.push(field)
  }
  if (offered) fields.push(OFFLINE)
  if (timed && !fields.some((field) => field.name === "timeout")) fields.push(TIMEOUT)
  return withRef(info, fields, ref?.(info.path)).filter((field) => !omit.includes(field.name))
}

const schemaOf = (fields: readonly Field[]) =>
  v.object(
    Object.fromEntries(fields.map((field) => [field.name, field.required ? field.schema : v.optional(field.schema)])),
  )

const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.every((word, at) => path[at] === word)

// A flag names a CLI option, which an agent never passes as such; the words around it are what it is about.
const keywordsOf = (examples: readonly string[], more: readonly string[]): { keywords?: string[] } => {
  const words = examples.flatMap((example) =>
    example.split(/\s+/u).filter((word) => word !== "" && !word.startsWith("-")),
  )
  return words.length || more.length ? { keywords: [...new Set([...words, ...more])] } : {}
}

/** Build the discoverable command catalogue; profile permissions annotate availability. */
export const toolsFromCommands = (commands: readonly CommandInfo[], options: CatalogueOptions = {}): AgentTool[] => {
  const {
    root = [],
    exclude = [],
    levels,
    keyOf,
    authority,
    readOnly = false,
    permissions,
    fetches,
    storeChange,
  } = options
  return flatten(commands)
    .filter(
      (info) =>
        // A group is offered only when it runs on its own; without an action it only prints its help.
        (info.commands.length === 0 || info.runnable === true) &&
        info.path.length > root.length &&
        startsWith(info.path, root) &&
        !exclude.some((skipped) => startsWith(info.path.slice(root.length), skipped)) &&
        info.mcp !== false &&
        info.lifetime === undefined &&
        (options.includeUnavailable === true ||
          (!(readOnly && (changesMessenger(info) || authority?.(info.path) || storeChange?.(info.path))) &&
            (levels === undefined && !(readOnly && permissions)
              ? true
              : commandAvailability(
                  info,
                  levels ?? {},
                  keyOf,
                  authority,
                  readOnly,
                  true,
                  permissions,
                  fetches,
                  storeChange,
                ).available))),
    )
    .map((info) => ({
      availability: () =>
        commandAvailability(
          info,
          options.currentLevels?.() ?? levels ?? {},
          keyOf,
          authority,
          readOnly,
          true,
          permissions,
          fetches,
          storeChange,
        ),
      command: info.path.slice(root.length).join(" "),
      path: info.path,
      ...described(info, options),
      ...keywordsOf(info.examples ?? [], options.keywords?.(info.path) ?? []),
      writes: writes(info.effects) && options.fetchOnly?.(info.path) !== true,
      input: schemaOf(fieldsOf(info, options)),
      ...(info.output ? { output: info.output } : {}),
    }))
}

const argvOf = (
  info: CommandInfo,
  input: Record<string, unknown>,
  profile: string,
  stdin: CatalogueOptions["stdin"],
  ref: CatalogueOptions["ref"],
  long?: CatalogueOptions["long"],
): { argv: string[]; stdin?: string } => {
  const fields = fieldsOf(info, {
    offline: true,
    ...(stdin ? { stdin } : {}),
    ...(ref ? { ref } : {}),
    ...(long ? { long } : {}),
  })
  const known = new Map(fields.map((field) => [field.name, field]))
  for (const name of Object.keys(input))
    if (!known.has(name)) throw new CliError("validation_error", `${info.path.join(" ")}: no argument "${name}"`)
  for (const field of fields) {
    if (field.either === undefined) continue
    const [ref, named] = [input[field.name], input[field.either]]
    if (ref === undefined && named === undefined)
      throw new CliError("validation_error", `${info.path.join(" ")}: "${field.either}" or "ref" is required`)
    if (ref !== undefined && named !== undefined && ref !== named)
      throw new CliError("validation_error", `${info.path.join(" ")}: give "${field.either}" or "ref", not both`)
    if (ref !== undefined && named !== undefined) input = { ...input, [field.name]: undefined }
  }
  const options: string[] = []
  const positionals: string[] = []
  let given: string | undefined
  for (const field of fields) {
    const value = input[field.name]
    if (value === undefined) {
      if (field.required) throw new CliError("validation_error", `${info.path.join(" ")}: "${field.name}" is required`)
      continue
    }
    if (field.stdin) given = typeof value === "string" ? value : JSON.stringify(value)
    for (const token of field.argv(value)) (field.positional ? positionals : options).push(token)
  }
  // Values never reach commander as tokens of their own, and positionals come after `--`: no value becomes a flag.
  const argv = [profile, ...info.path, ...options, "--json", ...(positionals.length > 0 ? ["--", ...positionals] : [])]
  return given === undefined ? { argv } : { argv, stdin: given }
}

/**
 * Runs one command for an agent through the CLI itself, in this process: the same parsing, guard, answer and
 * error as on the command line. The answer comes back as the object the command rendered, and a failure as the
 * error object the CLI would print. A write at level `ask` goes ahead; the server's stricter levels
 * apply, to the check before the run and to the command's own guard. With `connection`, the command borrows the
 * server's open connection and never opens one of its own. Which commands are offered is the catalogue's
 * decision (`toolsFromCommands`); this runs what it is handed, except a command that never returns.
 * @experimental
 */
export const runCommandForAgent = async (
  program: AgentProgram,
  path: readonly string[],
  input: Record<string, unknown>,
  ctx: AgentContext,
): Promise<AgentAnswer> => {
  try {
    const info = flatten(program.commands).find((one) => one.path.length === path.length && startsWith(one.path, path))
    if (!info || (info.commands.length > 0 && info.runnable !== true))
      throw new CliError("validation_error", `no command "${path.join(" ")}" to run`)
    if (info.lifetime)
      throw new CliError("validation_error", `"${path.join(" ")}" runs until it is stopped; an agent call must return`)
    const levels = ctx.levels?.()
    const judged =
      (levels || ctx.readOnly || ctx.permissions) &&
      judgeCommand(info, levels ?? {}, ctx.keyOf, ctx.authority, ctx.readOnly, true, ctx.permissions, ctx.fetches)
    if (judged && !judged.availability.available) {
      const refusal = ctx.command
        ? availabilityRefusal(info, judged, {
            profile: ctx.profile,
            command: ctx.command,
            levels: levels ?? {},
            permissionSources: ctx.permissionSources?.() ?? {},
            ...(ctx.permissions ? { defaults: ctx.permissions.defaults, declared: true } : {}),
          })
        : new CliError("permission_error", `${path.join(" ")}: ${judged.availability.reason}`, {
            ...(judged.availability.permission ? { permission: judged.availability.permission } : {}),
          })
      // The lock is refused by the run itself, in the terminal's words.
      if (refusal) throw new CliError(refusal.code, refusal.message, { ...refusal.details, sent: false })
    }
    const { argv, stdin } = argvOf(info, input, ctx.profile, ctx.stdin, ctx.ref, ctx.long)
    const lend = ctx.connection
    let borrowed: Promise<MessengerAdapter> | undefined

    let answered = false
    let result: unknown
    let failure: ErrorObject | undefined
    const streams = captureStreams()
    const command = `mcp ${path.join(" ")}`
    const traceId = enclosingTraceId() ?? traceOf(ctx.env ?? {}).traceId
    // Its own run for each call: outside one, every answer of a server would name the server process's run.
    const scope = {
      runId: newRunId(new Date(), command),
      command,
      startedAt: Date.now(),
      profile: ctx.profile,
      ...(traceId === undefined ? {} : { traceId }),
    }
    const code = await inRun(scope, () =>
      program.run(argv, {
        ...ctx.environment,
        streams,
        tty: false,
        // A client that gives up stops the run itself; the request's signal is the caller's word on it.
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.env ? { env: ctx.env } : {}),
        stdin: Readable.from(stdin === undefined ? [] : [stdin]),
        answer: () => null,
        agent: {
          result: (value) => {
            answered = true
            result = value
          },
          failure: (object) => {
            failure = object
          },
          ...(ctx.overrides?.length ? { overrides: ctx.overrides } : {}),
          ...(ctx.typedProfile ? { typedProfile: true } : {}),
          authority: levels !== undefined && authorityAllowed(levels),
          botApi: levels !== undefined && botApiAllowed(levels),
          ...((ctx.caller ?? currentCaller()) ? { caller: ctx.caller ?? currentCaller() } : {}),
          ...(ctx.view ? { view: ctx.view } : {}),
          ...(ctx.settled ? { settled: ctx.settled } : {}),
          ...(ctx.background ? { background: true } : {}),
          ...(ctx.started ? { started: ctx.started } : {}),
        },
        // Opened only when the command asks: a read the store answers never connects.
        ...(lend
          ? {
              relayed: {
                profile: ctx.profile,
                cwd: process.cwd(),
                connection: () => (borrowed ??= lend().then((adapter) => lentConnection(adapter))),
              },
            }
          : {}),
      }),
    )
    if (failure) return { error: reworded(failure, info) }
    if (answered) return { result }
    if (code !== 0) throw new CliError("invalid_response", `the command exited with ${code} and said nothing`)
    if (streams.stdout.length > 0)
      throw new CliError(
        "invalid_response",
        "the command printed its answer instead of handing it over — the CLI's run must pass its whole environment on",
      )
    return { result: null }
  } catch (error) {
    const object = errorObjectOf(error, failureContext(ctx.errors))
    const info = flatten(program.commands).find((one) => one.path.join(" ") === path.join(" "))
    return { error: info ? reworded(object, info) : object }
  }
}

/** A tool's title and description as an agent reads them, in the names of its own fields. */
const described = (info: CommandInfo, options: CatalogueOptions) => {
  const worded = mcpWording(info, new Set(fieldsOf(info, options).map((field) => field.name)))
  return { title: worded(info.summary ?? info.description), description: worded(info.description) }
}

const reworded = (object: ErrorObject, info: CommandInfo): ErrorObject => {
  const worded = mcpWording(info, new Set(fieldsOf(info, { offline: true }).map((field) => field.name)))
  const { message, param } = object.error
  return {
    error: {
      ...object.error,
      message: worded(message),
      ...(param === undefined ? {} : { param: worded(param).replace(/^"(.*)"$/, "$1") }),
    },
  }
}
