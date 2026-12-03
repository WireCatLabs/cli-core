import { existsSync, statSync } from "node:fs"
import { CliError, isCliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import type { AppIdentity } from "../ports/app.js"
import type { MessageStore } from "../store/message-store.js"
import { storePath } from "../store/path.js"
import type { SystemEvent, SystemEventFilter, SystemEventsPosition } from "../store/store.js"
import { openStore } from "../store/store.js"
import { SYSTEM_EVENT_TYPES } from "../system-events/types.js"
import { environmentOf, outputFor } from "./context.js"
import { LOCAL_READ } from "./effects.js"
import { itemOf, listOf, renderAnswer, snakeKeys } from "./envelope.js"
import { type QueryWords, typedQuery, withQuery } from "./list-query.js"
import { positiveCount } from "./paging.js"
import { lineOf } from "./steps.js"
import { SYSTEM_EVENTS_QUERY, systemEventMatch } from "./system-events-query.js"
import { upkeepCommand } from "./upkeep.js"

const POLL_MS = 250

const cursorOf = (command: Command) => (value: string) => {
  if (!/^\d+$/.test(value.trim()))
    throw new CliError(
      "validation_error",
      `--cursor takes a page's next_cursor or an event's seq, a whole number, not "${value}"; ` +
        `\`${lineOf(command, "system-events list")}\` prints next_cursor`,
      { param: "cursor" },
    )
  return Number(value)
}

/** The profile typed as the first word narrows the list; without one, every profile is read and the answer says so. */
const filterOf = (command: Command, words: QueryWords, path: string): SystemEventFilter => {
  const profile = command.optsWithGlobals<{ profile?: string }>().profile
  return { ...systemEventMatch(typedQuery(words), path), ...(profile ? { profile } : {}) }
}

/** The store's own words name no command; the reader is told the one that goes on. */
const truncatedAt = (command: Command, error: unknown): never => {
  if (isCliError(error) && error.details.reason === "system-events.truncated") {
    const { since, floor, head } = error.details as { since: number; floor: number; head: number }
    throw new CliError(
      "validation_error",
      `events after seq ${since} were pruned up to seq ${floor} before this reader got them, so some are lost; go ` +
        `on from the oldest kept with \`${lineOf(command, `system-events list --cursor ${floor}`)}\`, or from now ` +
        `with \`${lineOf(command, `system-events list --cursor ${head}`)}\``,
      error.details,
    )
  }
  throw error
}

const reading = async <T>(command: Command, work: (store: MessageStore) => Promise<T>): Promise<T | undefined> => {
  const env = environmentOf(command).env ?? process.env
  if (!existsSync(storePath(env))) return undefined
  const store = await openStore({ env, readOnly: true })
  try {
    return await work(store).catch((error: unknown) => truncatedAt(command, error))
  } finally {
    await store.close()
  }
}

const shown = (event: SystemEvent) => snakeKeys(event) as Record<string, unknown>

/** Store-wide: what any tool wrote to the shared store. Reading it is not itself worth recording, as `runs` is not. */
export const systemEventsCommand = upkeepCommand((app: AppIdentity): Command => {
  const command = new Command("system-events").description(
    "what happened in the tools: syncs, expired sign-ins, schedules, serves, store changes — typed, few, no content",
  )

  withQuery(
    annotate(command.command("list"), {
      examples: [
        `${app.command} system-events list "level:(warning OR error)"`,
        `${app.command} system-events list type:sync.* --cursor 812`,
      ],
      effects: LOCAL_READ,
    }),
    SYSTEM_EVENTS_QUERY,
  )
    .description(
      "events of every tool and profile, oldest first; --cursor goes on after a page's next_cursor, so a reader " +
        "keeps its place; a profile typed first reads only that profile's",
    )
    .option("--cursor <cursor>", "go on after this point: a page's next_cursor, or an event's seq")
    .option("--limit <n>", "events at most, 1–1000; 100 if not given", positiveCount("--limit"))
    .action(async function (this: Command, words: QueryWords) {
      const flags = this.opts<{ cursor?: string; limit?: number }>()
      const cursor = flags.cursor === undefined ? undefined : cursorOf(this)(flags.cursor)
      const limit = Math.min(flags.limit ?? 100, 1000)
      const filter = filterOf(this, words, "system-events list")
      const page = await reading(this, (store) =>
        store.systemEvents.list({ ...filter, ...(cursor === undefined ? {} : { since: cursor }), limit }),
      )
      const head = page?.head ?? 0
      // Rows the filter skipped are behind the reader too, so a finished page goes on from the head.
      const next = page?.hasMore ? (page.items.at(-1)?.seq ?? head) : Math.max(head, cursor ?? 0)
      // One answer with the reader's place in it (`next_cursor`, `head`, `floor`, the file's `store` id).
      renderAnswer(
        this,
        outputFor(this),
        itemOf({
          store: page?.store ?? null,
          head,
          floor: page?.floor ?? 0,
          next_cursor: String(next),
          profiles: filter.profile ?? "all",
          has_more: page?.hasMore ?? false,
          events: (page?.items ?? []).map(shown),
        }),
      )
    })

  annotate(command.command("types"), {
    examples: [`${app.command} system-events types --json`],
    effects: LOCAL_READ,
  })
    .description("every event type there is: its category, level, the data keys it keeps, and whether it can notify")
    .action(function (this: Command) {
      renderAnswer(
        this,
        outputFor(this),
        listOf("system-events types", {
          items: SYSTEM_EVENT_TYPES.map((entry) => snakeKeys(entry) as Record<string, unknown>),
          limit: SYSTEM_EVENT_TYPES.length,
          has_more: false,
        }),
      )
    })

  withQuery(
    annotate(command.command("watch"), {
      examples: [`${app.command} system-events watch level:error --jsonl`],
      effects: LOCAL_READ,
      lifetime: "persistent",
      mcp: false,
    }),
    SYSTEM_EVENTS_QUERY,
  )
    .description(
      "print events as they are written, by any tool, until Ctrl-C or --timeout; " +
        'a replaced store (reset, restore) prints {"type":"reset"} and goes on from its head',
    )
    .option("--cursor <cursor>", "start after this point, a page's next_cursor; left out, from now")
    .action(async function (this: Command, words: QueryWords) {
      const flags = this.opts<{ cursor?: string }>()
      const output = outputFor(this)
      if (output.format === "json")
        throw new CliError(
          "validation_error",
          `system-events watch is a stream and has no single JSON answer; run \`${lineOf(this, "system-events watch --jsonl")}\` for one event per line`,
        )
      const since = flags.cursor === undefined ? undefined : cursorOf(this)(flags.cursor)
      const filter = filterOf(this, words, "system-events watch")
      const environment = environmentOf(this)
      const env = environment.env ?? process.env
      const path = storePath(env)
      if (!existsSync(path))
        throw new CliError(
          "not_found",
          `no store at ${path} yet, so there are no events to watch; the first command that syncs creates it, ` +
            `and \`${app.command} doctor\` says what to set up first`,
        )
      const phase = environment.untilStopped?.()
      const stop = phase
        ? AbortSignal.any([phase, ...[environment.signal].filter((one): one is AbortSignal => one !== undefined)])
        : (environment.signal ?? new AbortController().signal)
      const line = (record: object) => output.streams.data(JSON.stringify(record))
      try {
        await followSystemEvents({
          open: () => openStore({ env, readOnly: true }),
          fileOf: () => fileIdOf(path),
          filter,
          ...(since === undefined ? {} : { since }),
          signal: stop,
          onEvent: (event) =>
            output.format === "jsonl"
              ? line({ type: "item", data: shown(event) })
              : output.streams.data(
                  `${event.at}  ${event.level.padEnd(7)}  ${event.type}  ${event.tool}` +
                    `${event.profile ? ` ${event.profile}` : ""}${event.count > 1 ? `  ×${event.count}` : ""}`,
                ),
          onReset: (position, reason) =>
            output.format === "jsonl"
              ? line({ type: "reset", data: { ...(snakeKeys(position) as Record<string, unknown>), reason } })
              : output.renderer.note(
                  reason === "replaced"
                    ? `the store was replaced (reset or restore); going on from seq ${position.head}`
                    : `events up to seq ${position.floor} were pruned before they were read; going on from there`,
                ),
        })
      } finally {
        environment.endUntilStopped?.()
      }
      if (output.format !== "jsonl") renderAnswer(this, output, itemOf({ stopped: true }))
    })

  return command
})

const fileIdOf = (path: string): string | undefined => {
  const stat = statSync(path, { throwIfNoEntry: false })
  return stat ? `${stat.dev}:${stat.ino}` : undefined
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })

export type ResetReason = "replaced" | "truncated"

export interface FollowOptions {
  open: () => Promise<MessageStore>
  /** Changes when the file at the store's path is another file: `store reset` and `store restore` replace it. */
  fileOf: () => string | undefined
  filter: SystemEventFilter
  /** Left out, from the head when it starts. */
  since?: number
  signal: AbortSignal
  onEvent: (event: SystemEvent) => void
  /** The reader goes on from `position.head` (replaced) or `position.floor` (events it had not read were pruned). */
  onReset: (position: SystemEventsPosition, reason: ResetReason) => void
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * Polls `data_version`, which moves when another connection commits (1.3 µs a check, cli-testing#281), and reads the
 * rows after the cursor only then. Another file, another store id or a head below the cursor is a replaced store: the
 * reader goes on from its floor, where `store reset` and `store restore` put their own event. A file it cannot read
 * yet, mid-replace, is tried again on the next tick.
 */
export const followSystemEvents = async ({
  open,
  fileOf,
  filter,
  since,
  signal,
  onEvent,
  onReset,
  wait = sleep,
}: FollowOptions): Promise<void> => {
  let store: MessageStore | undefined = await open()
  let file = fileOf()
  let at = await store.systemEvents.position()
  let cursor = since ?? at.head
  let reportedFloor = cursor < at.floor ? -1 : at.floor
  // A filter the store refuses (a bad type pattern) fails here, before the loop that retries what it cannot read.
  await store.systemEvents.list({ ...filter, since: cursor, limit: 1, allowTruncated: true })
  let version: number | undefined
  const drop = async () => {
    const old = store
    store = undefined
    version = undefined
    await old?.close().catch(() => {})
  }
  try {
    while (!signal.aborted) {
      const now = fileOf()
      if (now !== undefined && now !== file) {
        await drop()
        file = now
      }
      store ??= await open().catch(() => undefined)
      if (store) {
        try {
          const seen = await store.systemEvents.dataVersion()
          if (seen !== version) {
            const position = await store.systemEvents.position()
            if (position.store !== at.store || position.head < cursor) {
              cursor = position.floor
              reportedFloor = position.floor
              onReset(position, "replaced")
            } else if (cursor < position.floor && position.floor > reportedFloor) {
              reportedFloor = position.floor
              onReset(position, "truncated")
            }
            at = position
            for (let more = true; more && !signal.aborted; ) {
              const page = await store.systemEvents.list({ ...filter, since: cursor, limit: 500, allowTruncated: true })
              for (const event of page.items) onEvent(event)
              cursor = page.items.at(-1)?.seq ?? cursor
              more = page.hasMore
            }
            // Rows the filter skipped are behind the reader too, so pruning them is no gap in what it follows.
            cursor = Math.max(cursor, position.head)
            version = seen
          }
        } catch {
          await drop()
        }
      }
      await wait(POLL_MS, signal)
    }
  } finally {
    await store?.close()
  }
}
