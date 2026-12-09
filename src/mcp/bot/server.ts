import { randomUUID } from "node:crypto"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { CliError, errorObjectOf, mcpErrorResult } from "@wirecat/cli-base"
import { flatten } from "@wirecat/cli-base/commands"
import { skillResources } from "@wirecat/cli-base/skill"
import type { ErrorObject } from "@wirecat/cli-base/standards"
import * as v from "valibot"
import { McpServer, StdioServerTransport, serveStdio } from "../../bundled/mcp-server.js"
import type { BotMessenger } from "../../cli/bot/port.js"
import { changesMessenger, type Lane } from "../../cli/effects.js"
import { itemOf } from "../../cli/envelope.js"
import { wholeList } from "../../cli/messenger/chat-answers.js"
import type { Settings } from "../../cli/settings.js"
import { MESSENGER_CHANGE_REFUSAL, readOnlyLockOf, readOnlyRefusal } from "../../ports/app.js"
import type { RunCaller } from "../../runs/run-context.js"
import type { Level, PermissionKey } from "../../sends/permissions.js"
import { type AgentAnswer, type AgentProgram, runCommandForAgent, toolsFromCommands } from "../agent.js"
import { type CallerSource, callerOf } from "../caller.js"
import { callQueue } from "../queue.js"
import { answeredWire } from "../stdio-wire.js"
import { type McpCommand, normal, registerCommands } from "../surface.js"
import { agentJson } from "../text.js"
import { answered } from "../tool.js"
import { botInstructions } from "./instructions.js"

/** The CLI's own `run`, which cli-core cannot import. It must pass the whole environment it is given on. */
export type RunBotCommand = AgentProgram["run"]

export interface BotServerOptions {
  bot: BotMessenger
  /** The CLI's `run` and whole command tree; bot commands and bot-scoped configuration are discoverable. */
  program: AgentProgram
  settings: Pick<Settings, "profile" | "permissions" | "readOtherBots"> & Partial<Pick<Settings, "permissionSources">>
  /** The levels in force now, read before every call; `settings.permissions` when unset. */
  levels?: () => Readonly<Record<PermissionKey, Level>>
  /** The key a CLI's own bot command is guarded by, from its full path, when `keyForCommand` does not know it. */
  keyOf?: (path: readonly string[]) => PermissionKey | null | undefined
  /** Whether a command changes what a later run may do; such a command requires `mcp.authority` to execute. */
  authority?: (path: readonly string[]) => boolean
  /** Whether a command does not change the source (`readsOverMcpAt`): offered through the read tool. */
  fetchOnly?: (path: readonly string[]) => boolean
  /** Whether a command changes only this computer (`staysLocalAt`): setup's "read only" answer lets it run. */
  fetches?: (path: readonly string[]) => boolean
  /** The lane a call runs in (`laneAt`); unset, every call is a write and the server runs one call at a time. */
  lane?: (path: readonly string[], input: Record<string, unknown>, writes: boolean) => Lane
  env: NodeJS.ProcessEnv
  skill?: URL
  /** Where the server says that a command outlived its answer by longer than the queue waits. */
  note?: (line: string) => void
}

/** A command's `--json` answer is already an envelope; a bare list or value is wrapped as one. */
const body = (command: string, value: unknown): object =>
  Array.isArray(value)
    ? wholeList(`bot ${command}`, value)
    : value !== null && typeof value === "object" && ("item" in value || "items" in value)
      ? value
      : itemOf(value !== null && typeof value === "object" ? value : { value })

export const createBotServer = (options: BotServerOptions) => {
  const { bot, program, settings, env } = options
  const command = bot.app.command
  const levels = options.levels ?? (() => settings.permissions)
  const authority = (path: readonly string[]) =>
    options.authority?.(path) === true || (path[0] === "config" && (path[1] === "set" || path[1] === "unset"))
  const catalogue = {
    includeUnavailable: true,
    levels: settings.permissions,
    currentLevels: levels,
    readOnly: readOnlyLockOf(bot.app, env) !== undefined,
    ...(options.keyOf ? { keyOf: options.keyOf } : {}),
    authority,
    ...(options.fetchOnly ? { fetchOnly: options.fetchOnly } : {}),
    ...(options.fetches ? { fetches: options.fetches } : {}),
    offline: true,
    // Another bot's copy is this bot's to read only where `read_other_bots` says so.
    ...(settings.readOtherBots ? {} : { omit: ["all_bots", "bots"] }),
  }
  const tools = [
    ...toolsFromCommands(program.commands, { ...catalogue, root: ["bot"] }),
    ...toolsFromCommands(
      program.commands.filter((one) => one.path[0] === "config"),
      {
        ...catalogue,
        omit: ["bot", "personal", "defaults"],
      },
    ),
  ]
  const writes = tools
    .filter((tool) => tool.writes && tool.availability?.().available !== false)
    .map((tool) => tool.command)
  const skills = options.skill ? skillResources(bot.app, options.skill) : []
  const skill = skills[0]

  // In lanes, as on the messenger's server. Each command opens its own Bot API client, and the journal, the registry
  // and the recipient list are each read and written with no await between, so only what a lane orders waits.
  const queue = callQueue(options.note ? { note: options.note } : {})
  const laneOf = options.lane ?? ((): Lane => "writes")
  const invoke = (
    path: readonly string[],
    input: Record<string, unknown>,
    writes: boolean,
    caller?: RunCaller,
    signal?: AbortSignal,
  ): Promise<AgentAnswer> =>
    // A call the client cancelled while it waited never starts: a send behind another would still go out, and its
    // answer would be thrown away, so a retry would send it twice.
    queue.run(
      path.join(" "),
      async (settled) =>
        signal?.aborted
          ? { error: errorObjectOf(new CliError("cancelled", `${path.join(" ")} was cancelled before it started`)) }
          : runCommandForAgent(program, path, path[0] === "config" ? { ...input, bot: true } : input, {
              profile: settings.profile,
              errors: bot.app.errors,
              readOnly: readOnlyLockOf(bot.app, env) !== undefined,
              env,
              levels,
              command,
              permissionSources: () => settings.permissionSources ?? {},
              ...(options.keyOf ? { keyOf: options.keyOf } : {}),
              authority,
              ...(options.fetches ? { fetches: options.fetches } : {}),
              ...(caller ? { caller } : {}),
              ...(signal ? { signal } : {}),
              settled,
            }),
      laneOf(path, input, writes),
    )

  const build = (): McpServer => {
    const callers: CallerSource = { env, client: () => server.server.getClientVersion(), connectionId: randomUUID() }
    const server = new McpServer(
      { name: `${command}-bot-${settings.profile}`, version: bot.app.version },
      {
        instructions: botInstructions({
          command,
          name: bot.name ?? command,
          profile: settings.profile,
          writes,
          ...(skill ? { skill: skill.instruction } : {}),
        }),
      },
    )
    for (const { uri, name, title, description, mimeType, read } of skills)
      server.registerResource(name, uri, { title, description, mimeType }, read)

    const commands: Record<string, McpCommand> = Object.fromEntries(
      tools.map((tool) => [
        tool.command,
        {
          title: tool.title,
          description: tool.description,
          writes: tool.writes,
          availability: tool.availability,
          input: tool.input,
          run: async (args, ctx) => {
            const caller = callerOf(ctx, `${command}_${tool.command.replaceAll(" ", "_")}`, callers)
            const answer = await invoke(tool.path, args, tool.writes, caller, ctx?.mcpReq?.signal)
            return "error" in answer
              ? (mcpErrorResult(JSON.parse(agentJson(answer.error)) as ErrorObject) as CallToolResult)
              : answered(body(tool.command, answer.result))
          },
        } satisfies McpCommand,
      ]),
    )
    commands.status = {
      title: "This server's bot and profile",
      description:
        "Which profile this server speaks for, where its bot token comes from, which bot it is, and which " +
        "writing commands are on. Sends nothing.",
      writes: false,
      input: v.object({}),
      run: async () => {
        const auth = await invoke(["bot", "auth", "show"], {}, false)
        const shown = "error" in auth ? auth.error : ((auth.result as { item?: unknown } | null)?.item ?? auth.result)
        return answered(
          itemOf({
            profile: settings.profile,
            kind: "bot",
            auth: shown,
            writes: tools
              .filter((tool) => tool.writes && tool.availability?.().available !== false)
              .map((tool) => tool.command),
            permissions: levels(),
          }),
        )
      },
    }
    registerCommands(
      server,
      `${command}_bot`,
      commands,
      undefined,
      (asked) => {
        const lock = readOnlyLockOf(bot.app, env)
        const one = flatten(program.commands).find(
          (info) => info.path[0] === "bot" && normal(info.path.slice(1).join(" ")) === asked,
        )
        if (lock && one && changesMessenger(one)) throw readOnlyRefusal(lock, MESSENGER_CHANGE_REFUSAL)
      },
      bot.app.messenger,
    )
    return server
  }
  return { build, tools, drained: queue.drained, offered: tools.map((tool) => tool.command) }
}

/** Serves until the client closes stdin or the process is told to stop; returning lets the process exit. */
export const serveBotOverStdio = async (options: BotServerOptions, note: (message: string) => void): Promise<void> => {
  const { build, drained } = createBotServer({ note, ...options })
  const wire = answeredWire(process.stdin, process.stdout)
  const handle = serveStdio(build, {
    transport: new StdioServerTransport(wire.input, wire.output),
    onerror: (error) => note(`mcp: ${error.message}`),
  })
  // A one-shot pipe closes stdin after its calls: they are still answered, as by the other servers (FIND-1514).
  await wire.finished()
  wire.release()
  await handle.close()
  await drained()
}
