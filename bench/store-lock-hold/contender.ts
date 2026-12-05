import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { benchPragmas } from "./pragmas.ts"

// The second process: what the `wcat sync` timer runs while the tracker sync writes, once a second until it ends.
// A step's time is almost all its wait for the lock: alone, each takes tens of milliseconds.
const [dist, path, done, folderId] = process.argv.slice(2) as [string, string, string, string]
const { openStore } = await import(join(dist, "store/store.js"))
benchPragmas()
const store = await openStore({ env: { ...process.env, MESSAGING_STORE: path } })
const times: Record<string, number[]> = {}
const steps: Record<string, { runs: number; busy: number; errors: string[] }> = {}
const step = async (name: string, work: () => Promise<unknown>) => {
  const one = (steps[name] ??= { runs: 0, busy: 0, errors: [] })
  const began = performance.now()
  try {
    await work()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/database is locked|SQLITE_BUSY/i.test(message)) one.busy += 1
    else if (one.errors.length < 3) one.errors.push(message.split("\n")[0] ?? "")
  }
  one.runs += 1
  ;(times[name] ??= []).push(performance.now() - began)
}

for (let n = 0; !existsSync(done); n++) {
  await step("people", () => store.people.scanMatches())
  await step("notes", () =>
    store.notes.saveFileNote({
      folderId,
      path: `note-${n % 50}.md`,
      title: `Synthetic note ${n % 50}`,
      text: `Synthetic note ${n}, about dev${n % 400}@example.test and R${n % 8}-${n}.`,
    }),
  )
  await sleep(1_000)
}
await store.close()

const summary = (all: number[]) => {
  const sorted = all.toSorted((a, b) => a - b)
  const at = (share: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0)
  return {
    medianMs: at(0.5),
    p95Ms: at(0.95),
    maxMs: at(1),
    over1s: all.filter((ms) => ms >= 1000).length,
    over4s: all.filter((ms) => ms >= 4000).length,
  }
}
console.log(
  JSON.stringify(Object.fromEntries(Object.entries(steps).map(([name, one]) => [name, { ...one, ...summary(times[name] ?? []) }]))),
)
