import { afterEach, describe, expect, it, vi } from "vitest"
import { callQueue } from "./queue.js"

const turns = async (count = 5) => {
  for (let turn = 0; turn < count; turn++) await Promise.resolve()
}

describe("callQueue", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("answers a call at once and holds the next one until its command stops", async () => {
    const queue = callQueue()
    let stop: () => void = () => {}
    const own = new Promise<void>((resolve) => {
      stop = resolve
    })
    const order: string[] = []

    const first = await queue.run("first", async (settled) => {
      settled(own)
      return "cut off"
    })
    const second = queue.run("second", async () => {
      order.push("second")
      return "done"
    })
    await turns()

    expect(first).toBe("cut off")
    expect(order).toEqual([])
    stop()
    expect(await second).toBe("done")
  })

  it("starts the next call once the limit passes, and says so", async () => {
    vi.useFakeTimers()
    const notes: string[] = []
    const queue = callQueue({ settleMs: 1_000, note: (line) => notes.push(line) })
    await queue.run("messages sync", async (settled) => {
      settled(new Promise<void>(() => {}))
    })
    const second = queue.run("chats list", async () => "done")
    await vi.advanceTimersByTimeAsync(999)
    expect(notes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)

    expect(await second).toBe("done")
    expect(notes).toEqual(["messages sync was still running 1 s after its answer; the next call starts"])
  })

  it("goes on after a call that failed, and a call that handed over nothing", async () => {
    const queue = callQueue()
    await expect(
      queue.run("first", async () => {
        throw new Error("broken")
      }),
    ).rejects.toThrow("broken")
    await queue.run("second", async () => "plain")

    expect(await queue.run("third", async () => "done")).toBe("done")
  })

  it("lets a server close once every command stopped, or the limit passed", async () => {
    vi.useFakeTimers()
    const notes: string[] = []
    const queue = callQueue({ settleMs: 1_000, note: (line) => notes.push(line) })
    void queue.run("sync", () => new Promise<void>(() => {}))
    let closed = false
    const drained = queue.drained().then(() => {
      closed = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await drained

    expect(notes).toEqual(["a command was still running as the server closed"])
  })
})
