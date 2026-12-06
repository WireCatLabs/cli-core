import { afterEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "../bundled/mcp-server.js"
import { asksForTasks, ownerOf, TASKS_EXTENSION, taskStore } from "./tasks.js"

const answer = { content: [{ type: "text" as const, text: "done" }] }

describe("taskStore", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("keeps a task to its owner: another caller's id reads as unknown", async () => {
    const store = taskStore()
    const { taskId } = store.start("oauth:a", async () => answer) as { taskId: string }
    await Promise.resolve()

    expect(store.get("oauth:a", taskId)).toMatchObject({ status: "completed", result: answer })
    expect(() => store.get("oauth:b", taskId)).toThrow("Task not found")
    expect(() => store.cancel("oauth:b", taskId)).toThrow("Task not found")
  })

  it("says why a run failed, and forgets a finished task after its time", async () => {
    vi.useFakeTimers()
    const store = taskStore({ ttlMs: 1_000 })
    const { taskId } = store.start("local", async () => {
      throw new Error("the store is locked")
    }) as { taskId: string }
    await vi.advanceTimersByTimeAsync(0)
    expect(store.get("local", taskId)).toMatchObject({
      status: "failed",
      statusMessage: "the store is locked",
      error: { code: -32603 },
    })
    await vi.advanceTimersByTimeAsync(1_000)

    expect(() => store.get("local", taskId)).toThrow("Task not found")
  })

  it("makes room by dropping a finished task, and refuses one more when all are working", async () => {
    const store = taskStore({ most: 2 })
    const forever = () => new Promise<typeof answer>(() => {})
    const first = store.start("local", async () => answer) as { taskId: string }
    await Promise.resolve()
    store.start("local", forever)
    store.start("local", forever)

    expect(() => store.get("local", first.taskId)).toThrow("Task not found")
    expect(() => store.start("local", forever)).toThrow("2 tasks are still working here")
  })

  it("drops a finished task whose answer was read before one nobody has read yet", async () => {
    const store = taskStore({ most: 2 })
    const unread = store.start("local", async () => answer) as { taskId: string }
    const read = store.start("local", async () => answer) as { taskId: string }
    await Promise.resolve()
    store.get("local", read.taskId)
    store.start("local", () => new Promise<typeof answer>(() => {}))

    expect(store.get("local", unread.taskId)).toMatchObject({ status: "completed", result: answer })
    expect(() => store.get("local", read.taskId)).toThrow("Task not found")
  })

  it("stops a run it was handed to keep when the server closes", () => {
    const store = taskStore()
    const stop = new AbortController()
    store.track(stop, new Promise(() => {}))
    store.stopAll()
    expect(stop.signal.aborted).toBe(true)
  })

  it("reads whether the request's client declared the extension, and who owns a task", () => {
    const declared = {
      mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } } },
    }
    expect(asksForTasks(declared as never)).toBe(true)
    expect(asksForTasks({ mcpReq: { envelope: {} } } as never)).toBe(false)
    expect(asksForTasks(undefined)).toBe(false)
    expect(ownerOf({ http: { authInfo: { clientId: "abc" } } } as never)).toBe("oauth:abc")
    expect(ownerOf(undefined)).toBe("local")
  })

  it("**still finds the SDK's private output check it steps around** (MCP SDK 2.4.0)", () => {
    const server = new McpServer({ name: "t", version: "1" })
    expect(typeof (server as unknown as { validateToolOutput?: unknown }).validateToolOutput).toBe("function")
    taskStore().register(server)
    expect(server.server.getCapabilities()).toMatchObject({ extensions: { [TASKS_EXTENSION]: {} } })
  })
})
