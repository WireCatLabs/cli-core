import { CliError, type KeyringStore, type Renderer, type RenderFormat, type Streams } from "@wirecat/cli-base"
import { metaOf } from "@wirecat/cli-base/commands"
import { COMPACT_FLAG, type ErrorObject } from "@wirecat/cli-base/standards"
import { type Command, Option } from "commander"
import { type Deadline, type RunBudget, runBudget } from "../background/budget.js"
import type { MessageEvent } from "../domain/models.js"
import { resolveOutput } from "../output.js"
import { type AgentViewOptions, agentView } from "../output-detail.js"
import type { AppIdentity } from "../ports/app.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { EventSink } from "../runs/events.js"
import { recorded } from "../runs/recording.js"
import { currentCaller, keepsSuccess, type RunCaller, runContextOf } from "../runs/run-context.js"
import type { OpenRecognizer } from "../speech/transcribe.js"
import type { SecretInput } from "../terminal/prompt.js"
import { commandServerRequest } from "./command-server-request.js"
import { type Closeable, withDeadline } from "./deadline.js"
import { withAbort } from "./execution.js"
import { rootOf } from "./profile.js"
import { type GlobalFlags, namedProfile, type ResolveOptions, type Settings } from "./settings.js"

/** What every CLI's commands write to, when it is not the real terminal. A CLI adds its own fields. */
export interface BaseEnvironment {
  /** The app's own compact rows (`ProgramDefinition.rows`), for `renderAnswer`. */
  rows?: import("./compact.js").RowTable
  discoveryAvailability?: (
    command: import("./command-availability.js").AvailabilityCommand,
  ) => import("./command-availability.js").CommandAvailability | undefined
  /** The permission key a command path is judged by, as the CLI declares its keys; set by `run()`. */
  permissionKeyOf?: (path: readonly string[]) => string | null | undefined
  streams?: Streams
  /** Whether a person is looking. Defaults to whether stdout is a terminal. */
  tty?: boolean
  env?: NodeJS.ProcessEnv
  /** The OS keyring in place of the real one; every test hands in `memoryKeyring()`. */
  keyring?: KeyringStore
  /** Ends a long-running command — `watch` — in place of Ctrl-C; tests hand one in. */
  commandSignal?: AbortSignal
  signal?: AbortSignal
  trackCloseable?: (closeable: Closeable) => void
  /** Where a command reads text it was not given as an argument. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean }
  /** The owner's answer to a question, or `null` with nobody at a terminal; tests hand one in. */
  answer?: (question: string) => Promise<string | null> | string | null
  /** Set by `run()`; a command's run is recorded only when it is known whose run it is. */
  app?: AppIdentity
  /** Set by `run()`: the app's own, so a shared command group opens its run with the app's settings. */
  resolveSettings?: (flags: GlobalFlags, options?: ResolveOptions) => Settings
  /** Set by `run()` for a CLI that declares its keys: its built-in levels, which only tighten the owner's. */
  permissionDefaults?: Readonly<Record<string, import("../sends/permissions.js").Level>>
  /** Set by `run()` from `process.platform` unless a test hands one in: the OS a command's paths and units are for. */
  platform?: NodeJS.Platform
  /** The local speech recognizer in place of the downloaded model; tests hand one in. */
  recognizer?: OpenRecognizer
  /** How long `store restore` and `store reset` wait on another connection's write, 1 s unless a test hands one in. */
  storeLockWaitMs?: number
  /** How long a connection's close waits on its saves and passive listens, 5 s unless a test hands one in. */
  closeWaitMs?: number
  /** How long one pass of chat re-keys holds the store's write lock and the pause after it; tests hand in no pause. */
  rekeyPacing?: { lockMs: number; pauseMs: number }
  /** Where raw bytes go when stdout is not this process's own — an MCP session relayed by serve. */
  stdout?: NodeJS.WritableStream
  /** Where a prompt and what is typed at it go, in place of the process's stderr; tests hand one in. */
  stderr?: NodeJS.WritableStream
  /** Set by `run()`: this run's exit code, so two runs in one process (serve's relay) do not share one. */
  exit?: { code?: number }
  /** Set by `run()`: the same program again, for serve to run a client's command. */
  runCommand?: (argv: string[], environment: BaseEnvironment) => Promise<number>
  /** Set by serve on a command it runs for a client through its relay. */
  relayed?: RelayedRun
  /**
   * A test's hook into `serve`: called with each event once its reply and task rules have run — to wait on "the
   * message was handled, and nothing was sent" instead of on the next event or a sleep.
   */
  handled?: (event: MessageEvent) => void
  /** A test's hook into `serve`: how long it waits after connecting before its catch-up pass. */
  startSyncDelayMs?: number
  /** A test's hook into `serve`: how often it checks for a newer store or install, and the package it checks. */
  outdated?: { everyMs?: number; packageRoot?: string }
  /** A test's hook into `serve`: how often its compact check runs, the clock it reads and whether the machine is idle. */
  compact?: { everyMs?: number; now?: () => Date; idle?: () => boolean }
  /** A test's hook into `serve`: how long it waits before its next look at a locked keyring, by attempt. */
  keyringBackoff?: (attempt: number) => number
  /** Set by an MCP server on a command it runs for an agent (`runCommandForAgent`). */
  agent?: AgentRun
  /** Set by `run()`: the words it was given, which a run keeps as `record_input` says (`maskArgv`). */
  argv?: readonly string[]
  /**
   * Set by `run()`: the rest of the command has no default deadline, and Ctrl-C, SIGTERM, a cancel or an explicit
   * `--timeout` aborts the signal it returns instead of the command, which then ends as it says — exit 0 with what it
   * got. A second signal ends the command. For a phase that keeps
   * what each step brings and may stop at any point: the history a phone pushes after linking.
   */
  untilStopped?: () => AbortSignal
  /** Set by `run()`: the deadline running now, or none (a persistent command, a phase, a background job). */
  deadline?: () => Deadline | undefined
  /**
   * Set by `run()`: ends the phase `untilStopped()` began without aborting its signal — the command saw it finish.
   * However a phase ends, the steps after it get the command's one-shot deadline again, started afresh, and a signal
   * or a cancel ends the command once more. Without `--timeout` a headless interactive command gets the default 30 s,
   * not its 5 minutes; at a terminal it stays unbounded, since a later step may still ask the person (WC-LIFE-5).
   */
  endUntilStopped?: () => void
}

/**
 * The command's answer and error go to the MCP server as objects, never as text. A write at level `ask` goes
 * ahead: nobody is at a terminal, and the profile's permissions already decided.
 */
export interface AgentRun {
  result: (value: unknown) => void
  failure: (error: ErrorObject) => void
  /** The server's own stricter levels, `key=level`, as `mcp --permission` takes them; they never loosen. */
  overrides?: readonly string[]
  /** The server's levels allow `mcp.authority`: a command that changes what a later run may do may run. */
  authority?: boolean
  /** The server's levels allow `bot.api`: a raw Bot API call, past the send guard, may run. */
  botApi?: boolean
  /** Who made the MCP call, as the server received it; the run records it instead of the server's environment. */
  caller?: RunCaller
  /**
   * The server was started for a profile named by the first word (`tg work mcp serve`), so a missing sign-in of a
   * profile this computer does not have is the typo the terminal names (`unknownProfile`).
   */
  typedProfile?: boolean
  /** Set by cli-core's own servers on a read: the answer goes out lean (`agentView`). */
  view?: AgentViewOptions
  /**
   * Handed the command's own work as the run answers. A command its deadline or a cancel cut off may not watch the
   * signal and keep going; an MCP server waits for this before the next call of the same lane starts.
   */
  settled?: (work: Promise<void>) => void
  /**
   * The client is not waiting on this call: it polls a task, or was told the run started. A long command then gets
   * the bound a terminal gives it, not the 45 s a waiting client does.
   */
  background?: boolean
  /**
   * Called once per command as the run doing its work starts, with the id `runs show` reads once the record is on
   * disk; with none when the owner turned recording off. Set with `background`.
   */
  started?: (runId: string | undefined) => void
}

export interface RelayedRun {
  /** The profile serve holds; a command for another is refused before it touches the connection. */
  profile: string
  /** The client's working directory, which its relative paths mean. */
  cwd: string
  /** A promise when the lender opens it on first use. */
  connection: () => MessengerAdapter | Promise<MessengerAdapter>
}

/**
 * A budget for a resumable sync, from the deadline running now and the CLI's `requestMs`: so a lower `--timeout`
 * means fewer requests. `requests` (`--max-pages`) can only lower it.
 */
export const runBudgetOf = (command: Command, requests?: number): RunBudget => {
  const { deadline, signal, app } = environmentOf(command)
  const now = deadline?.()
  return runBudget({
    ...(requests === undefined ? {} : { requests }),
    ...(app?.requestMs === undefined ? {} : { requestMs: app.requestMs }),
    ...(now ? { deadline: now } : {}),
    ...(signal ? { signal } : {}),
  })
}

/** A partial answer's exit code, for this run alone. */
export const setExitCode = (command: Command, code: number): void => {
  const slot = environmentOf(command).exit
  const request = commandServerRequest()
  if (slot) slot.code = code
  else if (request) request.exitCode = code
  else process.exitCode = code
}

const environments = new WeakMap<Command, BaseEnvironment>()
// Per agent call, not per `baseContext`: a command may build several (service-api.ts), and only one run is announced.
const announced = new WeakSet<AgentRun>()

export const provide = (program: Command, environment: BaseEnvironment): void => {
  environments.set(program, environment)
}

export const environmentOf = <E extends BaseEnvironment = BaseEnvironment>(command: Command): E =>
  (environments.get(rootOf(command)) ?? {}) as E

const PAGING = ["page", "limit", "all"]

/**
 * A generated API command's own `--page`, `--limit` or `--all` is the service's parameter, not the CLI's paging.
 * @experimental
 */
export const withoutOwnPaging = <F extends object>(command: Command, flags: F): F => {
  if (metaOf(command).origin !== "generated") return flags
  const own = PAGING.filter((name) => command.options.some((option) => option.attributeName() === name))
  return own.length > 0
    ? (Object.fromEntries(Object.entries(flags).filter(([name]) => !own.includes(name))) as F)
    : flags
}

/**
 * The command's flags as settings read them, an MCP server's `--permission` levels first: they reach a run on its
 * agent, never in argv.
 * @experimental
 */
export const withAgentLevels = <F extends { permission?: string[] }>(command: Command, flags: F): F => {
  const overrides = environmentOf(command).agent?.overrides ?? []
  const read = withoutOwnPaging(command, flags)
  return overrides.length > 0 ? { ...read, permission: [...overrides, ...(read.permission ?? [])] } : read
}

/**
 * The input and output `readSecret` uses for this command: the run's own, so a prompt goes where the run's other
 * output goes and a test that captures it sees it. `readSecret(prompt, { ...secretInputOf(this), echo: true })`.
 */
export const secretInputOf = (command: Command): Pick<SecretInput, "input" | "output"> => {
  const { stdin, stderr } = environmentOf(command)
  return { ...(stdin ? { input: stdin } : {}), ...(stderr ? { output: stderr } : {}) }
}

const detailOf = ({ brief, full }: { brief?: boolean; full?: boolean }): { hitDetail?: "brief" | "full" } => {
  if (brief && full) throw new CliError("validation_error", "--brief and --full ask for opposite things — pick one")
  return brief ? { hitDetail: "brief" } : full ? { hitDetail: "full" } : {}
}

const COMPACT_KEY = new Option(COMPACT_FLAG).attributeName()

/**
 * `--json=a,b` sets the root's `fields`. A command may declare a `--fields` of its own (Google's partial-response
 * mask), which `optsWithGlobals` would put in its place.
 */
export const outputFieldsOf = (command: Command): { fields?: string } => {
  const fields: unknown = rootOf(command).getOptionValue("fields")
  return typeof fields === "string" ? { fields } : {}
}

/** Whether the run asked for one line per item (WC-OUT-24). */
export const compactOf = (command: Command): boolean => command.optsWithGlobals()[COMPACT_KEY] === true

/**
 * The entities whose records an agent's read gets lean: a message, a chat, a person, a deal — not a report, a check
 * or a count, whose empty fields and lists are the answer, even when it carries a `ref`.
 */
export const RECORD_ENTITIES: ReadonlySet<string> = new Set([
  "message",
  "chat",
  "contact",
  "member",
  "topic",
  "attachment",
  "hit",
  "meeting_hit",
  "conversation_hit",
  "mention",
  "note",
  "document",
  "document_entry",
  "deal",
  "lead",
  "crm_person",
  "crm_organization",
  "task",
  "task_card",
  "meeting",
  "event",
])

/**
 * Where an agent's run takes its answer: lean (`agentView`) for a read whose declared entity is a record entity
 * (`RECORD_ENTITIES`), unless `--full` or `--json=a,b` asks for every field; as it is for any other answer.
 */
const captureFor = (command: Command, agent: AgentRun): ((value: unknown) => void) => {
  const whole =
    command.optsWithGlobals<{ full?: boolean }>().full === true || outputFieldsOf(command).fields !== undefined
  const records = RECORD_ENTITIES.has(metaOf(command).output?.entity ?? "")
  return agent.view && records && !whole ? (value) => agent.result(agentView(value)) : agent.result
}

/** For the commands that print but never need settings or a connection. */
export const outputFor = (command: Command) => {
  const { streams, tty, env, agent } = environmentOf(command)
  const { fields: _own, ...flags } = command.optsWithGlobals()
  return resolveOutput({
    ...flags,
    ...outputFieldsOf(command),
    ...detailOf(command.optsWithGlobals<{ brief?: boolean; full?: boolean }>()),
    compact: compactOf(command),
    ...(agent ? { capture: captureFor(command, agent) } : {}),
    ...(streams ? { streams } : {}),
    ...(env ? { env } : {}),
    ...(tty === undefined ? {} : { tty }),
  })
}

export interface BaseContext {
  settings: Settings
  renderer: Renderer
  format: RenderFormat
  /** Whether the human view may use colour — for views that print their own text. */
  color: boolean
  streams: Streams
  /** One line per item; `renderAnswer` draws it, `full` keeps each text whole. */
  compact?: boolean
  full?: boolean
  env: NodeJS.ProcessEnv
  keyring?: KeyringStore
  /**
   * Runs the body inside `--timeout`, closing whatever was tracked when it expires, and records it
   * when `--record` asks or it fails. Whatever holds the process open — a connection — must be
   * tracked **before** it can block, or a timed-out command reports the timeout and then hangs.
   */
  /**
   * `unbounded` is for a command that ends itself at `--timeout` — `watch` — rather than failing there.
   * `name` names the run when one command runs many — each MCP tool call is its own run.
   * `announces: false` keeps a short run before the long work from being the one an agent is told started
   * (`AgentRun.started`): the next run is.
   * `keepsFailure` false leaves a failure unkept: serve's next look at a locked keyring, already recorded once. A run
   * `--record` keeps is kept still: the owner asked for every run.
   */
  run: <T>(
    body: (events: EventSink) => Promise<T>,
    options?: { unbounded?: boolean; name?: string; announces?: boolean; keepsFailure?: (error: unknown) => boolean },
  ) => Promise<T>
  track: (closeable: Closeable) => void
}

type Resolve = (flags: GlobalFlags, options?: ResolveOptions) => Settings

/** Everything a command needs that no messenger decides, resolved once. */
export const baseContext = (command: Command, resolveSettings: Resolve): BaseContext => {
  const environment = environmentOf(command)
  const env = environment.env ?? process.env
  const settings = resolveSettings(withAgentLevels(command, command.optsWithGlobals<GlobalFlags>()), { env })
  const { renderer, format, color, streams, compact, full } = resolveOutput({
    ...settings,
    env,
    compact: compactOf(command),
    ...detailOf(command.optsWithGlobals<{ brief?: boolean; full?: boolean }>()),
    ...outputFieldsOf(command),
    ...(environment.agent ? { capture: captureFor(command, environment.agent) } : {}),
    ...(environment.streams ? { streams: environment.streams } : {}),
    ...(environment.tty === undefined ? {} : { tty: environment.tty }),
  })
  const closeables: Closeable[] = []
  const ranFor = namedProfile(settings)
  // A command can open several runs: `messages sync` fetches, then applies task rules, then counts mentions.
  // Its answer's meta.run_id names the first, the one with the requests; a named side run never takes it.
  let namedTheAnswer = false

  return {
    settings,
    renderer,
    format,
    color,
    streams,
    ...(compact ? { compact, full: full === true } : {}),
    env,
    ...(environment.keyring ? { keyring: environment.keyring } : {}),
    // The deadline inside the record, so a timeout finishes the run as failed rather than leaving it running.
    run: (body, { unbounded = false, name, announces = true, keepsFailure } = {}) => {
      if (!environment.app)
        return withAbort(environment.commandSignal, () =>
          withDeadline(unbounded ? undefined : settings.commandTimeoutMs, closeables, () => body(() => {})),
        )
      // An agent's run is named `mcp <command>`, so `search runs` and `sends list` tell it from the owner's.
      const runName = name ?? `${environment.agent ? "mcp " : ""}${commandPath(command)}`
      const answersFor = !environment.agent && name === undefined && !namedTheAnswer
      if (answersFor) namedTheAnswer = true
      return recorded(
        {
          app: environment.app,
          command: runName,
          context: runContextOf({
            bin: environment.app.command,
            command: runName,
            program: rootOf(command),
            ...(environment.argv ? { argv: environment.argv } : {}),
            env,
            recordInput: settings.recordInput ?? true,
            caller: environment.agent?.caller ?? currentCaller(),
          }),
          ...(ranFor === undefined ? {} : { profile: ranFor }),
          record: keepsSuccess({
            record: settings.record,
            fromFlag: settings.sources?.record === "flag",
            env,
            caller: environment.agent?.caller ?? currentCaller(),
            persistent: metaOf(command).lifetime === "persistent",
          }),
          keepFailed: settings.keepFailedRuns,
          ...(keepsFailure ? { keepsFailure } : {}),
          trace: settings.trace,
          keepDays: settings.keepRunsForDays,
          ...(settings.keepSuccessfulRunsForDays === undefined
            ? {}
            : { keepSuccessDays: settings.keepSuccessfulRunsForDays }),
          ...(settings.keepStoreRunsForDays === undefined ? {} : { keepStoreDays: settings.keepStoreRunsForDays }),
          ...(settings.runsSizeLimitMb === undefined ? {} : { maxBytes: settings.runsSizeLimitMb * 1024 * 1024 }),
          processRun: answersFor,
          ...(announces && environment.agent?.started && !announced.has(environment.agent)
            ? {
                opened: (runId: string | undefined) => {
                  if (!environment.agent || announced.has(environment.agent)) return
                  announced.add(environment.agent)
                  environment.agent.started?.(runId)
                },
              }
            : {}),
          format,
          streams,
          env,
        },
        (events) =>
          withAbort(environment.commandSignal, () =>
            withDeadline(unbounded ? undefined : settings.commandTimeoutMs, closeables, () => body(events)),
          ),
      )
    },
    track: (closeable) => {
      closeables.push(closeable)
      environment.trackCloseable?.(closeable)
    },
  }
}

/**
 * A shared group's command inside cli-core's run, with the settings of the app `run()` was given: recorded, and ended
 * by `--timeout` (WC-LIFE-5, WC-LIFE-15). The group's own opener still decides whether it needs a profile. A program
 * parsed without `run()` has no run to open, so `body` just runs.
 */
export const inCommandRun = <T>(command: Command, body: (events: EventSink) => Promise<T>): Promise<T> => {
  const { resolveSettings } = environmentOf(command)
  if (!resolveSettings) return body(() => {})
  return baseContext(command, (flags, options) => resolveSettings(flags, { ...options, needsProfile: false })).run(body)
}

/** `messages send` — the words that name commands, never the arguments: those can be a message. */
const commandPath = (command: Command): string => {
  const words: string[] = []
  for (let current: Command | null = command; current?.parent; current = current.parent) words.unshift(current.name())
  return words.join(" ")
}
