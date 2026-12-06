import { CliError } from "@wirecat/cli-base"

/**
 * How long the next call waits for a command whose caller already has its answer: one its deadline or a cancel cut
 * off, which may not watch the signal. Past it the next call starts anyway, so one stuck command cannot hold a
 * session for good.
 */
export const SETTLE_MS = 60_000

/** How soon a call refused as busy is worth trying again: a task's own poll interval. */
export const BUSY_RETRY_MS = 5_000

/**
 * The run log's readers need no connection, journal or registry, and `runs show <id>` is how a client follows a run
 * that holds the queue, so they never wait behind it.
 */
export const outsideQueue = (path: readonly string[]): boolean =>
  path.length === 2 && path[0] === "runs" && ["list", "show", "path"].includes(path[1] ?? "")

/** How a client follows a command that holds the queue while nobody waits on it: its task, or its recorded run. */
export interface Following {
  task?: string
  run?: string
}

export interface CallQueue {
  /**
   * Runs `work` once every earlier call has settled, and answers as soon as `work` does. `work` hands over its
   * command's own work through `settled`; the next call waits for that too, up to the queue's limit. A command its
   * client no longer waits on (a task, a started run) says so through `holds`: until it ends, every other call is
   * refused at once as busy, since a client cuts a call long before such a command ends.
   */
  run: <T>(
    name: string,
    work: (settled: (own: Promise<void>) => void, holds: (following: Following) => void) => Promise<T>,
  ) => Promise<T>
  /** Throws the busy refusal while a command holds the queue in the background. */
  refuse: () => void
  /** Every call queued so far has settled, or the queue's limit passed: what a server awaits before it closes. */
  drained: () => Promise<void>
}

const within = (work: Promise<void>, ms: number, late: () => void): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late()
        resolve()
      }, ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

const busy = (name: string, { task, run }: Following): CliError =>
  new CliError(
    "rate_limited",
    `${name} is running in the background and holds this server until it ends; ` +
      (task
        ? `tasks/get with taskId ${task} follows it, tasks/cancel stops it`
        : run
          ? `\`runs show ${run}\` follows it`
          : "its run is not recorded, so wait a while") +
      ". Call this again once it ends",
    {
      reason: "mcp.busy",
      sent: false,
      retry_after_ms: BUSY_RETRY_MS,
      ...(task ? { task_id: task } : {}),
      ...(run ? { run_id: run } : {}),
    },
  )

/**
 * One call at a time: the commands of a server share the journal, the registry and the connection. A call answered
 * early still holds the queue until its command really stops.
 */
export const callQueue = ({
  settleMs = SETTLE_MS,
  note,
}: {
  settleMs?: number
  note?: (line: string) => void
} = {}): CallQueue => {
  let tail: Promise<void> = Promise.resolve()
  let holder: { entry: object; refusal: CliError } | undefined
  const waiting = new Set<(refusal: CliError) => void>()
  const refuse = () => {
    if (holder) throw holder.refusal
  }
  return {
    run: (name, work) => {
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
      waiting.add(reject)
      const holds = (following: Following) => {
        holder = { entry, refusal: busy(name, following) }
        for (const one of waiting) one(holder.refusal)
        waiting.clear()
      }
      const turn = tail.then(() => {
        waiting.delete(reject)
        if (refused) throw refused
        return work((given) => {
          own = given
        }, holds)
      })
      const late = () =>
        note?.(`${name} was still running ${Math.round(settleMs / 1000)} s after its answer; the next call starts`)
      tail = turn
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => (own ? within(own, settleMs, late) : undefined))
        .catch(() => undefined)
        .finally(() => {
          if (holder?.entry === entry) holder = undefined
        })
      return Promise.race([turn, cut])
    },
    refuse,
    drained: () => within(tail, settleMs, () => note?.("a command was still running as the server closed")),
  }
}
