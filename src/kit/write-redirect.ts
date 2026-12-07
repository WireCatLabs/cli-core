import assert from "node:assert/strict"
import { isCliError } from "@wirecat/cli-base"
import type { FetchLike } from "@wirecat/cli-base/http"

export interface WriteRedirectCase {
  name: string
  run(): Promise<void>
}

export interface WriteRedirectOptions {
  /**
   * Makes one of the CLI's writes through its own write path (the `api` group, `serviceApiWriter` or a domain writer),
   * every guard allowing it, over `fetch` in place of the network.
   */
  write: (fetch: FetchLike) => Promise<unknown>
  /** An address on the service's own host that the redirect points to, such as a transferred issue's. */
  movedTo: string
}

const REDIRECTS = [301, 302, 307, 308]

/**
 * A write never follows a redirect (cli-core#3798): the service answers 3xx, and the CLI sends nothing more and says
 * where it moved, with `sent: false`. The fake follows a redirect as a real fetch does unless told `manual`, so a CLI
 * whose fetch follows fails here with a second request. Run it as `for (const { name, run } of writeRedirectCases(…))`.
 */
export const writeRedirectCases = (options: WriteRedirectOptions): WriteRedirectCase[] =>
  REDIRECTS.map((status) => ({
    name: `a write answered ${status} is sent once, never to where it points, and names that address`,
    run: async () => {
      const sent: { url: string; method: string }[] = []
      const fake: FetchLike = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        sent.push({ url, method: init?.method ?? (input instanceof Request ? input.method : "GET") })
        if (sent.length > 1) return Response.json({ id: 1 })
        const moved = new Response(JSON.stringify({ message: "Moved Permanently" }), {
          status,
          headers: { location: options.movedTo, "content-type": "application/json" },
        })
        if (init?.redirect === "manual") return moved
        // As fetch does: the write then looks lost in flight, though the service did nothing.
        if (init?.redirect === "error") throw new TypeError("fetch failed: unexpected redirect")
        return fake(options.movedTo, init)
      }
      const outcome = await options.write(fake).then(
        () => undefined,
        (error: unknown) => error,
      )
      assert.equal(sent.length, 1, `the write reached ${sent.map((one) => `${one.method} ${one.url}`).join(", ")}`)
      assert.ok(isCliError(outcome), `a ${status} must fail the write, not answer it`)
      assert.equal(outcome.details.sent, false, "a redirected write changed nothing: sent is false")
      const to = new URL(options.movedTo)
      assert.ok(
        outcome.message.includes(`${to.origin}${to.pathname}`),
        `the error names where it moved: ${outcome.message}`,
      )
    },
  }))
