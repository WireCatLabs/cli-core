import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError, isCliError } from "@wirecat/cli-base"
import type { ContractCase } from "../meetings/index.js"
import { type SendEntry, SendJournal, sendsPathFor } from "../sends/journal.js"
import type { Level } from "../sends/permissions.js"

/** Counts the calls made after the service took the write, and fails the one it was told to. */
export interface AfterWriteProbe {
  /** The service's write side: the write is made once one of its methods answered. */
  writer<T extends object>(writer: T): T
  /** Anything a writer asks after the write: the store, the source. */
  asked<T extends object>(target: T): T
}

export interface AfterWriteFixture {
  act: () => Promise<unknown>
  journal: () => SendEntry[]
}

/** One profile that allows the keys given, over its own folder, with its journal. */
export const allowedProfile = (...keys: string[]) => {
  const home = mkdtempSync(join(tmpdir(), "after-write-"))
  const app = { command: "example", appName: "example-cli", envPrefix: "EXAMPLE", description: "x", version: "1.0.0" }
  const env = { HOME: home, XDG_DATA_HOME: home, EXAMPLE_STATE_DIR: home }
  const permissions: Record<string, Level> = Object.fromEntries(keys.map((key) => [key, "allow"]))
  const settings = () => ({ profile: "work", permissions, permissionSources: {}, sendsPerHour: 30 })
  return { home, app, env, settings, journal: () => new SendJournal(sendsPathFor(app, "work", env)).entries() }
}

const FAILURE = "a step after the write failed"

/** What a writer asks its service before the write. */
const BEFORE = new Set<PropertyKey>(["check", "prepare", "quickAdded"])

const wrapped = <T extends object>(target: T, call: (run: () => unknown, name: PropertyKey) => unknown): T =>
  new Proxy(target, {
    get: (held, name) => {
      const value = Reflect.get(held, name, held) as unknown
      if (typeof value === "function") return (...args: unknown[]) => call(() => value.apply(held, args), name)
      return typeof value === "object" && value !== null && !Array.isArray(value) ? wrapped(value, call) : value
    },
  })

const attempt = async (make: (probe: AfterWriteProbe) => Promise<AfterWriteFixture>, failAt: number) => {
  let writes = 0
  let steps = 0
  const probe: AfterWriteProbe = {
    writer: (writer) =>
      wrapped(writer, (run, name) =>
        BEFORE.has(name)
          ? run()
          : Promise.resolve(run()).then((done) => {
              writes += 1
              return done
            }),
      ),
    asked: (target) =>
      wrapped(target, (run) => {
        if (writes === 0) return run()
        steps += 1
        // What a dropped connection answers: the worst case, since it invites a repeat.
        const lost = () => new CliError("network_error", FAILURE, { retryable: true, sent: false })
        return steps === failAt ? Promise.reject(lost()) : run()
      }),
  }
  const { act, journal } = await make(probe)
  const outcome = await act().then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  )
  return { ...outcome, steps, journal: journal() }
}

/**
 * A write the service made is never answered as one to try again: each call the writer makes after it is failed in turn,
 * so a step added later is covered with no new case. `make` builds the same write afresh each time.
 */
export const afterWriteContract = (
  name: string,
  make: (probe: AfterWriteProbe) => Promise<AfterWriteFixture>,
): ContractCase => ({
  name: `${name}: every step after the write fails as a write that was made`,
  async run() {
    const whole = await attempt(make, 0)
    assert.equal(whole.error, undefined, `with nothing failing it succeeds, got ${String(whole.error)}`)
    assert.ok(whole.steps > 0, "something is asked after the write")
    for (let at = 1; at <= whole.steps; at += 1) {
      const { error, journal } = await attempt(make, at)
      const step = `step ${at} of ${whole.steps}`
      assert.ok(isCliError(error), `${step}: a CliError, got ${String(error)}`)
      const { sent, retryable, operation_id } = error.details
      assert.deepEqual({ sent, retryable }, { sent: true, retryable: false }, `${step}: ${error.message}`)
      assert.ok(error.message.includes(FAILURE), `${step}: the message says why, got ${error.message}`)
      const line = journal.find((one) => one.operationId === operation_id)
      assert.equal(line?.outcome, "sent", `${step}: journaled as sent under the id the error names`)
    }
  },
})
