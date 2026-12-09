import { randomUUID } from "node:crypto"
import type { Readable, Writable } from "node:stream"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { CliError, errorObjectOf, mcpErrorResult } from "@wirecat/cli-base"
import { describeProgram, flatten } from "@wirecat/cli-base/commands"
import { skillResources } from "@wirecat/cli-base/skill"
import type { ErrorObject } from "@wirecat/cli-base/standards"
import * as v from "valibot"
import { McpServer, StdioServerTransport, serveStdio } from "../bundled/mcp-server.js"
import { findCommand } from "../cli/command-contract.js"
import { environmentOf } from "../cli/context.js"
import { refuseWriteBeforeConnecting } from "../cli/early-refusal.js"
import { changesAuthorityAt, judgedTargets, laneAt, readsOverMcpAt, staysLocalAt } from "../cli/effects.js"
import { itemOf } from "../cli/envelope.js"
import { DEFAULT_OUTPUT_BYTES } from "../cli/execution.js"
import { longKindAt, mayRunLongAt } from "../cli/long.js"
import { searchWordsAt, takesRefAt } from "../cli/mcp-marks.js"
import { recalledAccount } from "../cli/messenger/accounts.js"
import { wholeList } from "../cli/messenger/chat-answers.js"
import { connectedFor, type Messenger, type MessengerContext } from "../cli/messenger/context.js"
import { lackedNeed, refuseLacking } from "../cli/messenger/lacks.js"
import { syncsFirst } from "../cli/messenger/search-sync-options.js"
import { lockRefusesAt } from "../cli/path-options.js"
import { stdinFieldOf } from "../cli/stdin-field.js"
import { rootOf } from "../cli/steps.js"
import { isUpkeep } from "../cli/upkeep.js"
import { warmEmbedders } from "../embeddings/embed.js"
import { mcpUrlOf } from "../http/public-url.js"
import { readOnlyLockOf } from "../ports/app.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { RunCaller } from "../runs/run-context.js"
import { guardFor, OWNER_RUNS_IT } from "../sends/guard.js"
import { fetchesAt, levelFor, type PermissionKey, readKeysForCommand } from "../sends/permissions.js"
import { openStore } from "../store/store.js"
import { type AgentAnswer, type AgentProgram, type AgentTool, runCommandForAgent, toolsFromCommands } from "./agent.js"
import { agentLog } from "./agent-log.js"
import { type CallerSource, callerOf, callingAgent, withCaller } from "./caller.js"
import { whileUnchanged } from "./current-settings.js"
import type { HttpOptions } from "./http/serve.js"
import { mcpHttpMarker } from "./http/state.js"
import { instructions } from "./instructions.js"
import { ConnectionLoan } from "./loan.js"
import { registerPrompts } from "./prompts.js"
import { callQueue } from "./queue.js"
import { registerResources } from "./resources.js"
import { harmless, MessengerSession, type SessionOptions } from "./session.js"
import { answeredWire } from "./stdio-wire.js"
import {
  answersOf,
  type McpCommand,
  normal,
  outputOf,
  type RunHow,
  registerCommands,
  surfaceCommands,
} from "./surface.js"
import { taskStore } from "./tasks.js"
import { agentJson } from "./text.js"
import {
  answered,
  commandOf,
  failed,
  outcomeOf,
  READ,
  type Registration,
  type ToolCall,
  tierOf,
  tool,
  toolKey,
  WRITE,
} from "./tool.js"
import { pictureTools } from "./tools.js"

export type ServerOptions = SessionOptions & { spawnJob?: import("../services/backfill-jobs.js").SpawnJob }

type Invocation = Parameters<Messenger["connect"]>[0]

/** What `run()` sets for each run itself; everything else a test or the CLI handed the server reaches its commands. */
export const PER_RUN = new Set([
  "streams",
  "stdin",
  "stdout",
  "stderr",
  "tty",
  "signal",
  "commandSignal",
  "trackCloseable",
  "exit",
  "runCommand",
  "discoveryAvailability",
  "permissionKeyOf",
  "app",
  "relayed",
  "agent",
  "answer",
  "untilStopped",
  "endUntilStopped",
  "handled",
  "mcp",
])

const SYNC_FIELDS = ["sync_first", "sync_time", "max_chats", "max_messages"]

/** A command an agent may run, as the tool name `instructions` and the audit tier read it: `chats_mark_read`. */
const keyOfCommand = (command: string) => command.replace(/[ -]/g, "_")

/** A command's `--json` answer is already an envelope; a bare list or value is wrapped as one. */
export const envelope = (command: string, value: unknown): object =>
  Array.isArray(value)
    ? wholeList(command, value)
    : value !== null && typeof value === "object" && ("item" in value || "items" in value)
      ? value
      : itemOf(value !== null && typeof value === "object" ? value : { value })

const noted = <T>(calls: Set<Promise<unknown>>, out: Promise<T>): Promise<T> => {
  calls.add(out)
  void out.then(
    () => calls.delete(out),
    () => calls.delete(out),
  )
  return out
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value

// History comes in pages: a cut command can leave a page's fetch going on the connection, as it can a plain call.
const pagesNoted = <T>(calls: Set<Promise<unknown>>, pages: AsyncIterable<T>): AsyncIterable<T> =>
  new Proxy(pages, {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown
      if (typeof value !== "function") return value
      // A generator's own `next` rejects the proxy as its receiver.
      if (key !== Symbol.asyncIterator) return value.bind(target)
      return () => {
        const iterator = (value as () => AsyncIterator<T>).call(target)
        return {
          next: (...args: [] | [unknown]) => noted(calls, iterator.next(...args)),
          ...(iterator.return
            ? { return: (done?: unknown) => noted(calls, iterator.return?.(done as T) as never) }
            : {}),
          ...(iterator.throw ? { throw: (error?: unknown) => noted(calls, iterator.throw?.(error) as never) } : {}),
          [Symbol.asyncIterator]() {
            return this
          },
        } as AsyncIterableIterator<T>
      }
    },
  })

/** The adapter as one call borrows it, noting each of its calls still under way and each page fetch it hands out. */
const watched = (adapter: MessengerAdapter, calls: Set<Promise<unknown>>): MessengerAdapter => {
  const wrappers = new Map<PropertyKey, unknown>()
  return new Proxy(adapter, {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown
      if (typeof value !== "function") return value
      const known = wrappers.get(key)
      if (known) return known
      const wrapper = (...args: unknown[]) => {
        const out = (value as (...given: unknown[]) => unknown).apply(target, args)
        if (out instanceof Promise)
          return noted(calls, out).then((resolved) =>
            isAsyncIterable(resolved) ? pagesNoted(calls, resolved) : resolved,
          )
        return isAsyncIterable(out) ? pagesNoted(calls, out) : out
      }
      wrappers.set(key, wrapper)
      return wrapper
    },
  })
}

/**
 * A command kept off MCP (`mcp: false`) is answered with why and who runs it, not "no command … did you mean": the
 * agent learns it is the owner's, in a terminal.
 */
export const refuseOffMcp = (
  commands: AgentProgram["commands"],
  asked: string,
  command: string,
  profile: string,
): void => {
  const owners = flatten(commands).find((info) => info.mcp === false && normal(info.path.join(" ")) === asked)
  if (owners)
    throw new CliError(
      "permission_error",
      `"${owners.path.join(" ")}" is not offered over MCP; ${OWNER_RUNS_IT}: ${command} ${profile} ${owners.path.join(" ")} …`,
      { sent: false },
    )
}

/**
 * A factory of servers over one session. `serveStdio` may build a probe instance and throw it away
 * before settling on the protocol era, so each call is a fresh server — and all of them share the
 * one connection, which is the thing that must not be opened twice.
 *
 * Every tool is a command of this CLI (`toolsFromCommands`), run in this process through the CLI's own `run`
 * (`runCommandForAgent`) on the session's connection. The few answers a command cannot give — a picture handed to
 * the model — stay definitions of their own (`pictureTools`).
 */
export const createServer = (
  command: Invocation,
  context: MessengerContext,
  messenger: Messenger,
  sessionOptions: ServerOptions,
) => {
  const { app, provider } = messenger
  const name = messenger.name ?? app.command
  const { settings } = context
  const root = rootOf(command)
  const environment = environmentOf(command)
  if (!environment.runCommand) throw new Error("the MCP server runs inside run(), which hands it the program")
  const program: AgentProgram = { run: environment.runCommand, commands: describeProgram(root) }
  const overrides = command.optsWithGlobals<{ permission?: string[] }>().permission ?? []
  const resolved = whileUnchanged(settings, context.env, () =>
    messenger.resolveSettings(command.optsWithGlobals(), { env: context.env }),
  )
  const refreshPermissions = () => {
    const current = resolved()
    settings.permissions = current.permissions
    settings.permissionSources = current.permissionSources
  }
  const levelOf = (key: string | null | undefined) => (key ? levelFor(settings.permissions, key).level : "allow")
  const keyOf = (path: readonly string[]): PermissionKey | null | undefined => {
    if (!messenger.permissionKey) return undefined
    try {
      return messenger.permissionKey(findCommand(root, path))
    } catch {
      return undefined
    }
  }
  const authority = changesAuthorityAt(root)
  const fetches = staysLocalAt(root)
  const ref = takesRefAt(root)
  const long = mayRunLongAt(root)
  const kindOf = longKindAt(root)
  const tasks = taskStore()
  const stdin = (path: readonly string[]) => {
    try {
      return stdinFieldOf(findCommand(root, path))
    } catch {
      return undefined
    }
  }
  const syncAllowed = (path: readonly string[]) =>
    syncsFirst(messenger) &&
    fetchesAt(levelOf("messages.sync-first")) &&
    (path[0] !== "stats" || fetchesAt(levelOf(`${path.join(".")}.sync-first`)))
  // Discovery stays complete while availability follows changes to the profile.
  const generated = toolsFromCommands(program.commands, {
    includeUnavailable: true,
    exclude: [["bot"]],
    levels: settings.permissions,
    currentLevels: () => {
      refreshPermissions()
      return settings.permissions
    },
    readOnly: readOnlyLockOf(app, context.env) !== undefined,
    storeChange: lockRefusesAt(root, app, context.env),
    keyOf,
    authority,
    fetchOnly: readsOverMcpAt(root),
    fetches,
    offline: true,
    stdin,
    keywords: searchWordsAt(root),
    ref,
    long,
  }).map((one) =>
    "sync_first" in one.input.entries && !syncAllowed(one.path)
      ? {
          ...one,
          input: v.object(
            Object.fromEntries(Object.entries(one.input.entries).filter(([field]) => !SYNC_FIELDS.includes(field))),
          ),
        }
      : one,
  )
  const catalogue = toolsFromCommands(program.commands, { exclude: [["bot"]] })
  const mounted = new Set(catalogue.map((one) => one.command))
  const withheld = (asked: string) => {
    refuseOffMcp(program.commands, asked, app.command, settings.profile)
    const one = catalogue.find((tool) => normal(tool.command) === asked)
    // The terminal's own refusal, not "no command": the messenger cannot do it.
    if (one) refuseLacking(messenger, one.path)
    if (one)
      refuseWriteBeforeConnecting(findCommand(root, one.path), {
        app,
        env: context.env,
        dryRun: false,
        resolve: messenger.resolveSettings,
      })
  }
  const pictures = Object.fromEntries(
    Object.entries(pictureTools(messenger)).filter(([key, one]) => {
      const path = commandOf(key, one).split(" ")
      if (!one.agentOnly && (!mounted.has(path.join(" ")) || lackedNeed(messenger, path.join(" ")))) return false
      return true
    }),
  )
  const pictured = new Set(Object.entries(pictures).map(([key, one]) => commandOf(key, one)))
  // A command whose one adapter method the messenger lacks only refuses: an agent is not handed it.
  const commands = generated.filter((one) => !pictured.has(one.command) && !lackedNeed(messenger, one.command))
  const writes = commands
    .filter((one) => one.writes && one.availability?.().available !== false)
    .map((one) => one.command)
  // No one is at a terminal to answer the guard's question: over MCP a write at level `ask` goes ahead.
  const goAhead = async () => {}
  const guard =
    messenger.guard?.(command, settings, context.renderer.warn, goAhead) ??
    guardFor(app, settings, context.renderer.warn, context.env, goAhead)
  const session = new MessengerSession(
    async (events) => connectedFor(command, messenger, context, { events }),
    (run, body) => context.run(body, { name: run }),
    sessionOptions,
  )

  const embedders = warmEmbedders()
  const status = tool({
    title: "This server's profile and login",
    description:
      "Which profile this server speaks for, which account it last logged in as here, and which writing commands " +
      "are on. Never connects, so it answers when the login is what is broken.",
    input: v.strictObject({}),
    annotations: { ...READ, idempotentHint: true },
    local: async () =>
      itemOf({
        profile: settings.profile,
        account: recalledAccount(app, provider, settings.profile, context.env)?.account ?? null,
        writes,
        permissions: settings.permissions,
        ...(messenger.diagnose ? { [messenger.provider]: await messenger.diagnose(command, context) } : {}),
      }),
  })
  const skills = messenger.skill ? skillResources(app, messenger.skill) : []
  const skill = skills[0]
  const log = agentLog(() => openStore({ env: context.env, command: app.command, version: app.version }))
  const audit = async (call: ToolCall, caller: RunCaller | undefined) => {
    if (!recalledAccount(app, provider, settings.profile, context.env)) return
    await log.record({ actor: { bot: callingAgent(`${app.command}-mcp`, caller) }, ...call })
  }
  const targets = judgedTargets(root)
  const passed = Object.fromEntries(Object.entries(environment).filter(([key]) => !PER_RUN.has(key)))
  const agentEnvironment = {
    ...passed,
    embedders,
    ...(sessionOptions.spawnJob ? { spawnJob: sessionOptions.spawnJob } : {}),
  }

  /**
   * One command on the session's connection, opened only if the command asks for it; its requests take turns with
   * those of the other calls (`MessengerSession`). A failure that may have been the connection's drops it, as the
   * session does for its own calls.
   */
  const invoke = (
    one: AgentTool,
    input: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
    caller: RunCaller,
    signal: AbortSignal | undefined,
    settled: (own: Promise<void>) => void,
    how: RunHow,
  ): Promise<AgentAnswer> =>
    new Promise<AgentAnswer>((resolve) => {
      // The call borrows the session's connection; it may end before that connection exists (see `ConnectionLoan`).
      const loan = new ConnectionLoan(session, `mcp ${one.command}`)
      const calls = new Set<Promise<unknown>>()
      const connection = () =>
        new Promise<MessengerAdapter>((lend, refuse) => loan.take((adapter) => lend(watched(adapter, calls)), refuse))
      void runCommandForAgent(program, one.path, input, {
        profile: settings.profile,
        errors: app.errors,
        readOnly: readOnlyLockOf(app, env) !== undefined,
        env,
        levels: () => {
          refreshPermissions()
          return settings.permissions
        },
        command: app.command,
        permissionSources: () => settings.permissionSources,
        ...(settings.sources.profile === "first word" ? { typedProfile: true } : {}),
        overrides,
        keyOf,
        authority,
        fetches,
        stdin,
        ref,
        long,
        connection,
        environment: agentEnvironment,
        caller,
        ...(signal ? { signal } : {}),
        ...(one.writes ? {} : { view: {} }),
        ...(how.background ? { background: true } : {}),
        ...(how.started ? { started: how.started } : {}),
        // A cut write leaves its adapter call going on the shared connection: the command has stopped only once
        // that call has too.
        settled: (own) => settled(own.then(() => Promise.allSettled([...calls])).then(() => undefined)),
      }).then(async (answer) => {
        await loan.end("error" in answer && !harmless(answer.error.error.code))
        resolve(answer)
      })
    })
  const queue = callQueue({ note: (line) => context.renderer.note(`mcp: ${line}`) })
  const laneOf = laneAt(root, () => ({ env: context.env, configured: resolved().configured }))
  const queued = (
    one: AgentTool,
    input: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
    caller: RunCaller,
    signal?: AbortSignal,
    how: RunHow = {},
  ): Promise<AgentAnswer> =>
    // A call the client cancelled while it waited never starts: a send behind another would still go out, and its
    // answer would be thrown away, so a retry would send it twice.
    queue.run(
      one.command,
      async (settled, holds) => {
        if (signal?.aborted)
          return { error: errorObjectOf(new CliError("cancelled", `${one.command} was cancelled before it started`)) }
        how.holding?.(holds)
        return invoke(one, input, env, caller, signal, settled, how)
      },
      laneOf(one.path, input, one.writes),
    )

  const asCommand = (one: AgentTool, source: CallerSource): McpCommand => ({
    title: one.title,
    description: one.description,
    ...(one.keywords ? { keywords: one.keywords } : {}),
    writes: one.writes,
    availability: one.availability,
    input: one.input,
    ...(one.output ? { output: outputOf(one.output), answers: answersOf(one.output) } : {}),
    ...(isUpkeep(findCommand(root, one.path)) ? { upkeep: true } : {}),
    long: (args) => kindOf(one.path, args),
    refuse: (args) => queue.refuse(one.command, laneOf(one.path, args, one.writes)),
    run: async (args, ctx, how) => {
      const startedAt = Date.now()
      // The caller's trace reaches the run, its send journal lines and its record, as `TRACEPARENT` does.
      const traceparent = ctx?.mcpReq?._meta?.traceparent
      const env = typeof traceparent === "string" ? { ...context.env, TRACEPARENT: traceparent } : context.env
      const caller = callerOf(ctx, keyOfCommand(one.command), source)
      // The connection the session opens for this call is recorded under the same caller.
      // A call refused as busy never ran, and is still audited like one cancelled before it started.
      const answer = await withCaller(caller, () => queued(one, args, env, caller, ctx?.mcpReq?.signal, how)).catch(
        (error: unknown) => ({ refused: failed(error, app.errors) }),
      )
      const result =
        "refused" in answer
          ? answer.refused
          : "error" in answer
            ? (mcpErrorResult(JSON.parse(agentJson(answer.error)) as ErrorObject) as CallToolResult)
            : (() => {
                try {
                  return answered(envelope(one.command, answer.result), DEFAULT_OUTPUT_BYTES, targets)
                } catch (error) {
                  return failed(error, app.errors)
                }
              })()
      // The audit row must not cost the agent its answer: a store that cannot be written is not this call's failure.
      await audit(
        {
          tool: keyOfCommand(one.command),
          tier: tierOf(keyOfCommand(one.command), { annotations: one.writes ? WRITE : READ }, messenger),
          ...outcomeOf(result),
          startedAt,
          finishedAt: Date.now(),
        },
        caller,
      ).catch(() => undefined)
      return result
    },
  })

  const build = (): McpServer => {
    // Built once for a stdio connection; over HTTP the session or the OAuth client identifies the caller instead.
    const callers: CallerSource = {
      env: context.env,
      client: () => server.server.getClientVersion(),
      connectionId: randomUUID(),
    }
    const server = new McpServer(
      { name: app.command, version: app.version },
      {
        instructions: instructions({
          command: app.command,
          name,
          profile: settings.profile,
          writes: [
            ...writes,
            ...Object.keys(pictures).filter((key) => pictures[key]?.annotations.readOnlyHint !== true),
          ].map(keyOfCommand),
          ...(skill ? { skill: skill.instruction } : {}),
        }),
      },
    )
    const registration: Registration = {
      command: app.command,
      messenger,
      session,
      withStore: context.withStore,
      targets,
      view: {},
      log: audit,
      around: (key, definition, work) => {
        refreshPermissions()
        const level = levelOf(toolKey(key, definition))
        if (level === "deny" || (definition.annotations.readOnlyHint !== true && level === "readonly"))
          throw new CliError("permission_error", "the current profile does not allow this command", {
            permission: toolKey(key, definition),
          })
        return work()
      },
      defaults: {
        spawnJob: sessionOptions.spawnJob,
        limit: settings.limit,
        get syncAllowed() {
          return syncsFirst(messenger) && fetchesAt(levelOf("messages.sync-first"))
        },
        guard,
        settings,
        env: context.env,
        ...(context.keyring ? { keyring: context.keyring } : {}),
        embedders,
        history: settings.record,
      },
      callers,
    }
    registerCommands(
      server,
      app.command,
      {
        ...Object.fromEntries(commands.map((one) => [one.command, asCommand(one, callers)])),
        ...Object.fromEntries(
          Object.entries(surfaceCommands({ ...pictures, status }, registration)).map(([name, one]) => [
            name,
            {
              ...one,
              availability: () => {
                refreshPermissions()
                const picture = Object.entries(pictures).find(
                  ([key, definition]) => commandOf(key, definition) === name,
                )
                if (!picture) return { available: true }
                const key = toolKey(picture[0], picture[1])
                const level = levelOf(key)
                const denied = readKeysForCommand(name.split(" ")).find((read) => levelOf(read) === "deny")
                const permission = level === "deny" || (one.writes && level === "readonly") ? key : denied
                return permission
                  ? { available: false, reason: `the profile does not allow ${permission}`, permission }
                  : { available: true }
              },
            },
          ]),
        ),
      },
      app.errors,
      withheld,
      app.messenger,
      tasks,
    )
    tasks.register(server)
    // The prompts and resources show messages, so a profile that may not read them gets neither.
    if (levelOf("messages") !== "deny") registerPrompts(server, { command: app.command, name })
    if (levelOf("messages") !== "deny")
      registerResources(server, session, {
        command: app.command,
        name,
        limit: settings.limit,
        recorded: () => recalledAccount(app, provider, settings.profile, context.env) !== undefined,
        withStore: context.withStore,
        messenger,
        guard,
        assertRead: (key) => {
          refreshPermissions()
          if (levelOf(key) === "deny")
            throw new CliError("permission_error", "the current profile does not allow this resource", {
              permission: key,
            })
        },
      })
    for (const { uri, name, title, description, mimeType, read } of skills)
      server.registerResource(name, uri, { title, description, mimeType }, read)
    return server
  }
  return {
    session,
    embedders,
    build,
    log,
    drained: async () => {
      tasks.stopAll()
      await queue.drained()
    },
    offered: [...commands.map((one) => one.command), ...pictured],
  }
}

/**
 * Serves until the client closes stdin or the process is told to stop, then closes the connection.
 * **Returning is what lets the process exit**: the transport lets go of stdin, and the session is
 * the only other thing that could hold it open.
 */
export const serveOverStdio = async (
  command: Invocation,
  context: MessengerContext,
  messenger: Messenger,
  options: ServerOptions,
): Promise<void> => {
  const { session, embedders, build, log, drained } = createServer(command, context, messenger, options)
  // Relayed by serve, or given by a test's `run()`, the session's bytes are not this process's stdio.
  const { stdin, stdout, signal } = environmentOf(command)
  const own = stdin && stdout && stdin !== process.stdin
  const wire = answeredWire((own ? stdin : process.stdin) as Readable, (own ? stdout : process.stdout) as Writable)
  const handle = serveStdio(build, {
    transport: new StdioServerTransport(wire.input, wire.output),
    onerror: (error) => context.renderer.note(`mcp: ${error.message}`),
  })

  // A one-shot pipe writes its calls and closes stdin: what it asked is still answered (FIND-1514).
  await wire.finished(own ? signal : undefined)

  try {
    wire.release()
    await handle.close()
    // A command cut off or still running for a task uses the session's connection until it stops.
    await drained()
    await session.close()
  } finally {
    await log.close()
    await embedders.close()
  }
}

/** The same server over HTTP, until Ctrl-C. */
export const serveOverHttpUntilStopped = async (
  command: Invocation,
  context: MessengerContext,
  messenger: Messenger,
  options: ServerOptions,
  http: Omit<HttpOptions, "onCode" | "onError" | "appName">,
): Promise<void> => {
  const { session, embedders, build, log, drained } = createServer(command, context, messenger, options)
  const { serveOverHttp } = await import("./http/serve.js")
  const appName = messenger.app.command
  const appEnvPrefix = messenger.app.envPrefix
  const listening = await serveOverHttp(build, {
    ...http,
    appName,
    reaches: "your messages",
    // In the background its log is a file; the code goes only to the lock that `mcp server status` reads.
    onCode: (code, expires) =>
      context.renderer.note(
        context.env[mcpHttpMarker(appEnvPrefix)] === undefined
          ? `login code for a new browser app: ${code} (until ${expires.toTimeString().slice(0, 5)}; a new one after each login)`
          : `a new login code for a browser app: \`${appName} ${context.settings.profile} mcp server status\``,
      ),
    onError: (error) => context.renderer.note(`mcp: ${error.message}`),
  }).catch(async (error: unknown) => {
    await session.close()
    await embedders.close()
    await log.close()
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
      throw new CliError("configuration_error", `port ${http.port} is in use — pass another with --port`)
    throw error
  })
  context.renderer.note(
    `serving on ${listening.url.href} — point your tunnel at it; connectors use ${mcpUrlOf(http.publicUrl).href}`,
  )

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve)
    process.once("SIGTERM", resolve)
  })

  try {
    await listening.close()
    await drained()
    await session.close()
  } finally {
    await log.close()
    await embedders.close()
  }
}
