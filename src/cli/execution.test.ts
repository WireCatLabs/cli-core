import { CliError, captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { guardedWrite, writesInFlight } from "../sends/guarded.js"
import { withDeadline } from "./deadline.js"
import { byteCount, type DeadlineInput, deadlinesFor, execution } from "./execution.js"

describe("bounded command execution", () => {
  it("counts UTF-8 bytes and keeps an oversized JSON document off stdout", async () => {
    const streams = captureStreams()
    const control = execution(streams, { maxOutputBytes: 6 })
    expect(() => control.streams.data('"ééé"')).toThrow("output exceeds")
    expect(streams.stdout).toEqual([])
    control.configure({ maxOutputBytes: 0, fields: "id" })
    control.streams.data('{"id":"1","text":"private","operation_id":"op-1"}')
    expect(JSON.parse(streams.stdout[0] ?? "")).toEqual({ id: "1", operation_id: "op-1" })
    await control.finish()
    control.streams.data("late")
    control.streams.diagnostic("late")
    expect(streams.stdout).toHaveLength(1)
    expect(streams.stderr).toEqual([])
  })

  it("marks complete earlier JSONL rows as partial when the next row exceeds the budget", async () => {
    const streams = captureStreams()
    const control = execution(streams, { maxOutputBytes: 5 })
    control.streams.data("{}")
    try {
      control.streams.data("{}")
    } catch (error) {
      expect((error as CliError).details).toMatchObject({ partial_output: true, emitted_bytes: 3, retryable: false })
    }
    expect(streams.stdout).toEqual(["{}"])
    await control.finish()
  })

  it("ends hung work and closes its resources even when close rejects", async () => {
    let closed = 0
    const control = execution(captureStreams(), { timeoutMs: 5 })
    control.trackCloseable({
      close: async () => {
        closed++
        throw new Error("synthetic close failure")
      },
    })
    await expect(control.race(() => new Promise(() => {}))).rejects.toMatchObject({ code: "timeout" })
    expect(control.signal.aborted).toBe(true)
    await control.finish()
    expect(closed).toBeGreaterThan(0)
  })

  it("cuts an outstanding write as outcome unknown and never offers replay", async () => {
    let cuts = 0
    const control = execution(captureStreams(), { timeoutMs: 5 })
    await expect(
      control.race(async () => {
        writesInFlight.getStore()?.add({
          operationId: "op-synthetic",
          cut: () => {
            cuts++
          },
        })
        return new Promise(() => {})
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown", details: { retryable: false, operation_ids: ["op-synthetic"] } })
    expect(cuts).toBe(1)
    await control.finish()
  })

  it("keeps a command's own unknown outcome when the deadline stops it", async () => {
    const control = execution(captureStreams(), { timeoutMs: 5 })
    const own = new CliError("outcome_unknown", "synthetic write got no answer")
    await expect(
      control.race(
        () =>
          new Promise((_, reject) => {
            control.signal.addEventListener("abort", () => reject(own), { once: true })
          }),
      ),
    ).rejects.toBe(own)
    expect(control.failure()).toBe(own)
  })

  it("keeps a write that was still preparing as a definite timeout", async () => {
    const control = execution(captureStreams(), { timeoutMs: 5 })
    await expect(
      control.race(async () => {
        writesInFlight.getStore()?.add({ operationId: "op-preparing", preparing: true, cut: () => {} })
        return new Promise(() => {})
      }),
    ).rejects.toMatchObject({ code: "timeout" })
    await control.finish()
  })

  it("rejects projection of non-JSON and validates byte counts", async () => {
    const control = execution(captureStreams(), { fields: "id" })
    expect(() => control.streams.data("plain text")).toThrow("not a JSON result")
    for (const value of ["-1", "0", "12x", "9007199254740993"]) expect(() => byteCount(value, "--bytes")).toThrow()
    expect(byteCount("0", "--bytes", true)).toBe(0)
    expect(byteCount("42", "--bytes")).toBe(42)
    await control.finish()
  })
})

it("sees writes inside an inner deadline and stops later writes across the whole command", async () => {
  const control = execution(captureStreams(), { timeoutMs: 5 })
  const guard = { check: () => {}, record: () => {} }
  await expect(
    control.race(() =>
      withDeadline(1000, [], () =>
        guardedWrite(
          guard,
          { operationId: "op-nested", chatId: "synthetic", kind: "message" },
          () => new Promise(() => {}),
        ),
      ),
    ),
  ).rejects.toMatchObject({ code: "outcome_unknown", details: { operation_ids: ["op-nested"] } })
  await control.finish()
})

describe("the deadline WC-LIFE-5 gives a run", () => {
  const base: DeadlineInput = {
    asked: undefined,
    interactiveLogin: false,
    job: false,
    lifetime: undefined,
    cooperative: false,
    partial: false,
    agent: false,
  }
  const runOf = (given: Partial<DeadlineInput>) => deadlinesFor({ ...base, ...given })

  it("gives a one-shot command 30 s, a cooperative one 5 minutes and a resumable sync 15", () => {
    expect(runOf({}).run).toBe(30_000)
    expect(runOf({ cooperative: true }).run).toBe(300_000)
    expect(runOf({ cooperative: true, partial: true }).run).toBe(900_000)
  })

  it("gives a run for an MCP client none, unless that caller asked for one", () => {
    expect(runOf({ agent: true }).run).toBeUndefined()
    expect(runOf({ agent: true, cooperative: true }).run).toBeUndefined()
    expect(runOf({ agent: true, cooperative: true, partial: true }).run).toBeUndefined()
    expect(runOf({ agent: true, asked: 20_000 }).run).toBe(20_000)
  })

  it("gives a caller's own bound to every kind of run, and none to one that runs until stopped", () => {
    expect(runOf({ asked: 5_000 }).run).toBe(5_000)
    expect(runOf({ asked: 5_000, cooperative: true }).run).toBe(5_000)
    expect(runOf({ asked: 5_000, lifetime: "persistent" }).run).toBeUndefined()
  })

  it("has no deadline for a persistent command, a background job, or a person at the terminal", () => {
    expect(runOf({ lifetime: "persistent" }).run).toBeUndefined()
    expect(runOf({ job: true }).run).toBeUndefined()
    expect(runOf({ interactiveLogin: true }).run).toBeUndefined()
  })

  it("keeps 5 minutes for an interactive run nobody is sitting at, as an agent's login is", () => {
    expect(runOf({ lifetime: "interactive" }).run).toBe(300_000)
    expect(runOf({ lifetime: "interactive", agent: true }).run).toBe(300_000)
  })

  it("re-arms the run's own deadline for the steps after a phase, but a headless interactive run keeps 30 s", () => {
    expect(runOf({ agent: true }).afterPhase).toBeUndefined()
    expect(runOf({ agent: true, asked: 20_000 }).afterPhase).toBe(20_000)
    expect(runOf({ agent: true, lifetime: "interactive" }).afterPhase).toBe(30_000)
    expect(runOf({ lifetime: "interactive" }).afterPhase).toBe(30_000)
    expect(runOf({}).afterPhase).toBe(30_000)
  })
})
