import { CliError, type Streams } from "@wirecat/cli-base"
import { stopWrites, type WriteInFlight, withWriteScope } from "../sends/guarded.js"
import type { Closeable } from "./deadline.js"
import { fieldsOf, projectFields } from "./result-fields.js"

export const DEFAULT_COMMAND_MS = 30_000
/** A `cooperative` command stops on its own before its deadline and keeps its work, so it may run longer. */
export const DEFAULT_COOPERATIVE_MS = 5 * 60_000
/**
 * A cooperative command that also declares `partial` is a resumable sync: it spends a request budget, answers
 * `partial` with `next`, and loses nothing when it stops, so a terminal lets it run longer than other cooperative work.
 */
export const DEFAULT_SYNC_MS = 15 * 60_000
/**
 * A short budget a caller may impose on a run: about how long an MCP client waits before it stops a call (the
 * TypeScript SDK's `DEFAULT_REQUEST_TIMEOUT_MSEC` is 60000). No run gets it unasked; the documents source contract
 * runs a sync inside one to prove its paging survives a budget that small.
 */
export const DEFAULT_AGENT_COOPERATIVE_MS = 45_000
export const DEFAULT_OUTPUT_BYTES = 4 * 1024 * 1024

/**
 * An interactive command run without a terminal — an agent's `session start qr` — waits on a person scanning a
 * code somewhere else, which 30 s does not cover.
 */
export const HEADLESS_INTERACTIVE_MS = 5 * 60_000

/** What a command is, for the deadline it gets: WC-LIFE-5's table, as inputs. */
export interface DeadlineInput {
  /** The bound its caller asked for, already parsed, or `undefined`. */
  asked: number | undefined
  /** Interactive, with a person at the terminal. */
  interactiveLogin: boolean
  /** A background fetch that outlives the shell. */
  job: boolean
  /** `persistent`: runs until stopped. `interactive`: waits on a person. */
  lifetime: "persistent" | "interactive" | undefined
  /** Stops at its own pace and keeps its work (WC-LIFE-10). */
  cooperative: boolean
  /** Cooperative and resumable: it answers `partial` with `next`. */
  partial: boolean
  /** A run for an MCP client, which stops the call itself when it gives up. */
  agent: boolean
}

/**
 * The deadline a run gets, and the one its steps after a phase get (WC-LIFE-5). A caller's own bound beats every
 * default; a command that runs until stopped has none; and a run for an MCP client has none unless its caller asked,
 * because that client stops the call itself rather than waiting for a number the server guessed at start-up.
 */
export const deadlinesFor = (given: DeadlineInput): { run: number | undefined; afterPhase: number | undefined } => {
  if (given.lifetime === "persistent") return { run: undefined, afterPhase: undefined }
  const run = runDeadlineOf(given)
  const afterPhase =
    given.asked !== undefined ||
    given.job ||
    given.interactiveLogin ||
    // A wait on a person is not work: the steps after it keep a terminal's answer.
    (given.agent && given.lifetime !== "interactive")
      ? run
      : DEFAULT_COMMAND_MS
  return { run, afterPhase }
}

const runDeadlineOf = ({ asked, interactiveLogin, job, lifetime, agent, cooperative, partial }: DeadlineInput) => {
  if (asked !== undefined) return asked
  if (interactiveLogin || job) return undefined
  if (lifetime === "interactive") return HEADLESS_INTERACTIVE_MS
  if (agent) return undefined
  if (!cooperative) return DEFAULT_COMMAND_MS
  return partial ? DEFAULT_SYNC_MS : DEFAULT_COOPERATIVE_MS
}

export const byteCount = (value: string, option: string, zero = false): number => {
  const result = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result < (zero ? 0 : 1))
    throw new CliError("validation_error", `${option} takes a ${zero ? "non-negative" : "positive"} whole byte count`)
  return result
}

export interface Execution {
  signal: AbortSignal
  streams: Streams
  trackCloseable: (closeable: Closeable) => void
  configure: (options: { fields?: string; maxOutputBytes: number }) => void
  start: (timeoutMs?: number) => void
  race: <T>(body: () => Promise<T>) => Promise<T>
  abort: (error: unknown) => void
  failure: () => unknown
  finish: () => Promise<void>
}

export const execution = (
  streams: Streams,
  {
    timeoutMs,
    fields,
    maxOutputBytes = DEFAULT_OUTPUT_BYTES,
  }: {
    timeoutMs?: number
    fields?: string
    maxOutputBytes?: number
  },
): Execution => {
  const stop = new AbortController()
  const writes = new Set<WriteInFlight>()
  const closeables = new Set<Closeable>()
  const closing = new WeakMap<Closeable, Promise<void>>()
  const originals = new Map<Closeable, Closeable["close"]>()
  let paths = fields === undefined ? undefined : fieldsOf(fields)
  let active = true
  let bytes = 0
  let timer: NodeJS.Timeout | undefined
  let interrupted: unknown
  let reject: (error: unknown) => void = () => {}
  const interruption = new Promise<never>((_, fail) => {
    reject = fail
  })
  void interruption.catch(() => {})
  const abort = (error: unknown) => {
    if (stop.signal.aborted) return
    const pending = [...writes]
    const cut = pending.filter((write) => !write.preparing)
    interrupted = cut.length
      ? new CliError("outcome_unknown", "the command ended with a write in flight — check before repeating it", {
          operation_ids: cut.map((write) => write.operationId),
          retryable: false,
        })
      : error
    stopWrites(writes, interrupted)
    reject(interrupted)
    stop.abort(interrupted)
    for (const closeable of closeables) void closeable.close().catch(() => {})
  }
  const start = (timeoutMs?: number) => {
    if (timer) clearTimeout(timer)
    // A command may keep its environment past the run, and a deadline started then would outlive it.
    if (!active || timeoutMs === undefined) return
    timer = setTimeout(
      () =>
        abort(
          new CliError("timeout", `the command did not finish within ${timeoutMs}ms`, {
            retryable: false,
            reason: "command.timed-out",
          }),
        ),
      timeoutMs,
    )
  }
  start(timeoutMs)
  return {
    configure: (options) => {
      paths = options.fields === undefined ? undefined : fieldsOf(options.fields)
      maxOutputBytes = options.maxOutputBytes
    },
    start,
    signal: stop.signal,
    trackCloseable: (closeable: Closeable) => {
      if (closeables.has(closeable)) return
      originals.set(closeable, closeable.close)
      const close = closeable.close.bind(closeable)
      closeable.close = () => {
        let pending = closing.get(closeable)
        if (!pending) {
          pending = Promise.resolve().then(close)
          closing.set(closeable, pending)
        }
        return pending
      }
      closeables.add(closeable)
    },
    streams: {
      ...streams,
      data: (text: string) => {
        if (stop.signal.aborted) throw stop.signal.reason
        if (!active) return
        let result = text
        if (paths) {
          try {
            result = JSON.stringify(projectFields(JSON.parse(text), paths))
          } catch (error) {
            if (error instanceof CliError) throw error
            throw new CliError(
              "invalid_response",
              "this output is not a JSON result — --json=<fields> cannot pick from it",
              {
                retryable: false,
                reason: "output.fields-unavailable",
              },
            )
          }
        }
        const size = Buffer.byteLength(result) + 1
        if (maxOutputBytes !== 0 && bytes + size > maxOutputBytes)
          throw new CliError(
            "invalid_response",
            `machine output exceeds ${maxOutputBytes} bytes — reduce --limit, pick fields with --json=a,b or raise --max-output-bytes`,
            {
              retryable: false,
              reason: "output.too-large",
              max_bytes: maxOutputBytes,
              emitted_bytes: bytes,
              needed_bytes: bytes + size,
              partial_output: bytes > 0,
            },
          )
        bytes += size
        streams.data(result)
      },
      diagnostic: (text: string) => {
        if (active) streams.diagnostic(text)
      },
    },
    race: async <T>(body: () => Promise<T>): Promise<T> => {
      const running = withWriteScope(writes, body)
      try {
        return await Promise.race([running, interruption])
      } catch (error) {
        let settled: unknown
        if (stop.signal.aborted) {
          let grace: NodeJS.Timeout | undefined
          await Promise.race([
            running.catch((own: unknown) => {
              settled = own
            }),
            new Promise<void>((resolve) => {
              grace = setTimeout(resolve, 100)
            }),
          ])
          if (grace) clearTimeout(grace)
        }
        // A command that knows its own write went out unanswered says so more precisely than a timeout.
        if (settled instanceof CliError && settled.code === "outcome_unknown") {
          interrupted = settled
          throw settled
        }
        throw interrupted ?? error
      }
    },
    abort,
    failure: () => interrupted,
    finish: async () => {
      active = false
      if (timer) clearTimeout(timer)
      {
        let grace: NodeJS.Timeout | undefined
        await Promise.race([
          Promise.allSettled([...closeables].map((one) => one.close())),
          new Promise<void>((resolve) => {
            grace = setTimeout(resolve, 1000)
          }),
        ])
        if (grace) clearTimeout(grace)
      }
      for (const [closeable, close] of originals) closeable.close = close
    },
  }
}

/** @experimental */
export const withAbort = async <T>(signal: AbortSignal | undefined, body: () => Promise<T>): Promise<T> => {
  if (!signal) return body()
  if (signal.aborted) throw signal.reason
  let abort: () => void = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  })
  try {
    return await Promise.race([body(), interrupted])
  } finally {
    signal.removeEventListener("abort", abort)
  }
}
