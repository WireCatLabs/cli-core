import { CliError } from "@wirecat/cli-base"
import type { Chat } from "../../domain/models.js"
import { failureKey } from "../../errors/failures.js"
import { withTimeLimit } from "../../http/time-limit.js"
import type { SyncEvents } from "../../system-events/emit.js"
import type { ServeNotice } from "./serve-notice.js"

/** The provider's own catch-up lands first, so what it pushes is saved before this pass reads. */
export const START_SYNC_DELAY_MS = 30_000
export const START_SYNC_BUDGET_MS = 5 * 60_000
/** A longer downtime is `messages sync --all`'s job, not a start's. */
export const START_SYNC_WINDOW_MS = 7 * 86_400_000
export const START_SYNC_PER_CHAT = 500

export interface StartSyncSummary {
  chats: number
  fetched: number
  failed: number
  stopped: boolean
  /** Chats whose gap was longer than `START_SYNC_PER_CHAT`; absent when there was none. */
  cut?: number
}

export interface StartSync {
  /** Runs the pass once, after the delay; a second call is ignored. */
  start(): void
  /** Aborts the pass and waits for it, which stops before its next request. */
  stop(): Promise<void>
  summary(): StartSyncSummary | undefined
}

/**
 * `serve`'s one pass on start over the chats with messages no history read has covered. A provider's own
 * catch-up drops a gap it finds too long (Telegram's `differenceTooLong`, `channelDifferenceTooLong`
 * past 100 updates), or starts past one: a `watch` moved its position, a save failed. The newest message
 * held cannot show that, so each chat is read back to where a history read last held it without a gap, or
 * through the window. Bounded by the window, a per-chat limit and a time budget; what a bound leaves is a gap
 * between held stretches, which the next start goes on with. An empty store is left to `messages sync --all`.
 */
export const startSync = ({
  chats,
  held,
  fetch,
  note,
  warn,
  events,
  delayMs = START_SYNC_DELAY_MS,
  budgetMs = START_SYNC_BUDGET_MS,
  windowMs = START_SYNC_WINDOW_MS,
  now = Date.now,
}: {
  chats: (stop: AbortSignal) => Promise<Chat[]>
  /** `any`: a message from before this serve started is held. `until`: `heldUntil` from the window's start. */
  held: (chatId: string, floorMs: number) => Promise<{ any: boolean; until: number | undefined }>
  /** `errorCode`: a page after the first failed, and `fetched` is what came before it. */
  fetch: (
    chatId: string,
    sinceMs: number,
    stop: AbortSignal,
  ) => Promise<{ fetched: number; cut?: boolean; stopped?: boolean; errorCode?: string }>
  note: (notice: ServeNotice) => void
  warn: (notice: ServeNotice) => void
  /** A pass that found chats behind writes `sync.started` and its end; one with nothing to fetch writes none. */
  events?: SyncEvents
  delayMs?: number
  budgetMs?: number
  windowMs?: number
  now?: () => number
}): StartSync => {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let pass: Promise<void> = Promise.resolve()
  let started = false
  let done: StartSyncSummary | undefined

  const run = () => withTimeLimit(budgetMs, (deadline) => catchUp(AbortSignal.any([controller.signal, deadline])))

  const catchUp = async (stop: AbortSignal) => {
    const floor = now() - windowMs
    const behind: { chat: Chat; lastAt: number; sinceMs: number }[] = []
    let empty = true
    for (const chat of await chats(stop)) {
      const lastAt = Date.parse(chat.lastMessageAt ?? "")
      if (Number.isNaN(lastAt) || lastAt < floor) continue
      const { any, until } = await held(chat.id, floor)
      if (any) empty = false
      if (until !== undefined && lastAt <= until) continue
      // Just past the last covered message, so the page that reaches it is the last one asked for.
      behind.push({ chat, lastAt, sinceMs: until === undefined ? floor : Math.max(until + 1, floor) })
    }
    if (empty || behind.length === 0) return
    behind.sort((one, other) => other.lastAt - one.lastAt)
    const summary: StartSyncSummary = { chats: 0, fetched: 0, failed: 0, stopped: false }
    done = summary
    await events?.started()
    const failed = (chatId: string, errorCode: string) => {
      summary.failed += 1
      warn({
        code: "start_sync_chat_failed",
        chatId,
        errorCode,
        text: `not everything ${chatId} received since it was last read was fetched: ${errorCode}`,
      })
    }
    for (const { chat, sinceMs } of behind) {
      if (stop.aborted) break
      try {
        const { fetched, cut, stopped, errorCode } = await fetch(chat.id, sinceMs, stop)
        summary.fetched += fetched
        if (errorCode !== undefined) {
          failed(chat.id, errorCode)
          continue
        }
        if (stopped) break
        summary.chats += 1
        if (!cut) continue
        summary.cut = (summary.cut ?? 0) + 1
        warn({
          code: "start_sync_chat_cut",
          chatId: chat.id,
          text:
            `${chat.id} received more than the ${START_SYNC_PER_CHAT} messages a start reads back; the older ones ` +
            "are still missing — messages sync fetches them",
        })
      } catch (error) {
        if (stop.aborted) break
        failed(chat.id, failureKey(error))
      }
    }
    summary.stopped = stop.aborted && summary.chats + summary.failed < behind.length
    await events?.finished({ chats: summary.chats, fetched: summary.fetched, failed: summary.failed })
    note({
      code: "start_sync",
      text:
        `caught up ${summary.fetched} message(s) in ${summary.chats} chat(s) with messages since they were last read` +
        (summary.stopped
          ? ` — stopped at the time limit, ${behind.length - summary.chats - summary.failed} left`
          : "") +
        (summary.cut ? ` — ${summary.cut} chat(s) not read back in full` : ""),
    })
  }

  return {
    start: () => {
      if (started || controller.signal.aborted) return
      started = true
      timer = setTimeout(() => {
        pass = run().catch(async (error) => {
          await events?.failed(controller.signal.aborted ? new CliError("cancelled", "serve stopped") : error)
          if (controller.signal.aborted) return
          const errorCode = failureKey(error)
          warn({ code: "start_sync_failed", errorCode, text: `the catch-up on start failed: ${errorCode}` })
        })
      }, delayMs)
    },
    stop: async () => {
      controller.abort()
      clearTimeout(timer)
      await pass
    },
    summary: () => done,
  }
}
