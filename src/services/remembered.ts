/**
 * `ask` once per key, its answer kept. A failure is not kept: the callers waiting on it get it, and the next one asks
 * again. In a process that runs for days, one dropped connection would otherwise answer for that key until it ends.
 */
export const remembered = <K, V>(ask: (key: K) => Promise<V>): ((key: K) => Promise<V>) => {
  const held = new Map<K, Promise<V>>()
  return (key) => {
    const known = held.get(key)
    if (known) return known
    const answer = ask(key)
    held.set(key, answer)
    answer.catch(() => {
      if (held.get(key) === answer) held.delete(key)
    })
    return answer
  }
}
