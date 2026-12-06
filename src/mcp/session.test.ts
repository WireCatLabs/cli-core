import { CliError } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import type { MessengerAdapter } from "../ports/messenger.js"
import { MessengerSession, type Run } from "./session.js"

const run: Run = (_name, body) => body(() => {})

const later = () => {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

const turns = async (count = 20) => {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve))
}

/** A connection that records each request and fails if two overlap. */
const connection = (gates: Record<string, Promise<void>> = {}) => {
  const log: string[] = []
  let busy = false
  let opened = 0
  let closed = 0
  const request = async (name: string) => {
    if (busy) throw new Error("two requests at once on one connection")
    busy = true
    log.push(name)
    await gates[name]
    busy = false
    return name
  }
  const adapter = {
    self: () => "500",
    me: async () => ({ id: "500", name: "Owner", username: null }),
    chat: (reference: string) => request(reference),
  } as unknown as MessengerAdapter
  const session = (options: ConstructorParameters<typeof MessengerSession>[2] = {}) =>
    new MessengerSession(
      async () => {
        opened += 1
        return {
          adapter,
          close: async () => {
            if (busy) throw new Error("closed under a request")
            closed += 1
          },
        }
      },
      run,
      options,
    )
  return { session, log, opened: () => opened, closed: () => closed }
}

describe("a session's connection", () => {
  it("**lets a read through between two requests of a long call**, never beside one", async () => {
    const page = later()
    const { session: open, log } = connection({ "sync page 1": page.opened })
    const session = open()
    const between = later()
    const sync = session.use("sync", async (adapter) => {
      await adapter.chat("sync page 1")
      await between.opened
      await adapter.chat("sync page 2")
    })
    await turns()
    const read = session.use("read", (adapter) => adapter.chat("read"))
    await turns()
    expect(log).toEqual(["sync page 1"])

    page.open()
    expect(await read).toBe("read")
    expect(log).toEqual(["sync page 1", "read"])
    between.open()
    await sync
    expect(log).toEqual(["sync page 1", "read", "sync page 2"])
    await session.close()
  })

  it("opens one connection for calls that start together, and keeps it while one still uses it", async () => {
    const between = later()
    const opened = connection()
    const session = opened.session({ maxAgeMs: 0 })
    const sync = session.use("sync", async (adapter) => {
      await adapter.chat("sync page 1")
      await between.opened
      await adapter.chat("sync page 2")
    })
    const read = session.use("read", (adapter) => adapter.chat("read"))
    expect(await read).toBe("read")
    // Past its age, but the sync still reads on it.
    expect(await session.use("again", (adapter) => adapter.chat("again"))).toBe("again")
    const broken = session.use("broken", async () => {
      throw new CliError("network_error", "the socket dropped")
    })
    await expect(broken).rejects.toThrow("the socket dropped")
    expect(opened.opened()).toBe(1)
    expect(opened.closed()).toBe(0)

    between.open()
    await sync
    expect(opened.closed()).toBe(1)
    await session.close()
  })

  it("never starts a request of a call that ended, and stops waiting for one it left going after a while", async () => {
    const stuck = later()
    const opened = connection({ stuck: stuck.opened })
    const session = opened.session({ settleMs: 30 })
    let kept: MessengerAdapter | undefined
    let left: Promise<unknown> = Promise.resolve()
    await session.use("cut", async (adapter) => {
      kept = adapter
      left = adapter.chat("stuck").catch(() => undefined)
      await turns()
    })
    await expect((kept as MessengerAdapter).chat("send")).rejects.toMatchObject({
      code: "cancelled",
      details: { sent: false },
    })
    // Another call's request waits for the turn the stuck one holds until the limit passes, then goes beside it.
    const fresh = session.use("fresh", (adapter) => adapter.chat("fresh").catch((error: Error) => error.message))
    expect(await fresh).toBe("two requests at once on one connection")
    expect(opened.log).toEqual(["stuck"])
    stuck.open()
    await left
    await session.close()
  })

  it("closes only once the request a cut call left going has ended", async () => {
    const page = later()
    const opened = connection({ cut: page.opened })
    const session = opened.session()
    let left: Promise<unknown> = Promise.resolve()
    await session.use("cut", async (adapter, release) => {
      left = adapter.chat("cut")
      await turns()
      await release()
    })
    const closing = session.close()
    await turns()
    expect(opened.closed()).toBe(0)
    page.open()
    await left
    await closing
    expect(opened.closed()).toBe(1)
  })
})
