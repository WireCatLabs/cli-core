import { existsSync } from "node:fs"
import { availableParallelism, loadavg } from "node:os"
import { failureKey, isCliFailure } from "../../errors/failures.js"
import {
  COMPACT_EVERY_MS,
  COMPACT_HOURS,
  type CompactResult,
  compactDue,
  compactPlan,
  compactStore,
  readCompactMark,
  readCompactMode,
} from "../../store/compact.js"
import { storeHolders } from "../../store/recover.js"
import type { ServeNotice } from "./serve-notice.js"

/** @experimental */
export const COMPACT_CHECK_MS = 10 * 60_000
const FAILED_PAUSE_MS = 20 * 60 * 60_000

const reasonOf = (error: unknown): string =>
  isCliFailure(error) && typeof error.details?.reason === "string" ? error.details.reason : failureKey(error)

/** @experimental */
export interface CompactSchedule {
  start(): void
  stop(): void
  /** One check now; true when it asked serve to stop listening for a compact. */
  check(): Promise<boolean>
  /** Whether a check asked for a compact that has not run yet. */
  requested(): boolean
  /** Whether the compact is running now, with the store about to be swapped. */
  running(): boolean
  /** Runs the compact asked for, with serve's own store closed. Never throws: a failure is a warning. */
  run(): Promise<CompactResult | undefined>
}

/**
 * `serve`'s weekly compact of the store (`store_compact`). Every ten minutes a check reads only the shared config, the
 * mark beside the store and, inside the night window, the store's header. When a compact is due, nothing else has the
 * store open and the machine is idle, it calls `stop`: serve ends its listening, closes the store, runs `run()` and
 * listens again, and the messenger's catch-up brings in what arrived meanwhile. A skip inside the window is said once
 * per reason.
 * @experimental
 */
export const compactSchedule = ({
  store,
  configFile,
  tool,
  stop,
  note,
  warn,
  now = () => new Date(),
  idle = () => (loadavg()[0] ?? 0) <= availableParallelism() / 2,
  everyMs = COMPACT_CHECK_MS,
}: {
  store: string
  configFile: string
  tool: string
  stop: () => void
  note: (notice: ServeNotice) => void
  warn: (notice: ServeNotice) => void
  now?: () => Date
  idle?: () => boolean
  everyMs?: number
}): CompactSchedule => {
  let timer: NodeJS.Timeout | undefined
  let asked = false
  let running = false
  // A compact that failed is not tried again the same night: each try ends serve's listening.
  let failedAt: number | undefined
  let said: string | undefined
  const skip = (why: string) => {
    if (why === said) return
    said = why
    note({ code: "compact_skipped", text: `the store was not compacted: ${why}`, detail: why })
  }
  const check = async (): Promise<boolean> => {
    if (asked || running || !existsSync(store)) return false
    const at = now()
    if (failedAt !== undefined && at.getTime() - failedAt < FAILED_PAUSE_MS) return false
    let mode: ReturnType<typeof readCompactMode>
    try {
      mode = readCompactMode(configFile)
    } catch (error) {
      skip(reasonOf(error))
      return false
    }
    // Outside the window or within the week the store is not opened at all.
    const hour = at.getHours()
    if (mode === "off" || hour < COMPACT_HOURS[0] || hour >= COMPACT_HOURS[1]) return false
    const last = readCompactMark(store)?.at
    if (last !== undefined && at.getTime() - Date.parse(last) < COMPACT_EVERY_MS) return false
    let decision: ReturnType<typeof compactDue>
    try {
      decision = compactDue({ now: at, mode, plan: await compactPlan(store) })
    } catch (error) {
      skip(reasonOf(error))
      return false
    }
    if (!decision.due) {
      skip(decision.why)
      return false
    }
    const holders = storeHolders(store)
    if (holders === undefined) {
      skip("this system cannot say which processes have the store open")
      return false
    }
    if (holders.length > 0) {
      skip(`open in ${holders.map(({ pid, name }) => `${name} (process ${pid})`).join(", ")}`)
      return false
    }
    if (!idle()) {
      skip("the computer is busy")
      return false
    }
    asked = true
    note({ code: "compacting", text: `compacting the store: ${decision.why}`, detail: decision.why })
    stop()
    return true
  }
  return {
    start: () => {
      timer ??= setInterval(() => void check(), everyMs).unref()
    },
    stop: () => {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    check,
    requested: () => asked,
    running: () => running,
    run: async () => {
      if (!asked || running) return undefined
      running = true
      said = undefined
      try {
        const done = await compactStore(store, { tool, now: () => now().getTime() })
        const detail = `${done.bytesBefore} → ${done.bytesAfter} bytes in ${done.seconds} s`
        note({ code: "compacted", text: `compacted the store: ${detail}`, detail })
        return done
      } catch (error) {
        failedAt = now().getTime()
        const errorCode = reasonOf(error)
        warn({ code: "compact_failed", errorCode, text: `the store was not compacted: ${errorCode}` })
        return undefined
      } finally {
        running = false
        asked = false
      }
    },
  }
}
