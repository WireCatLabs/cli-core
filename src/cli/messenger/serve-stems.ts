import { failureKey } from "../../errors/failures.js"
import type { MessageStore } from "../../store/store.js"
import type { ServeNotice } from "./serve-notice.js"

/** @experimental */
export const STEMS_EVERY_MS = 30_000
/** @experimental */
export const STEMS_SLICE_MS = 2_000

/** @experimental */
export interface StemFills {
  /** Starts filling; a second call is ignored. */
  start(): void
  /** Clears the timer and waits for a slice in progress. */
  stop(): Promise<void>
  /** `stemmed`: the messages stemmed; `indexed`: every other row the upkeep built into a word index. */
  summary(): { stemmed: number; indexed: number }
}

/**
 * `serve`'s upkeep of the search indexes, which searches never build: the stems still building after an
 * upgrade, and every row synced since — notes, events, mail, memories, tasks, meetings, the typo vocabulary. A short
 * slice per interval, so the store stays free for everything else; stems waiting for a reindex are left alone.
 * @experimental
 */
export const stemFills = ({
  withStore,
  warn,
  everyMs = STEMS_EVERY_MS,
  sliceMs = STEMS_SLICE_MS,
}: {
  withStore: <T>(work: (store: MessageStore) => Promise<T>) => Promise<T>
  warn: (notice: ServeNotice) => void
  everyMs?: number
  sliceMs?: number
}): StemFills => {
  let timer: NodeJS.Timeout | undefined
  let slice = Promise.resolve()
  let stopped = false
  let stemmed = 0
  let indexed = 0

  const fillOnce = () =>
    withStore(async (store) => {
      const stop = Date.now() + sliceMs
      const built = await store.searchIndex.upkeep({ until: () => stopped || Date.now() >= stop, vectors: true })
      stemmed += built.stems
      indexed +=
        built.messages + built.notes + built.events + built.mail + built.memories + built.tasks + built.meetings
      return !built.done
    })

  const tick = () => {
    slice = fillOnce()
      .catch((error) => {
        const errorCode = failureKey(error)
        warn({ code: "stems_not_filled", errorCode, text: `the stems were not filled: ${errorCode}` })
        return true
      })
      // A slice that left work goes on at once; otherwise the next waits for what new syncs bring.
      .then((more) => {
        if (!stopped) timer = setTimeout(tick, more ? 0 : everyMs)
      })
  }

  return {
    start: () => {
      if (timer === undefined && !stopped) timer = setTimeout(tick, 0)
    },
    stop: async () => {
      stopped = true
      clearTimeout(timer)
      await slice
    },
    summary: () => ({ stemmed, indexed }),
  }
}
