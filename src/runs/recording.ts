import { processStreams, type RenderFormat, type Streams } from "@wirecat/cli-base"
import { isCliFailure, storeBusy, storeDamaged } from "../errors/failures.js"
import type { AppIdentity } from "../ports/app.js"
import { markStoreDamaged } from "../store/marks.js"
import { storePath } from "../store/path.js"
import { endpointTemplate, errorDetailOf, framesOf } from "./error-detail.js"
import {
  type DiagnosticEvent,
  type EventSink,
  providerErrorKey,
  type RequestEvent,
  renderEvent,
  type StoreEvent,
} from "./events.js"
import { DIAGNOSTIC_LOG_EVENTS } from "./log-events.js"
import { logAttributes } from "./log-keys.js"
import { newRunId, type Run, type RunContext, refuseRealStateInTests, runsDirFor, startRun } from "./run.js"
import { enclosingTraceId, inRun, type RunScope, traceOf, useAsProcessRun } from "./scope.js"

/** @experimental */
export interface RecordingOptions {
  app: AppIdentity
  /** As typed, without the arguments: `chats list`. It names the run directory. */
  command: string
  /** Unset when nothing named one: a run is never put down to a profile the owner did not choose. */
  profile?: string
  record: boolean
  /** Keep the run if it fails, even though `record` is off. */
  keepFailed: boolean
  /** Asked at the failure, when `keepFailed` would keep it: false leaves it unkept, as a retry already recorded once. */
  keepsFailure?: (error: unknown) => boolean
  trace: boolean
  /** Diagnostics follow the data stream: text for a person, one JSON object per line otherwise. */
  format: RenderFormat
  streams?: Streams
  env?: NodeJS.ProcessEnv
  runsDir?: string
  keepDays?: number
  keepSuccessDays?: number
  keepStoreDays?: number
  maxBytes?: number
  now?: () => Date
  /** When the command began, for a failure recorded only after it ended; now if not given. */
  startedAt?: Date
  /** The caller's trace; otherwise the enclosing run's, otherwise `TRACEPARENT` from `env`. */
  traceId?: string
  /**
   * A one-shot command prints its answer after the run ends, outside `inRun`: naming the run as the process's lets
   * that answer's `meta.run_id` name the run `runs show` finds. Never in a server, where runs overlap.
   */
  processRun?: boolean
  /**
   * Called as the run starts. A kept run (`record`) is written at once and its id handed over, so an agent told that a
   * long run started reads it with `runs show` while it goes on; an unkept one hands over nothing, since the owner
   * turned recording off.
   */
  opened?: (runId: string | undefined) => void
  /** The whole command, its masked arguments and the agent that started it. */
  context?: RunContext & { argvIfFailed?: string[] }
}

/**
 * Runs one command with the diagnostics turned on, and **finalizes on every path**.
 *
 * `--trace` shows each event as it happens; the run is kept as the config says — every run unless
 * `record: false`, which keeps failures only. It is a wrapper rather than three lines in each command because the failure it prevents
 * is the quiet one: a run directory left saying `running` because the command threw on the way out.
 * @experimental
 */
export const recorded = async <T>(options: RecordingOptions, body: (events: EventSink) => Promise<T>): Promise<T> => {
  const recording = startRecording(options)
  try {
    const scope: RunScope = {
      runId: recording.runId,
      command: options.command,
      startedAt: Date.now(),
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      ...(recording.traceId ? { traceId: recording.traceId } : {}),
      events: recording.events,
    }
    if (options.processRun) useAsProcessRun(scope)
    const answer = await inRun(scope, () => body(recording.events))
    await recording.succeed(answer)
    return answer
  } catch (error) {
    await recording.fail(error)
    throw error
  }
}

/** @experimental */
export interface Recording {
  /** Given now, before the run is kept or not, so whatever the command writes can name it. */
  runId: string
  traceId?: string
  events: EventSink
  succeed: (answer?: unknown) => Promise<void>
  /** Marks the error as dealt with, so the program's last catch does not keep it a second time. */
  fail: (error: unknown) => Promise<void>
}

/**
 * `recorded` in two halves, for a caller that starts a run before its command and ends it after (max-cli's `max bot`).
 * @experimental
 */
export const startRecording = (options: RecordingOptions): Recording => {
  const streams = options.streams ?? processStreams
  const now = options.now ?? (() => new Date())
  const startedAt = options.startedAt ?? now()
  const runId = newRunId(startedAt, options.command)
  const traceId = options.traceId ?? enclosingTraceId() ?? traceOf(options.env ?? process.env).traceId

  const runsDir = options.runsDir ?? runsDirFor(options.app, options.env)
  // What the run did stands whether or not it could be written down: a full disk fails no finished work, and does not
  // take the place of the error the command failed with.
  let unwritten = false
  const warn = (error: unknown) => {
    if (unwritten) return
    unwritten = true
    const warning = `this run is not recorded past this point: ${error instanceof Error ? error.message : String(error)}`
    streams.diagnostic(options.format === "pretty" ? warning : JSON.stringify({ warning }))
  }

  const { argvIfFailed, ...context } = options.context ?? {}
  const open = (extra: { startedAt?: Date; lazy?: boolean } = {}): Run =>
    startRun({
      runsDir,
      runId,
      command: options.command,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      service: options.app.command,
      cliVersion: options.app.version,
      ...(traceId === undefined ? {} : { traceId }),
      ...(options.context ? { context } : {}),
      // The operation has happened or is under way, and failing the command now invites a retry
      // that sends twice.
      onError: warn,
      ...(options.keepDays === undefined ? {} : { keepDays: options.keepDays }),
      ...(options.keepSuccessDays === undefined ? {} : { keepSuccessDays: options.keepSuccessDays }),
      ...(options.keepStoreDays === undefined ? {} : { keepStoreDays: options.keepStoreDays }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      now,
      ...extra,
    })

  const begin = (): Run | undefined => {
    refuseRealStateInTests(runsDir)
    try {
      return open({ startedAt, lazy: !options.opened })
    } catch (error) {
      warn(error)
      return undefined
    }
  }
  const run = options.record ? begin() : undefined
  options.opened?.(run ? runId : undefined)
  // Unrecorded, the newest events are held until the outcome is known, so a failure can still be kept.
  const held: DiagnosticEvent[] | undefined = !run && options.keepFailed ? [] : undefined
  const counted = { wire: 0, operation: 0 }
  let refused: RequestEvent | undefined
  let wroteStore = false
  const cap = capped()
  const requests = () => (counted.wire > 0 ? counted.wire : counted.operation)

  const events: EventSink = (event) => {
    if (event.event === "request") counted[event.level === "wire" ? "wire" : "operation"] += 1
    if (event.event === "response" && event.outcome === "error") refused = event
    // An event about the run says what happened; it is not the run's own work, so it alone keeps no record.
    if (event.event === "store" && event.table !== "system_events") wroteStore = true
    if (options.trace)
      streams.diagnostic(options.format === "pretty" ? renderEvent(event) : JSON.stringify(logAttributes(event)))
    try {
      if (run) cap.log(run, event)
    } catch (error) {
      warn(error)
    }
    if (held) {
      held.push(event)
      if (held.length > HELD_AT_MOST) held.shift()
    }
  }
  const keep = (kept: Run): Run => {
    for (const event of held ?? []) cap.log(kept, event)
    return kept
  }

  return {
    runId,
    ...(traceId === undefined ? {} : { traceId }),
    events,
    succeed: async (answer) => {
      const partial = partialOutcome(answer)
      const late = !run && held !== undefined && (partial !== undefined || wroteStore)
      if (late) refuseRealStateInTests(runsDir)
      try {
        const kept = run ?? (late ? keep(open({ startedAt })) : undefined)
        if (kept) cap.close(kept)
        await kept?.finish(partial ? "partial" : "success", {
          requests: requests(),
          ...cap.dropped(),
          ...(partial ? { partial } : {}),
          ...(!run && !partial && wroteStore ? { keptBecauseStore: true } : {}),
        })
      } catch (error) {
        warn(error)
      }
    },
    fail: async (thrown) => {
      const error = storeBusy(storeDamaged(thrown))
      markStoreDamaged(thrown, {
        store: storePath(options.env),
        command: `${options.app.command} ${options.command}`,
        version: options.app.version,
        runId,
      })
      const late = !run && held !== undefined && (options.keepsFailure?.(thrown) ?? true)
      if (late) refuseRealStateInTests(runsDir)
      try {
        const failed = run ?? (late ? keep(open({ startedAt })) : undefined)
        if (failed) {
          if (!isCliFailure(error)) failed.logger.error(crashOf(error))
          cap.close(failed)
          await failed.finish("failed", {
            requests: requests(),
            ...cap.dropped(),
            ...outcomeOf(error),
            error: errorDetailOf(error, refused),
            ...(argvIfFailed ? { argv: argvIfFailed } : {}),
            ...(run ? {} : { keptBecauseFailed: true }),
          })
        }
      } catch (unkept) {
        warn(unkept)
      }
      if (typeof thrown === "object" && thrown !== null) settled.add(thrown)
    },
  }
}

/** Failures a run already dealt with — kept, or not kept by the owner's choice. `run()`'s last catch skips them. */
const settled = new WeakSet<object>()

/** @experimental */
export const wasSettled = (error: unknown): boolean => typeof error === "object" && error !== null && settled.has(error)

const HELD_AT_MOST = 500

/** A run of a loop that never ends must not fill the disk: past these, events are counted by operation instead. */
export const EVENTS_AT_MOST = 2000
export const EVENT_BYTES_AT_MOST = 1024 * 1024
/** Past this many, store events are summed by table and change and written as one each when the run ends. */
export const STORE_EVENTS_AT_MOST = 100

const capped = () => {
  let lines = 0
  let bytes = 0
  let dropped = 0
  let stores = 0
  const byOperation: Record<string, number> = {}
  const summed = new Map<string, StoreEvent>()
  const write = (run: Run, event: DiagnosticEvent): void => {
    // The record's own envelope (time, ids of the run, resource) is about 200 bytes on top of its attributes.
    const size = JSON.stringify(logAttributes(event)).length + 200
    if (lines >= EVENTS_AT_MOST || bytes + size > EVENT_BYTES_AT_MOST) {
      dropped += 1
      const operation = "operation" in event && event.operation ? event.operation : event.event
      byOperation[operation] = (byOperation[operation] ?? 0) + 1
      return
    }
    lines += 1
    bytes += size
    logEvent(run, event)
  }
  return {
    log: (run: Run, event: DiagnosticEvent): void => {
      if (event.event === "store" && ++stores > STORE_EVENTS_AT_MOST) {
        const key = `${event.table} ${event.op}`
        const sum = summed.get(key)
        if (sum) sum.n += event.n
        else summed.set(key, { ...event })
        return
      }
      write(run, event)
    },
    close: (run: Run): void => {
      for (const sum of summed.values()) write(run, sum)
      summed.clear()
      if (dropped > 0) run.logger.warn({ event: "events.dropped", dropped, counts: byOperation })
    },
    dropped: (): { eventsDropped?: number } => (dropped > 0 ? { eventsDropped: dropped } : {}),
  }
}

const logEvent = (run: Run, event: DiagnosticEvent): void => {
  const record = {
    ...event,
    event: DIAGNOSTIC_LOG_EVENTS[event.event],
    ...("endpointTemplate" in event && event.endpointTemplate !== undefined
      ? { endpointTemplate: endpointTemplate(event.endpointTemplate) }
      : {}),
  }
  if (event.event === "warning") run.logger.warn(record)
  else if ((event.event === "request" || event.event === "response") && event.outcome === "error")
    run.logger.error(record)
  else run.logger.info(record)
}

const outcomeOf = (error: unknown): { errorCode: string; providerError?: string } => {
  if (!isCliFailure(error)) return { errorCode: "generic_failure" }
  const providerError = providerErrorKey(error.details?.provider_error)
  return { errorCode: error.code, ...(providerError ? { providerError } : {}) }
}

/**
 * Where a crash happened, not what it said: the class and up to ten frames as `function file:line`,
 * paths cut to the package's own (`framesOf`). **Never `message`** in an event — it can hold whatever the
 * failing line was handling; run.json's `error` keeps it, masked.
 * @experimental
 */
export const crashOf = (error: unknown): { event: "command.crashed"; errorClass: string; frames: string[] } => ({
  event: "command.crashed",
  errorClass: error instanceof Error ? error.name : typeof error,
  frames: framesOf(error, 10),
})

export const partialOutcome = (answer: unknown): import("./run.js").RunMetadata["partial"] => {
  if (!answer || typeof answer !== "object") return undefined
  const body = ("item" in answer ? answer.item : answer) as {
    batch?: {
      failed?: number
      stopReason?: string
      failures?: { id: string; stage: string; attachment?: number; error: { code: string } }[]
    }
    issue?: { code: string }
    chat?: string
  }
  if (body.batch?.failed)
    return {
      failed: body.batch.failed,
      ...(body.batch.stopReason ? { stopReason: body.batch.stopReason } : {}),
      failures: (body.batch.failures ?? []).map((failure) => ({
        id: failure.id,
        stage: failure.stage,
        errorCode: failure.error.code,
        ...(failure.attachment === undefined ? {} : { attachment: failure.attachment }),
      })),
    }
  if (body.issue)
    return { failed: 1, failures: [{ id: body.chat ?? "history", stage: "history", errorCode: body.issue.code }] }
  return undefined
}
