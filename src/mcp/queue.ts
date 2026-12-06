import { CliError } from "@wirecat/cli-base"
import type { Lane } from "../cli/effects.js"

/**
 * How long the next call waits for a command whose caller already has its answer: one its deadline or a cancel cut
 * off, which may not watch the signal. Past it the next call starts anyway, so one stuck command cannot hold a
 * session for good.
 */
export const SETTLE_MS = 60_000

/** How soon a call refused as busy is worth trying again: a task's own poll interval. */
export const BUSY_RETRY_MS = 5_000

/** How a client follows a command that holds a lane while nobody waits on it: its task, or its recorded run. */
export interface Following {
  task?: string
  run?: string
}

/** What a command running in the background holds: the sentence a client is told, or nothing when it holds nothing. */
export type Holds = (following: Following) => string | undefined

export interface CallQueue {
  /**
   * Runs `work` once the calls it may not run beside have settled, and answers as soon as `work` does. `work` hands
   * over its command's own work through `settled`; the next call of its lane waits for that too, up to the queue's
   * limit. A command its client no longer waits on (a task, a started run) says so through `holds`: until it ends,
   * every call it conflicts with is refused at once as busy, since a client cuts a call long before such a command
   * ends. A `free` call conflicts only with another call of the same command.
   */
  run: <T>(
    name: string,
    work: (settled: (own: Promise<void>) => void, holds: Holds) => Promise<T>,
    lane?: Lane,
  ) => Promise<T>
  /** Throws the busy refusal while a command in the background holds what this call would need. */
  refuse: (name: string, lane?: Lane) => void
  /** Every call queued so far has settled, or the queue's limit passed: what a server awaits before it closes. */
  drained: () => Promise<void>
}

const within = (work: Promise<unknown>, ms: number, late: () => void): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    work.then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late()
        resolve()
      }, ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

const keyOf = (name: string, lane: Lane) => (lane === "free" ? `free ${name}` : lane)

const conflicts = (key: string, held: string) => key === held || key === "alone" || held === "alone"

const blocked = (key: string, name: string): string =>
  key === "writes"
    ? "a command that writes"
    : key === "fetch"
      ? "a command that fetches from the service"
      : key === "alone"
        ? "any other command"
        : `another ${name}`

const busy = (name: string, key: string, { task, run }: Following): CliError =>
  new CliError(
    "rate_limited",
    `${name} is running in the background, and ${blocked(key, name)} cannot run beside it until it ends; ` +
      (task
        ? `tasks/get with taskId ${task} follows it, tasks/cancel stops it`
        : run
          ? `\`runs show ${run}\` follows it`
          : "its run is not recorded, so wait a while") +
      `. Call this again once it ends${key === "alone" ? "" : "; other commands run as usual"}`,
    {
      reason: "mcp.busy",
      sent: false,
      retry_after_ms: BUSY_RETRY_MS,
      ...(task ? { task_id: task } : {}),
      ...(run ? { run_id: run } : {}),
    },
  )

const ignore = () => undefined

/**
 * The calls of one server, each in its `Lane`. A call answered early still holds its lane until its command really
 * stops; a `free` call holds nothing, though a server's close waits for it too.
 */
export const callQueue = ({
  settleMs = SETTLE_MS,
  note,
}: {
  settleMs?: number
  note?: (line: string) => void
} = {}): CallQueue => {
  const tails = new Map<Lane, Promise<void>>()
  const holders = new Map<object, { key: string; refusal: CliError }>()
  const waiting = new Map<(refusal: CliError) => void, string>()
  // Every call not `alone` from its arrival until it has settled; an `alone` call waits for those that came first.
  const running = new Set<Promise<void>>()
  // Settles once the `alone` calls queued so far have; a later call of any lane waits for it.
  let gate: Promise<void> = Promise.resolve()
  const holderFor = (key: string) => [...holders.values()].find((one) => conflicts(key, one.key))
  return {
    run: (name, work, lane = "writes") => {
      const key = keyOf(name, lane)
      const holder = holderFor(key)
      if (holder) return Promise.reject(holder.refusal)
      const entry = {}
      let own: Promise<void> | undefined
      let refused: CliError | undefined
      let reject: (refusal: CliError) => void = () => {}
      const cut = new Promise<never>((_, fail) => {
        reject = (refusal) => {
          refused = refusal
          fail(refusal)
        }
      })
      waiting.set(reject, key)
      const holds: Holds = (following) => {
        const refusal = busy(name, key, following)
        holders.set(entry, { key, refusal })
        for (const [one, waiter] of waiting)
          if (conflicts(waiter, key)) {
            waiting.delete(one)
            one(refusal)
          }
        return `Until it ends, ${blocked(key, name)} is refused as busy${key === "alone" ? "" : "; other commands run as usual"}`
      }
      const before =
        lane === "alone"
          ? Promise.all([tails.get("alone"), ...running])
          : Promise.all([gate, lane === "free" ? undefined : tails.get(lane)])
      const turn = before.then(() => {
        waiting.delete(reject)
        if (refused) throw refused
        return work((given) => {
          own = given
        }, holds)
      })
      const late = () =>
        note?.(`${name} was still running ${Math.round(settleMs / 1000)} s after its answer; the next call starts`)
      const done = turn
        .then(ignore, ignore)
        .then(() => (own ? within(own, settleMs, late) : undefined))
        .catch(ignore)
        .finally(() => {
          holders.delete(entry)
        })
      if (lane !== "free") tails.set(lane, done)
      if (lane === "alone") gate = done
      else {
        running.add(done)
        void done.finally(() => running.delete(done))
      }
      return Promise.race([turn, cut])
    },
    refuse: (name, lane = "writes") => {
      const holder = holderFor(keyOf(name, lane))
      if (holder) throw holder.refusal
    },
    drained: () =>
      within(Promise.all([gate, ...tails.values(), ...running]), settleMs, () =>
        note?.("a command was still running as the server closed"),
      ),
  }
}
