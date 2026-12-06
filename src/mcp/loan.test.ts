import { CliError } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import type { MessengerAdapter } from "../ports/messenger.js"
import { ConnectionLoan } from "./loan.js"
import type { MessengerSession } from "./session.js"

const adapter = { one: "connection" } as unknown as MessengerAdapter

/** A session that hands the connection over whenever the test says, as the real one does when it opens it. */
const sessionOf = (keep: (lend: (adapter: MessengerAdapter, release: () => Promise<void>) => void) => void) =>
  ({
    use: <T>(_name: string, body: (adapter: MessengerAdapter, release: () => Promise<void>) => Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        keep((one, release) => void body(one, release).then(resolve, reject))
      }),
  }) as Pick<MessengerSession, "use">

describe("a connection a call borrows", () => {
  it("lends it to the call, and gives it back when the call ends", async () => {
    const released: string[] = []
    const loan = new ConnectionLoan(
      sessionOf((lend) => lend(adapter, async () => void released.push("released"))),
      "mcp chats list",
    )
    let lent: MessengerAdapter | undefined
    loan.take(
      (one) => {
        lent = one
      },
      (error) => {
        throw error
      },
    )
    await loan.end(true)

    expect(lent).toBe(adapter)
    expect(released).toEqual(["released"])
  })

  it("refuses one that arrives after the call ended, and tells whoever still waits for it", async () => {
    let hand: ((adapter: MessengerAdapter, release: () => Promise<void>) => void) | undefined
    const loan = new ConnectionLoan(
      sessionOf((lend) => {
        hand = lend
      }),
      "mcp messages send",
    )
    let refusal: unknown
    let lent: unknown
    loan.take(
      (one) => {
        lent = one
      },
      (error) => {
        refusal = error
      },
    )
    const ending = loan.end(true)
    hand?.(adapter, async () => {})
    await ending

    expect(lent).toBeUndefined()
    expect(refusal).toBeInstanceOf(CliError)
    expect((refusal as CliError).code).toBe("cancelled")
  })

  it("gives a late one back unclosed, before the end settles", async () => {
    let hand: ((adapter: MessengerAdapter, release: () => Promise<void>) => void) | undefined
    const loan = new ConnectionLoan(
      sessionOf((lend) => {
        hand = lend
      }),
      "mcp messages send",
    )
    loan.take(
      () => {},
      () => {},
    )
    const released: string[] = []
    let settled = false
    const ending = loan.end(true).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    hand?.(adapter, async () => void released.push("released"))
    await ending

    expect(settled).toBe(true)
    expect(released).toEqual([])
  })

  it("keeps it when the answer is harmless, and swallows a close that fails", async () => {
    const released: string[] = []
    const kept = new ConnectionLoan(
      sessionOf((lend) => lend(adapter, async () => void released.push("released"))),
      "mcp chats list",
    )
    kept.take(
      () => {},
      () => {},
    )
    await kept.end(false)

    const failing = new ConnectionLoan(
      sessionOf((lend) =>
        lend(adapter, async () => {
          throw new Error("the connection would not close")
        }),
      ),
      "mcp chats list",
    )
    failing.take(
      () => {},
      () => {},
    )

    expect(released).toEqual([])
    await expect(failing.end(true)).resolves.toBeUndefined()
  })
})
