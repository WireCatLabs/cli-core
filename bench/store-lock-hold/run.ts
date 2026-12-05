import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { benchPragmas } from "./pragmas.ts"

// A large tracker sync, like a first `gthb <profile> sync` of a busy account, while a second process does what the
// `wcat sync` timer does between: the people matcher and a notes write. Synthetic rows only, in a fresh temp store.
// The first argument is a cli-core checkout with `dist` built; this folder's own checkout when absent.
const dist = join(resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..")), "dist")
const { openStore } = await import(join(dist, "store/store.js"))
const { fakeTrackerSource } = await import(join(dist, "tracker/testing/index.js"))
const { syncTracker } = await import(join(dist, "tracker/sync.js"))
const pragmas = benchPragmas()
const REPOS = Number(process.env.LOCK_BENCH_REPOS ?? 8)
const USERS = Number(process.env.LOCK_BENCH_USERS ?? 400)
const ISSUES = Number(process.env.LOCK_BENCH_ISSUES ?? 6_000)
const COMMENTS = Number(process.env.LOCK_BENCH_COMMENTS ?? 24_000)
const PAGE = 100
// A real sync waits for GitHub between two pages, which leaves the other process its gap.
const LATENCY_MS = Number(process.env.LOCK_BENCH_LATENCY_MS ?? 20)
const THRESHOLD_MS = Number(process.env.WIRECAT_LOCK_SLOW_MS ?? 250)

// How much the disk was writing for other programs: a commit's fsync waits on their writes too.
const diskBusy = (): { writtenKiBPerS: number; ioWaitPercent: number } | string => {
  try {
    const fields = (execFileSync("vmstat", ["1", "2"], { encoding: "utf8" }).trim().split("\n").at(-1) ?? "")
      .trim()
      .split(/\s+/)
    return { writtenKiBPerS: Number(fields[9]), ioWaitPercent: Number(fields[15]) }
  } catch {
    return "vmstat not available"
  }
}
const loadAtStart = loadavg().map((one) => Math.round(one * 10) / 10)
const diskAtStart = diskBusy()

const folder = mkdtempSync(join(tmpdir(), "lock-hold-"))
const path = join(folder, "wirecat.db")
const done = join(folder, "done")
const env = { ...process.env, MESSAGING_STORE: path, WIRECAT_LOCK_SLOW_MS: String(THRESHOLD_MS) }
process.env.MESSAGING_STORE = path
process.env.WIRECAT_LOCK_SLOW_MS = String(THRESHOLD_MS)

const at = Date.UTC(2026, 10, 1)
const handle = (n: number) => `dev${n}`
const users = Array.from({ length: USERS }, (_, n) => ({
  externalId: `u${n}`,
  name: `Synthetic Person ${n}`,
  handle: handle(n),
  email: `dev${n}@example.test`,
  updatedAt: at,
}))
const teams = Array.from({ length: REPOS }, (_, n) => ({ externalId: `r${n}`, name: `repo-${n}`, key: `R${n}` }))
const issues = Array.from({ length: ISSUES }, (_, n) => ({
  externalId: `i${n}`,
  key: `R${n % REPOS}-${n}`,
  title: `Synthetic issue ${n} about the build`,
  description:
    `Seen by @${handle(n % USERS)} and @${handle((n * 7) % USERS)}. See R${(n + 1) % REPOS}-${n + 1} and ` +
    `https://example.test/r${n % REPOS}/issues/${n}. Mail dev${(n * 3) % USERS}@example.test.`,
  team: `r${n % REPOS}`,
  assignee: `u${n % USERS}`,
  creator: `u${(n * 5) % USERS}`,
  url: `https://example.test/r${n % REPOS}/issues/${n}`,
  updatedAt: at + n,
}))
const comments = Array.from({ length: COMMENTS }, (_, n) => ({
  externalId: `c${n}`,
  issue: `i${n % ISSUES}`,
  body: `@${handle((n * 11) % USERS)} please look at R${n % REPOS}-${(n * 13) % ISSUES}, https://example.test/c/${n}`,
  author: `u${(n * 17) % USERS}`,
  updatedAt: at + n,
}))

const source = fakeTrackerSource({
  rows: { team: teams, user: users, issue: issues, comment: comments },
  pageSize: PAGE,
  provider: "github",
  scoped: ["issue", "comment"],
})
const changes = source.changes.bind(source)
source.changes = (async (...args: Parameters<typeof changes>) => {
  await sleep(LATENCY_MS)
  return changes(...args)
}) as typeof source.changes

const holds: { ms: number; line: string }[] = []
const write = process.stderr.write.bind(process.stderr)
process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  const text = String(chunk)
  const ms = /^lock (\d+) ms/.exec(text)
  if (ms) holds.push({ ms: Number(ms[1]), line: text.trim() })
  else return (write as (...args: unknown[]) => boolean)(chunk, ...rest)
  return true
}) as typeof process.stderr.write

const store = await openStore({ env })
const notes = await store.notes.addFolder({ name: "Synthetic notes" })
writeFileSync(join(folder, "folder"), notes.id)
await store.close()

const contender = spawn(process.execPath, [join(import.meta.dirname, "contender.ts"), dist, path, done, notes.id], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
})
let answer = ""
contender.stdout.on("data", (data) => {
  answer += String(data)
})
const contenderHolds: { ms: number; line: string }[] = []
contender.stderr.on("data", (data) => {
  for (const line of String(data).split("\n")) {
    const ms = /^lock (\d+) ms/.exec(line)
    if (ms) contenderHolds.push({ ms: Number(ms[1]), line })
    else if (line) write(`contender: ${line}\n`)
  }
})
const ended = new Promise<void>((resolve) => contender.on("close", () => resolve()))

const syncing = await openStore({ env })
const account = { provider: "github", account: "synthetic" }
await syncing.accounts.saveAccount(account, { name: "synthetic" })
const began = performance.now()
const progress = setInterval(
  () => write(`${Math.round((performance.now() - began) / 1000)} s: ${holds.length} holds over ${THRESHOLD_MS} ms\n`),
  10_000,
)
const report = await syncTracker(source, syncing, account)
const took = performance.now() - began
clearInterval(progress)
await syncing.close()
writeFileSync(done, "")
await ended

const sorted = holds.toSorted((a, b) => b.ms - a.ms)
const result = {
  machine: {
    loadBefore: loadAtStart,
    loadAfter: loadavg().map((one) => Math.round(one * 10) / 10),
    diskBusyBefore: diskAtStart,
    diskBusyAfter: diskBusy(),
  },
  pragmas,
  rows: { repos: REPOS, users: USERS, issues: ISSUES, comments: COMMENTS, page: PAGE, latencyMs: LATENCY_MS },
  sync: { seconds: Math.round(took / 100) / 10, saved: report.progress.saved, complete: report.complete },
  holds: {
    thresholdMs: THRESHOLD_MS,
    over: holds.length,
    over1s: holds.filter((one) => one.ms >= 1000).length,
    over5s: holds.filter((one) => one.ms >= 5000).length,
    longest: sorted.slice(0, 10).map((one) => one.line),
  },
  contender: {
    steps: JSON.parse(answer || "{}"),
    longestHolds: contenderHolds
      .toSorted((a, b) => b.ms - a.ms)
      .slice(0, 5)
      .map((one) => one.line),
  },
}
console.log(JSON.stringify(result, null, 2))
