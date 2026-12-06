import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  FETCH,
  LOCAL_READ,
  LOCAL_WRITE,
  laneAt,
  REMOTE_READ,
  REMOTE_WRITE,
  reachesOtherService,
} from "../cli/effects.js"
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

  it("**refuses the calls of its lane as busy while a command holds it in the background**, then queues again", async () => {
    const queue = callQueue()
    let end: () => void = () => {}
    let held: (following: { task?: string; run?: string }) => void = () => {}
    const long = queue.run(
      "sync",
      (_settled, holds) =>
        new Promise<string>((resolve) => {
          held = holds
          end = () => resolve("synced")
        }),
    )
    // Waits as usual until the command says nobody waits on it any more.
    const waiting = queue.run("chats list", async () => "listed")
    await turns()

    held({ task: "t-1" })
    await expect(waiting).rejects.toMatchObject({
      code: "rate_limited",
      details: { reason: "mcp.busy", task_id: "t-1" },
    })
    await expect(queue.run("messages list", async () => "read")).rejects.toThrow("tasks/get with taskId t-1")
    expect(() => queue.refuse("messages send")).toThrow("sync is running in the background")
    expect(await queue.run("messages search", async () => "found", "free")).toBe("found")

    end()
    expect(await long).toBe("synced")
    await turns(10)
    expect(() => queue.refuse("messages send")).not.toThrow()
    expect(await queue.run("chats list", async () => "listed")).toBe("listed")
  })

  it("**runs a read at once beside a fetch in the background**, and refuses only another fetch", async () => {
    const queue = callQueue()
    let end: () => void = () => {}
    let told: string | undefined
    const sync = queue.run(
      "messages sync",
      (_settled, holds) =>
        new Promise<string>((resolve) => {
          told = holds({ run: "r-1" })
          end = () => resolve("synced")
        }),
      "fetch",
    )
    await turns()

    expect(told).toBe(
      "Until it ends, a command that fetches from the service is refused as busy; other commands run as usual",
    )
    expect(await queue.run("messages search", async () => "found", "free")).toBe("found")
    expect(await queue.run("messages send", async () => "sent", "writes")).toBe("sent")
    await expect(queue.run("contacts sync", async () => "synced", "fetch")).rejects.toMatchObject({
      code: "rate_limited",
      details: { reason: "mcp.busy", run_id: "r-1" },
    })
    end()
    expect(await sync).toBe("synced")
  })

  it("refuses a second run of a read command that holds nothing else in the background", async () => {
    const queue = callQueue()
    let end: () => void = () => {}
    const hear = queue.run(
      "messages hear",
      (_settled, holds) =>
        new Promise<string>((resolve) => {
          holds({ task: "t-2" })
          end = () => resolve("heard")
        }),
      "free",
    )
    await turns()

    await expect(queue.run("messages hear", async () => "again", "free")).rejects.toThrow("another messages hear")
    expect(await queue.run("messages search", async () => "found", "free")).toBe("found")
    end()
    expect(await hear).toBe("heard")
  })

  it("keeps the calls of one lane in order while a read runs beside them", async () => {
    const queue = callQueue()
    const order: string[] = []
    let open: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = queue.run(
      "send first",
      async () => {
        await gate
        order.push("first")
      },
      "writes",
    )
    const read = queue.run("search", async () => order.push("read"), "free")
    const second = queue.run("send second", async () => order.push("second"), "writes")
    await read
    expect(order).toEqual(["read"])
    open()
    await Promise.all([first, second])

    expect(order).toEqual(["read", "first", "second"])
  })

  it("lets the calls after one refused while it waited run, rather than wait for the command that refused it", async () => {
    const queue = callQueue()
    let end: () => void = () => {}
    let held: (following: { run?: string }) => unknown = () => undefined
    const sync = queue.run(
      "messages sync",
      (_settled, holds) =>
        new Promise<string>((resolve) => {
          held = holds
          end = () => resolve("synced")
        }),
      "fetch",
    )
    await turns()
    // Waits for the sync, which has not yet gone on without its client.
    const restore = queue.run("store restore", async () => "restored", "alone")
    held({ run: "r-1" })
    await expect(restore).rejects.toThrow(
      "messages sync is running in the background, and a command that runs alone (a store change, a dry run) cannot",
    )

    expect(await queue.run("runs show", async () => "shown", "free")).toBe("shown")
    expect(await queue.run("messages send", async () => "sent", "writes")).toBe("sent")
    end()
    expect(await sync).toBe("synced")
  })

  it("runs a call `alone` once the calls before it have settled, and holds the later ones until it ends", async () => {
    const queue = callQueue()
    const order: string[] = []
    let open: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const read = queue.run(
      "search",
      async () => {
        await gate
        order.push("read")
      },
      "free",
    )
    const restore = queue.run("store restore", async () => order.push("restore"), "alone")
    const later = queue.run("search", async () => order.push("later"), "free")
    await turns(10)
    expect(order).toEqual([])
    open()
    await Promise.all([read, restore, later])

    expect(order).toEqual(["read", "restore", "later"])
  })
})

describe("laneAt", () => {
  const root = new Command("cal")
  root.addCommand(annotate(new Command("search"), { effects: LOCAL_READ }))
  root.addCommand(annotate(new Command("chats"), { effects: REMOTE_READ }))
  root.addCommand(annotate(new Command("sync"), { effects: FETCH }))
  root.addCommand(annotate(new Command("send"), { effects: REMOTE_WRITE }))
  root.addCommand(annotate(new Command("import"), { effects: LOCAL_WRITE }))
  root.addCommand(reachesOtherService(annotate(new Command("rebuild"), { effects: REMOTE_WRITE })))
  const store = new Command("store")
  store.addCommand(annotate(new Command("restore"), { effects: LOCAL_WRITE }))
  store.addCommand(annotate(new Command("status"), { effects: LOCAL_READ }))
  root.addCommand(store)
  const laneOf = laneAt(root)

  it("lets reads run free, and puts writes, fetches and store swaps in their lanes", () => {
    expect(laneOf(["search"], {}, false)).toBe("free")
    expect(laneOf(["chats"], {}, false)).toBe("free")
    expect(laneOf(["search"], { sync_first: true }, false)).toBe("fetch")
    expect(laneOf(["sync"], {}, false)).toBe("fetch")
    expect(laneOf(["send"], {}, true)).toBe("writes")
    expect(laneOf(["import"], {}, true)).toBe("writes")
    expect(laneOf(["rebuild"], {}, true)).toBe("service")
    expect(laneOf(["import"], { dry_run: true }, true)).toBe("alone")
    expect(laneOf(["store", "restore"], {}, true)).toBe("alone")
    expect(laneOf(["store", "status"], {}, false)).toBe("free")
    expect(laneOf(["gone"], {}, false)).toBe("writes")
  })
})
