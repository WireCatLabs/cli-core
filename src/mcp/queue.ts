/**
 * How long the next call waits for a command whose caller already has its answer: one its deadline or a cancel cut
 * off, which may not watch the signal. Past it the next call starts anyway, so one stuck command cannot hold a
 * session for good.
 */
export const SETTLE_MS = 60_000

/**
 * The run log's readers need no connection, journal or registry, and `runs show <id>` is how a client follows a run
 * that holds the queue, so they never wait behind it.
 */
export const outsideQueue = (path: readonly string[]): boolean =>
  path.length === 2 && path[0] === "runs" && ["list", "show", "path"].includes(path[1] ?? "")

export interface CallQueue {
  /**
   * Runs `work` once every earlier call has settled, and answers as soon as `work` does. `work` hands over its
   * command's own work through `settled`; the next call waits for that too, up to the queue's limit.
   */
  run: <T>(name: string, work: (settled: (own: Promise<void>) => void) => Promise<T>) => Promise<T>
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
  return {
    run: (name, work) => {
      let own: Promise<void> | undefined
      const answer = tail.then(() =>
        work((given) => {
          own = given
        }),
      )
      const late = () =>
        note?.(`${name} was still running ${Math.round(settleMs / 1000)} s after its answer; the next call starts`)
      tail = answer
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => (own ? within(own, settleMs, late) : undefined))
        .catch(() => undefined)
      return answer
    },
    drained: () => within(tail, settleMs, () => note?.("a command was still running as the server closed")),
  }
}
