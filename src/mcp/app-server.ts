import type { Readable, Writable } from "node:stream"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { CliError, errorObjectOf, mcpErrorResult } from "@wirecat/cli-base"
import { describeProgram } from "@wirecat/cli-base/commands"
import { skillResources } from "@wirecat/cli-base/skill"
import type { ErrorObject } from "@wirecat/cli-base/standards"
import { McpServer, StdioServerTransport, serveStdio } from "../bundled/mcp-server.js"
import { type BaseContext, environmentOf } from "../cli/context.js"
import { changesAuthorityAt, judgedTargets, laneAt, readsOverMcpAt, staysLocalAt } from "../cli/effects.js"
import { DEFAULT_OUTPUT_BYTES } from "../cli/execution.js"
import { longKindAt, mayRunLongAt } from "../cli/long.js"
import { searchWordsAt, takesRefAt } from "../cli/mcp-marks.js"
import { lockRefusesAt } from "../cli/path-options.js"
import type { CommandPermissions } from "../cli/permission-keys.js"
import type { GlobalFlags, ResolveOptions, Settings } from "../cli/settings.js"
import { rootOf } from "../cli/steps.js"
import { isUpkeep } from "../cli/upkeep.js"
import { mcpUrlOf } from "../http/public-url.js"
import { type AppIdentity, readOnlyLockOf } from "../ports/app.js"
import { type AgentProgram, type CommandAvailability, runCommandForAgent, toolsFromCommands } from "./agent.js"
import { whileUnchanged } from "./current-settings.js"
import type { HttpOptions } from "./http/serve.js"
import { mcpHttpMarker } from "./http/state.js"
import { appInstructions } from "./instructions.js"
import { callQueue } from "./queue.js"
import { envelope, PER_RUN, refuseOffMcp } from "./server.js"
import { answeredWire } from "./stdio-wire.js"
import { answersOf, type McpCommand, registerCommands } from "./surface.js"
import { taskStore } from "./tasks.js"
import { agentJson } from "./text.js"
import { answered, failed } from "./tool.js"

/** The `mcp serve` command running the server; named so, since a module here never imports commander. */
type Command = Parameters<typeof rootOf>[0]

/** What the shared MCP server needs of a CLI that is not a messenger. */
export interface AppServerOptions {
  app: AppIdentity
  /** `Google Calendar`. */
  name: string
  /** The kinds of text other people wrote that the answers carry (WC-MCP-11). */
  untrusted: readonly [string, ...string[]]
  resolveSettings: (flags: GlobalFlags, options?: ResolveOptions) => Settings
  /** The CLI's own keys and defaults (`configuration.permissions`). */
  permissions?: CommandPermissions | undefined
  /** The CLI's SKILL.md, served as a resource. */
  skill?: URL
  /**
   * What the CLI alone knows stops a command for this profile — drive's OAuth grant that lacks a scope. Asked on every
   * call and every search, after the permissions; `undefined` leaves the permissions' answer.
   */
  availability?: (path: readonly string[], profile: string) => CommandAvailability | undefined
}

/** `mcp` itself is left out: an agent cannot start a server from inside one. */
const EXCLUDED = [["mcp"]]

// cli-base's command description leaves aliases and upkeep out, so they are read from the tree itself.
const treeFacts = (root: Command, path: readonly string[]): { aliases?: readonly string[]; upkeep?: true } => {
  let at: Command | undefined = root
  for (const name of path) at = at?.commands.find((child) => child.name() === name)
  const aliases = at?.aliases() ?? []
  return { ...(aliases.length > 0 ? { aliases } : {}), ...(isUpkeep(at) ? { upkeep: true as const } : {}) }
}

/**
 * Every command of the program is a tool, run in this process through the CLI's own `run` — the same parsing,
 * permissions, guard and answer as on the command line. A fresh server per `build`, as `serveStdio` and each HTTP
 * session ask; they share nothing a call could leave behind.
 */
export const createAppServer = (command: Command, context: BaseContext, options: AppServerOptions) => {
  const { app } = options
  const root = rootOf(command)
  const environment = environmentOf(command)
  if (!environment.runCommand) throw new Error("the MCP server runs inside run(), which hands it the program")
  const program: AgentProgram = { run: environment.runCommand, commands: describeProgram(root) }
  const flags = command.optsWithGlobals<GlobalFlags & { permission?: string[] }>()
  const overrides = flags.permission ?? []
  const { settings } = context
  const current = whileUnchanged(settings, context.env, () => options.resolveSettings(flags, { env: context.env }))
  const levels = () => current().permissions
  const readOnly = () => readOnlyLockOf(app, context.env) !== undefined
  const authority = changesAuthorityAt(root)
  const fetches = staysLocalAt(root)
  const targets = judgedTargets(root)
  const ref = takesRefAt(root)
  const long = mayRunLongAt(root)
  const kindOf = longKindAt(root)
  const tasks = taskStore()
  const passed = Object.fromEntries(Object.entries(environment).filter(([key]) => !PER_RUN.has(key)))
  // In lanes, as on the messenger's server: reads run beside each other, writes and fetches one at a time.
  const queue = callQueue({ note: (line) => context.renderer.note(`mcp: ${line}`) })
  const laneOf = laneAt(root, () => ({ env: context.env, configured: current().configured }))
  const tools = toolsFromCommands(program.commands, {
    includeUnavailable: true,
    exclude: EXCLUDED,
    levels: settings.permissions,
    currentLevels: levels,
    readOnly: readOnly(),
    storeChange: lockRefusesAt(root, app, context.env),
    authority,
    fetchOnly: readsOverMcpAt(root),
    fetches,
    permissions: options.permissions,
    keywords: searchWordsAt(root),
    ref,
    long,
  })
  const availability = (one: (typeof tools)[number]) => (): CommandAvailability => {
    const permitted = one.availability?.() ?? { available: true }
    if (!permitted.available) return permitted
    return options.availability?.(one.path, settings.profile) ?? permitted
  }
  const commands: Record<string, McpCommand> = Object.fromEntries(
    tools.map((one) => [
      one.command,
      {
        title: one.title,
        description: one.description,
        ...(one.keywords ? { keywords: one.keywords } : {}),
        ...treeFacts(root, one.path),
        writes: one.writes,
        availability: availability(one),
        input: one.input,
        ...(one.output ? { answers: answersOf(one.output) } : {}),
        long: (input) => kindOf(one.path, input),
        refuse: (input) => queue.refuse(one.command, laneOf(one.path, input, one.writes)),
        run: async (input, ctx, how = {}): Promise<CallToolResult> => {
          const own = options.availability?.(one.path, settings.profile)
          if (own && !own.available)
            return failed(
              new CliError("permission_error", `${one.command}: ${own.reason ?? "unavailable for this profile"}`, {
                ...(own.permission ? { permission: own.permission } : {}),
              }),
              app.errors,
            )
          const traceparent = ctx?.mcpReq?._meta?.traceparent
          const env = typeof traceparent === "string" ? { ...context.env, TRACEPARENT: traceparent } : context.env
          const signal = ctx?.mcpReq?.signal
          const answer = await queue.run(
            one.command,
            async (settled, holds) => {
              // A call the client cancelled while it waited never starts, as on the messenger's server.
              if (signal?.aborted)
                return {
                  error: errorObjectOf(new CliError("cancelled", `${one.command} was cancelled before it started`)),
                }
              how.holding?.(holds)
              return runCommandForAgent(program, one.path, input, {
                profile: settings.profile,
                errors: app.errors,
                readOnly: readOnly(),
                env,
                levels,
                command: app.command,
                permissionSources: () => current().permissionSources ?? {},
                overrides,
                authority,
                fetches,
                permissions: options.permissions,
                ref,
                long,
                environment: passed,
                ...(signal ? { signal } : {}),
                ...(one.writes ? {} : { view: {} }),
                ...(how.background ? { background: true } : {}),
                ...(how.started ? { started: how.started } : {}),
                settled,
              })
            },
            laneOf(one.path, input, one.writes),
          )
          if ("error" in answer)
            return mcpErrorResult(JSON.parse(agentJson(answer.error)) as ErrorObject) as CallToolResult
          try {
            return answered(envelope(one.command, answer.result), DEFAULT_OUTPUT_BYTES, targets)
          } catch (error) {
            return failed(error, app.errors)
          }
        },
      },
    ]),
  )
  const skills = options.skill ? skillResources(app, options.skill) : []
  const skill = skills[0]
  const build = (): McpServer => {
    const server = new McpServer(
      { name: app.command, version: app.version },
      {
        instructions: appInstructions({
          command: app.command,
          name: options.name,
          profile: settings.profile,
          untrusted: options.untrusted,
          ...(skill ? { skill: skill.instruction } : {}),
        }),
      },
    )
    registerCommands(
      server,
      app.command,
      commands,
      app.errors,
      (asked) => refuseOffMcp(program.commands, asked, app.command, settings.profile),
      app.messenger,
      tasks,
    )
    tasks.register(server)
    for (const { uri, name, title, description, mimeType, read } of skills)
      server.registerResource(name, uri, { title, description, mimeType }, read)
    return server
  }
  const drained = async () => {
    tasks.stopAll()
    await queue.drained()
  }
  return { build, drained, offered: Object.keys(commands) }
}

/** Serves until the client closes stdin or the process is told to stop. */
export const serveAppOverStdio = async (
  command: Command,
  context: BaseContext,
  options: AppServerOptions,
): Promise<void> => {
  const { build, drained } = createAppServer(command, context, options)
  const { stdin, stdout, signal } = environmentOf(command)
  const own = stdin && stdout && stdin !== process.stdin
  const wire = answeredWire((own ? stdin : process.stdin) as Readable, (own ? stdout : process.stdout) as Writable)
  const handle = serveStdio(build, {
    transport: new StdioServerTransport(wire.input, wire.output),
    onerror: (error) => context.renderer.note(`mcp: ${error.message}`),
  })
  await wire.finished(own ? signal : undefined)
  wire.release()
  await handle.close()
  await drained()
}

/** The same server over HTTP, until Ctrl-C. */
export const serveAppOverHttp = async (
  command: Command,
  context: BaseContext,
  options: AppServerOptions,
  http: Omit<HttpOptions, "onCode" | "onError" | "appName">,
): Promise<void> => {
  const { app } = options
  const { build, drained } = createAppServer(command, context, options)
  const { serveOverHttp } = await import("./http/serve.js")
  const listening = await serveOverHttp(build, {
    ...http,
    appName: app.command,
    reaches: `your ${options.name}`,
    onCode: (code, expires) =>
      context.renderer.note(
        context.env[mcpHttpMarker(app.envPrefix)] === undefined
          ? `login code for a new browser app: ${code} (until ${expires.toTimeString().slice(0, 5)}; a new one after each login)`
          : `a new login code for a browser app: \`${app.command} ${context.settings.profile} mcp server status\``,
      ),
    onError: (error) => context.renderer.note(`mcp: ${error.message}`),
  }).catch((error: unknown) => {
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
  await listening.close()
  await drained()
}
