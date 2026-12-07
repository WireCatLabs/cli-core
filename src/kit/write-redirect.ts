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
  /**
   * An address on the service's own host that the redirect points to, such as a transferred issue's. A query on it
   * must stay out of the error.
   */
  movedTo: string
}

/** Moved: the service did nothing. 302 and 303 may point at what a write made. */
const MOVED = [301, 307, 308]
const IN_DOUBT = [302, 303]

/**
 * A write never follows a redirect (cli-core#3798): it is sent once, and nothing goes where the 3xx points. A 301, 307
 * or 308 changed nothing (`sent: false`) and the error names the new address without its query; a 302 or 303 may
 * answer a write the service made, so it is `outcome_unknown`. The fake follows a redirect as fetch does unless told
 * `manual`, and throws on `error` as fetch does, so a CLI whose fetch follows fails with a second request. Run it as
 * `for (const { name, run } of writeRedirectCases(…)) it(name, run)`.
 */
export const writeRedirectCases = (options: WriteRedirectOptions): WriteRedirectCase[] =>
  [...MOVED, ...IN_DOUBT, 0].map((status) => ({
    name:
      status === 0
        ? "a write answered 308 with no Location is sent once and changed nothing"
        : `a write answered ${status} is sent once, never to where it points, and says so`,
    run: async () => {
      const sent: { url: string; method: string }[] = []
      const fake: FetchLike = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        sent.push({ url, method: init?.method ?? (input instanceof Request ? input.method : "GET") })
        if (sent.length > 1) return Response.json({ id: 1 })
        const moved = new Response(JSON.stringify({ message: "Moved" }), {
          status: status || 308,
          headers: { "content-type": "application/json", ...(status ? { location: options.movedTo } : {}) },
        })
        if (init?.redirect === "manual" || !status) return moved
        // As fetch does: the write then looks lost in flight, though the service did nothing.
        if (init?.redirect === "error") throw new TypeError("fetch failed: unexpected redirect")
        return fake(options.movedTo, init)
      }
      const outcome = await options.write(fake).then(
        () => undefined,
        (error: unknown) => error,
      )
      assert.equal(sent.length, 1, `the write reached ${sent.map((one) => `${one.method} ${one.url}`).join(", ")}`)
      assert.ok(isCliError(outcome), `a ${status || 308} must fail the write, not answer it`)
      const to = new URL(options.movedTo)
      if (to.search) assert.ok(!outcome.message.includes(to.search), "the moved address's query stays out")
      if (IN_DOUBT.includes(status)) {
        assert.equal(outcome.code, "outcome_unknown", `a ${status} may point at what the write made`)
        return
      }
      assert.equal(outcome.details.sent, false, "a moved write changed nothing: sent is false")
      if (status)
        assert.ok(
          outcome.message.includes(`${to.origin}${to.pathname}`),
          `the error names where it moved: ${outcome.message}`,
        )
    },
  }))
