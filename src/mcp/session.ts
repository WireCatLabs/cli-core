import { CliError } from "@wirecat/cli-base"
import { isCliFailure } from "../errors/failures.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { EventSink } from "../runs/events.js"
import { writesStopped } from "../sends/guarded.js"
import { SETTLE_MS } from "./queue.js"

export interface SessionOptions {
  /** Close the connection after this long without a call. */
  idleMs?: number
  /**
   * Connect again after this long, so a long agent session never reads a stale snapshot: at the first call that finds
   * no other call on the connection, since closing it would cut theirs.
   */
  maxAgeMs?: number
  /** How long a request a call left going after its answer keeps the others waiting (`SETTLE_MS`). */
  settleMs?: number
  now?: () => number
}

/** The caller's mistake, not the connection's — nothing about the socket is in doubt after these. */
const HARMLESS = new Set(["validation_error", "not_found", "permission_error", "confirmation_required", "rate_limited"])

/** Whether a failure with this code leaves the connection worth keeping. */
export const harmless = (code: string): boolean => HARMLESS.has(code)

/** Opens a connection whose run events go to `events`, and says how to close it and what it opened. */
export type Open = (events: EventSink) => Promise<{ adapter: MessengerAdapter; close: () => Promise<void> }>

/** One call, recorded as its own run under `name`. */
export type Run = <T>(name: string, body: (events: EventSink) => Promise<T>) => Promise<T>

interface Borrower {
  name: string
  /** Its call has ended: it starts no request, and the turn of one it left going is taken after `settleMs`. */
  ended: boolean
}

interface Held {
  adapter: MessengerAdapter
  close: () => Promise<void>
  openedAt: number
}

/** Answer at once and ask the messenger nothing (`MessengerCore.self`, `newSendId`): they need no turn. */
const LOCAL = new Set<PropertyKey>(["self", "newSendId"])

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value

/** Whose request the connection carries now, and who waits, first come first served. */
class Turns {
  #holder: object | undefined
  #depth = 0
  readonly #waiting: { who: object; events: EventSink; go: () => void }[] = []
  readonly #handed: (events: EventSink | undefined) => void

  constructor(handed: (events: EventSink | undefined) => void) {
    this.#handed = handed
  }

  /** A borrower that already has the turn keeps it: its own calls may overlap, as they did on a connection of its own. */
  take(who: object, events: EventSink): Promise<void> | undefined {
    if (this.#holder === who) {
      this.#depth += 1
      return undefined
    }
    if (this.#holder === undefined) {
      this.#holder = who
      this.#depth = 1
      this.#handed(events)
      return undefined
    }
    return new Promise((go) => this.#waiting.push({ who, events, go }))
  }

  /** Whether `who` has the turn now. */
  holds(who: object): boolean {
    return this.#holder === who
  }

  /** A request that ended gives its turn back; one whose turn was taken from it (`pass`) gives nothing. */
  give(who: object): void {
    if (this.#holder !== who) return
    this.#depth -= 1
    if (this.#depth > 0) return
    this.#next()
  }

  /** Takes the turn from `who` and passes it on, however many of its requests still go. */
  pass(who: object): void {
    if (this.#holder === who) this.#next()
  }

  #next(): void {
    const next = this.#waiting.shift()
    this.#holder = next?.who
    this.#handed(next?.events)
    if (!next) return
    this.#depth = 1
    next.go()
    const joining = this.#waiting.filter((one) => one.who === next.who)
    this.#waiting.splice(0, this.#waiting.length, ...this.#waiting.filter((one) => one.who !== next.who))
    for (const one of joining) {
      this.#depth += 1
      one.go()
    }
  }
}

/**
 * **One connection for the whole agent session, and never for long** — max-cli's `MaxSession`,
 * over any messenger.
 *
 * A command connects once and exits. Here the process outlives the call, so the connection is kept
 * between calls — and dropped after `idleMs` of quiet, after `maxAgeMs`, and after any failure that
 * may have been the connection's. While another call still uses it, it is renewed or dropped only once
 * the last one ends, since a second connection never opens beside it; a broken one fails those calls
 * too, and the end of the last one drops it.
 *
 * Requests go out **one at a time**. A client may send read-only calls in parallel, and one connection is
 * not the place to find out whether the messenger minds. The turn is taken per request and per page, not per
 * call: a sync that runs for minutes lets a read through between two of its pages.
 */
export class MessengerSession {
  readonly #open: Open
  readonly #run: Run
  readonly #idleMs: number
  readonly #maxAgeMs: number
  readonly #settleMs: number
  readonly #now: () => number
  #held: Held | undefined
  #opening: Promise<MessengerAdapter> | undefined
  #closing: Promise<void> | undefined
  #idle: NodeJS.Timeout | undefined
  #events: EventSink = () => {}
  readonly #turns = new Turns((events) => {
    this.#events = events ?? (() => {})
  })
  #borrowers = 0
  // A failure or a release asked while others still used the connection: it goes once the last of them ends.
  #stale = false
  readonly #calls = new Set<Promise<unknown>>()
  #closed = false

  constructor(
    open: Open,
    run: Run,
    { idleMs = 120_000, maxAgeMs = 300_000, settleMs = SETTLE_MS, now = Date.now }: SessionOptions = {},
  ) {
    this.#open = open
    this.#run = run
    this.#idleMs = idleMs
    this.#maxAgeMs = maxAgeMs
    this.#settleMs = settleMs
    this.#now = now
  }

  use<T>(name: string, body: (adapter: MessengerAdapter, release: () => Promise<void>) => Promise<T>): Promise<T> {
    const call = this.#call(name, body)
    const settled = call.catch(() => {})
    this.#calls.add(settled)
    void settled.finally(() => this.#calls.delete(settled))
    return call
  }

  async close(): Promise<void> {
    this.#closed = true
    while (this.#calls.size > 0) await Promise.all([...this.#calls])
    await this.#release()
    await this.#closing
  }

  async #call<T>(
    name: string,
    body: (adapter: MessengerAdapter, release: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (this.#closed) throw new Error("the MCP server is shutting down")
    clearTimeout(this.#idle)
    this.#borrowers += 1
    const borrower: Borrower = { name, ended: false }
    try {
      return await this.#run(name, async (events) => {
        const adapter = await this.#hold(events)
        const out = body(this.#turned(adapter, events, borrower), () => this.#drop())
        // Ended the moment the body settles, before the run's own bookkeeping: no request slips in meanwhile.
        const end = () => {
          borrower.ended = true
        }
        out.then(end, end)
        return out
      })
    } catch (error) {
      if (!(isCliFailure(error) && HARMLESS.has(error.code))) await this.#drop()
      throw error
    } finally {
      borrower.ended = true
      // A request the call left going keeps the connection a while, as the server's queue waits for it, and then
      // stops holding the others back.
      if (this.#turns.holds(borrower)) {
        const timer = setTimeout(() => this.#turns.pass(borrower), this.#settleMs)
        timer.unref()
      }
      this.#borrowers -= 1
      if (this.#borrowers === 0) {
        if (this.#stale) await this.#release()
        else if (this.#held) {
          this.#idle = setTimeout(() => void this.#release(), this.#idleMs)
          this.#idle.unref()
        }
      }
    }
  }

  /** The adapter as one call sees it: each request, and each page it reads, waits for its turn on the connection. */
  #turned(adapter: MessengerAdapter, events: EventSink, borrower: Borrower): MessengerAdapter {
    // A call that answered, or whose run its deadline or a cancel stopped, never starts a request: a send that waited
    // for its turn would go out after the client was told it did not.
    const refuseOver = () => {
      if (borrower.ended || writesStopped())
        throw new CliError("cancelled", `${borrower.name}: the call ended before this request went out`, {
          sent: false,
        })
    }
    const inTurn = async (request: () => unknown, cleanup = false): Promise<unknown> => {
      if (!cleanup) refuseOver()
      await this.#turns.take(borrower, events)
      try {
        if (!cleanup) refuseOver()
        return streamed(await request())
      } finally {
        this.#turns.give(borrower)
      }
    }
    // Pages, and a download's bytes, come over the connection after the request answered: each read takes a turn.
    const streamed = (answer: unknown): unknown => {
      if (isAsyncIterable(answer)) return paged(answer)
      const files = (answer as { files?: unknown } | null)?.files
      if (!Array.isArray(files) || !files.some((file) => typeof file?.bytes === "function")) return answer
      return {
        ...(answer as object),
        files: files.map((file) =>
          typeof file?.bytes === "function"
            ? new Proxy(file, {
                get: (target, key) =>
                  key === "bytes" ? () => paged(target.bytes.call(target)) : Reflect.get(target, key),
              })
            : file,
        ),
      }
    }
    const paged = (pages: AsyncIterable<unknown>): AsyncIterable<unknown> => ({
      [Symbol.asyncIterator]: () => {
        const iterator = pages[Symbol.asyncIterator]()
        return {
          next: (...args: [] | [unknown]) => inTurn(() => iterator.next(...args)) as Promise<IteratorResult<unknown>>,
          // Closing an iterator lets the adapter clean up after itself, even once the call has ended.
          return: (value?: unknown) =>
            (iterator.return
              ? inTurn(() => iterator.return?.(value), true)
              : Promise.resolve({ done: true, value })) as Promise<IteratorResult<unknown>>,
          ...(iterator.throw
            ? { throw: (error?: unknown) => inTurn(() => iterator.throw?.(error)) as Promise<IteratorResult<unknown>> }
            : {}),
        }
      },
    })
    const wrappers = new Map<PropertyKey, unknown>()
    return new Proxy(adapter, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== "function" || LOCAL.has(key)) return value
        const known = wrappers.get(key)
        if (known) return known
        const wrapper = (...args: unknown[]) =>
          inTurn(() => (value as (...given: unknown[]) => unknown).apply(target, args))
        wrappers.set(key, wrapper)
        return wrapper
      },
    })
  }

  /** Drops the connection now if this call is its only user, or once the others end. */
  async #drop(): Promise<void> {
    if (this.#borrowers > 1) this.#stale = true
    else await this.#release()
  }

  async #hold(events: EventSink): Promise<MessengerAdapter> {
    // Only a connection nobody else uses is renewed: one under a running sync stays until the sync lets it go.
    if (this.#held && this.#borrowers === 1 && this.#now() - this.#held.openedAt >= this.#maxAgeMs)
      await this.#release()
    if (this.#held) return this.#held.adapter
    // The connection being closed is still open: a second one never opens beside it.
    this.#opening ??= (this.#closing ?? Promise.resolve())
      .then(() => this.#connect(events))
      .finally(() => {
        this.#opening = undefined
      })
    return this.#opening
  }

  async #connect(events: EventSink): Promise<MessengerAdapter> {
    this.#events = events
    try {
      const { adapter, close } = await this.#open((event) => this.#events(event))
      this.#held = { adapter, close, openedAt: this.#now() }
      this.#stale = false
      return adapter
    } finally {
      this.#events = () => {}
    }
  }

  async #release(): Promise<void> {
    clearTimeout(this.#idle)
    this.#stale = false
    const held = this.#held
    this.#held = undefined
    if (!held) return
    // A call cut off may have left a request going after its answer: the close waits for it, never cuts it, and
    // whoever asked for the close is not kept waiting meanwhile.
    const waits = this.#turns.take(held, () => {})
    const closing = (async () => {
      await waits
      try {
        await held.close()
      } finally {
        this.#turns.give(held)
      }
    })()
    this.#closing = closing.catch(() => {})
    if (!waits) await closing
  }
}
