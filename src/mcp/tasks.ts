import { randomUUID } from "node:crypto"
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server"
import { toStandardJsonSchema } from "@valibot/to-json-schema"
import * as v from "valibot"

/** The MCP tasks extension (spec 2026-07-28, SEP-2663): a long call answers with a task the client polls. */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks"
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
const INVALID_PARAMS = -32602

/** How long a finished task's answer stays readable, from when it finished: a working task never expires. */
export const TASK_TTL_MS = 60 * 60_000
/** How often the client is asked to poll `tasks/get`. */
export const TASK_POLL_MS = 5_000
/**
 * Tasks kept at once. A new one makes room by dropping the oldest finished task whose answer was read, else the oldest
 * finished one; with every task still working, the client is refused.
 */
export const MOST_TASKS = 50

type Status = "working" | "completed" | "failed" | "cancelled"

interface Held {
  owner: string
  status: Status
  statusMessage?: string
  createdAt: string
  lastUpdatedAt: string
  result?: CallToolResult
  error?: { code: number; message: string }
  stop: AbortController
  expiry?: NodeJS.Timeout
  read?: boolean
}

/** Whether this request's client declared the tasks extension: only such a client may be answered with a task. */
export const asksForTasks = (ctx: ServerContext | undefined): boolean => {
  const declared =
    ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES as keyof NonNullable<ServerContext["mcpReq"]["envelope"]>]
  const extensions = (declared as { extensions?: Record<string, unknown> } | undefined)?.extensions
  return extensions?.[TASKS_EXTENSION] !== undefined
}

/**
 * Who may read a task: the OAuth client over HTTP, where each request may reach another server instance; the one
 * connection over stdio. A task's id is also unguessable, and another caller's id reads as unknown.
 */
export const ownerOf = (ctx: ServerContext | undefined): string => {
  const client = (ctx as { http?: { authInfo?: { clientId?: string } } } | undefined)?.http?.authInfo?.clientId
  return client ? `oauth:${client}` : "local"
}

class TaskError extends Error {
  readonly code = INVALID_PARAMS
}

export interface TaskStore {
  /** Starts `work` and answers with the task at once; `work` stops on the signal `tasks/cancel` aborts. */
  start: (
    owner: string,
    work: (signal: AbortSignal, taskId: string) => Promise<CallToolResult>,
  ) => Record<string, unknown>
  /** Keeps the stop of a run told to its client as started, so `stopAll` stops it too, until `running` ends. */
  track: (stop: AbortController, running: Promise<unknown>) => void
  get: (owner: string, taskId: string) => Record<string, unknown>
  cancel: (owner: string, taskId: string) => Record<string, never>
  /** Adds `tasks/get` and `tasks/cancel` to one server instance and says it supports the extension. */
  register: (server: McpServer) => void
  /** Stops every task still working: the server is closing. */
  stopAll: () => void
}

export const taskStore = ({
  now = () => new Date(),
  ttlMs = TASK_TTL_MS,
  pollMs = TASK_POLL_MS,
  most = MOST_TASKS,
}: {
  now?: () => Date
  ttlMs?: number
  pollMs?: number
  most?: number
} = {}): TaskStore => {
  const tasks = new Map<string, Held>()
  const shown = (taskId: string, held: Held) => ({
    taskId,
    status: held.status,
    ...(held.statusMessage ? { statusMessage: held.statusMessage } : {}),
    createdAt: held.createdAt,
    lastUpdatedAt: held.lastUpdatedAt,
    ttlMs,
    pollIntervalMs: pollMs,
  })
  const settle = (taskId: string, held: Held, change: Partial<Held>) => {
    if (held.status !== "working") return
    Object.assign(held, change, { lastUpdatedAt: now().toISOString() })
    held.expiry = setTimeout(() => tasks.delete(taskId), ttlMs)
    held.expiry.unref?.()
  }
  const find = (owner: string, taskId: string): Held => {
    const held = tasks.get(taskId)
    if (!held || held.owner !== owner) throw new TaskError("Failed to retrieve task: Task not found")
    return held
  }
  const others = new Set<AbortController>()
  const makeRoom = () => {
    if (tasks.size < most) return
    const finished = [...tasks].filter(([, held]) => held.status !== "working")
    const done = finished.find(([, held]) => held.read) ?? finished[0]
    if (!done) throw new TaskError(`${most} tasks are still working here; wait for one to finish`)
    clearTimeout(done[1].expiry)
    tasks.delete(done[0])
  }
  const store: TaskStore = {
    start: (owner, work) => {
      makeRoom()
      const taskId = randomUUID()
      const at = now().toISOString()
      const held: Held = { owner, status: "working", createdAt: at, lastUpdatedAt: at, stop: new AbortController() }
      tasks.set(taskId, held)
      void work(held.stop.signal, taskId).then(
        (result) =>
          settle(
            taskId,
            held,
            held.stop.signal.aborted ? { status: "cancelled", result } : { status: "completed", result },
          ),
        (error: unknown) =>
          settle(taskId, held, {
            status: "failed",
            statusMessage: error instanceof Error ? error.message : String(error),
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          }),
      )
      return { resultType: "task", ...shown(taskId, held) }
    },
    get: (owner, taskId) => {
      const held = find(owner, taskId)
      if (held.status !== "working") held.read = true
      return {
        ...shown(taskId, held),
        ...(held.status === "completed" && held.result ? { result: held.result } : {}),
        ...(held.status === "failed" && held.error ? { error: held.error } : {}),
      }
    },
    cancel: (owner, taskId) => {
      const held = find(owner, taskId)
      if (held.status === "working") {
        held.statusMessage = "cancelling: the command stops at its next step"
        held.stop.abort()
      }
      return {}
    },
    register: (server) => {
      const capabilities = server.server.getCapabilities() as { extensions?: Record<string, object> }
      server.server.registerCapabilities({
        extensions: { ...capabilities.extensions, [TASKS_EXTENSION]: {} },
      } as Parameters<typeof server.server.registerCapabilities>[0])
      // The SDK checks a tool's answer against its output schema, which a task does not carry. The answer the task
      // later holds is not checked: the store does not know the tool, and the same `fitted` envelope a waiting
      // client gets is what it keeps. `validateToolOutput` is private in SDK 2.4.0; tasks.test.ts fails if it is
      // renamed.
      const own = server as unknown as { validateToolOutput: (...args: unknown[]) => Promise<void> }
      const check = own.validateToolOutput.bind(server)
      own.validateToolOutput = async (tool, result, name) =>
        (result as { resultType?: unknown }).resultType === "task" ? undefined : check(tool, result, name)
      const params = toStandardJsonSchema(v.looseObject({ taskId: v.string() }))
      const answer = <T>(work: () => T): T => {
        try {
          return work()
        } catch (error) {
          if (error instanceof TaskError) throw Object.assign(new Error(error.message), { code: error.code })
          throw error
        }
      }
      server.server.setRequestHandler("tasks/get", { params }, async ({ taskId }, ctx) =>
        answer(() => store.get(ownerOf(ctx as ServerContext), taskId) as never),
      )
      server.server.setRequestHandler("tasks/cancel", { params }, async ({ taskId }, ctx) =>
        answer(() => store.cancel(ownerOf(ctx as ServerContext), taskId) as never),
      )
    },
    track: (stop, running) => {
      others.add(stop)
      void running.then(
        () => others.delete(stop),
        () => others.delete(stop),
      )
    },
    stopAll: () => {
      for (const held of tasks.values()) if (held.status === "working") held.stop.abort()
      for (const stop of others) stop.abort()
    },
  }
  return store
}
