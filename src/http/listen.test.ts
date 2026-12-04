import { request as httpRequest } from "node:http"
import { describe, expect, it } from "vitest"
import { listen } from "./listen.js"

describe("a listener", () => {
  it("aborts the call when the client hangs up before the answer", async () => {
    let entered: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let aborted = false
    let onAbort: () => void = () => {}
    const gone = new Promise<void>((resolve) => {
      onAbort = () => {
        aborted = true
        resolve()
      }
    })
    const listening = await listen(
      async (request) => {
        request.signal.addEventListener("abort", onAbort, { once: true })
        entered()
        // Never answers, as a command stuck on a dead connection does; the client gives up instead.
        return new Promise<Response>(() => {})
      },
      { host: "127.0.0.1", port: 0 },
    )
    const client = httpRequest({
      host: "127.0.0.1",
      port: Number(listening.url.port),
      path: "/",
      method: "GET",
    })
    client.on("error", () => undefined)
    client.end()
    await started
    client.destroy()

    await gone
    await listening.close()
    expect(aborted).toBe(true)
  })
})
