import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import { Command } from "commander"
import { expect, it, onTestFinished, vi } from "vitest"
import { syncCode } from "../code/sync.js"
import { exampleCodeRows, fakeCodeSource } from "../code/testing/index.js"
import { addContentCommands } from "../content/cli/index.js"
import { exampleContentRows, fakeContentSource } from "../content/testing/index.js"
import { syncMail } from "../mail/index.js"
import { fakeMailSource } from "../mail/testing/index.js"
import { pull } from "../meetings/index.js"
import { fakeMeetingSource } from "../meetings/testing/index.js"
import { findRun, listRuns, readEvents, runsDirFor } from "../runs/run.js"
import { syncExpects, syncNote, syncReading, syncSaved, withSyncProgress } from "../runs/sync-progress.js"
import { openStore } from "../store/store.js"
import { commandRuns } from "./command-runs.js"
import { startCli } from "./entry.js"
import { run } from "./program.js"

const app = { command: "app", appName: "app-cli", envPrefix: "APP", description: "A test CLI", version: "1.2.3" }
const NOW = Date.UTC(2026, 10, 18)

const sandbox = async () => {
  const home = mkdtempSync(join(tmpdir(), "sync-progress-"))
  const store = await openStore({ path: join(home, "store.db") })
  onTestFinished(() => store.close())
  return {
    store,
    env: {
      HOME: home,
      APP_STATE_DIR: join(home, "state"),
      APP_CONFIG_DIR: join(home, "config"),
      WIRECAT_CALLER: "desktop",
    },
  }
}

const linesOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith('{"event":"progress"'))
    .map((line) => JSON.parse(line))

const logged = (env: NodeJS.ProcessEnv) => {
  const dir = runsDirFor(app, env)
  return listRuns(dir).flatMap(({ runId }) =>
    readEvents(findRun(dir, runId)?.dir ?? "").filter(({ operation }) => operation === "sync.progress"),
  )
}

it("**a shared sync Desktop runs prints its counts on stderr under --json**, never a title, and logs them either way", async () => {
  const { store, env } = await sandbox()
  const source = fakeContentSource({ rows: exampleContentRows(), clock: () => NOW })
  const definition = {
    app,
    commands: () => [],
    configure: (program: Command) =>
      addContentCommands(program, {
        app,
        open: async () => ({
          account: { provider: "fake-blog", account: "blog.example.com" },
          store,
          source: () => source,
          env,
        }),
        now: () => NOW,
      }),
  }
  const call = async (args: string[], caller: NodeJS.ProcessEnv = env) => {
    const streams = captureStreams()
    expect(await run(args, definition, { env: caller, streams, tty: false })).toBe(0)
    return streams.stderr.join("\n")
  }

  const shown = await call(["sync", "--json", "--record"])
  const lines = linesOf(shown)
  expect(lines.at(-1)).toMatchObject({ step: "sync", chats: null, chats_done: null, total: null })
  expect(lines.at(-1).fetched).toBeGreaterThan(lines[0].fetched)
  expect(shown).not.toContain("Version 2 is out")
  expect(logged(env)).not.toHaveLength(0)
  expect(linesOf(await call(["sync", "--rescan"]))).toEqual([])
  // A script or a CLI's own test reads a sync's stderr as empty on success.
  expect(
    await call(["sync", "--json"], {
      HOME: env.HOME,
      APP_STATE_DIR: env.APP_STATE_DIR,
      APP_CONFIG_DIR: env.APP_CONFIG_DIR,
    }),
  ).toBe("")
})

it("**a program behind startCli gets them too**, with the total its source lists, in its own run's log", async () => {
  const { store, env } = await sandbox()
  const accountId = await store.accounts.saveAccount({ provider: "pbx-example", account: "office" }, { name: null })
  const occurrence = (id: string) => ({
    series: null,
    occurrence: { id, seriesId: id, title: "Secret title", startedAt: "2026-11-13T10:00:00.000Z", endedAt: null },
  })
  const source = fakeMeetingSource({
    provider: "pbx-example",
    meetings: async () => [occurrence("1"), occurrence("2"), occurrence("3")],
    participants: async () => [],
    transcript: async () => null,
  })
  const stderr = new PassThrough()
  let text = ""
  stderr.on("data", (chunk) => (text += chunk))

  await startCli({
    app,
    io: { argv: ["node", "app", "meetings", "sync", "--record", "--json"], env, stderr, setExitCode: () => {} },
    fail: () => 1,
    run: async ({ args }) => {
      const runs = commandRuns({ app, settings: () => ({}), env, streams: captureStreams() })
      const program = new Command("app").option("--json").option("--record")
      program
        .command("meetings")
        .command("sync")
        .action(async () => void (await pull(source, store.meetings, { accountId, now: Date.parse("2026-11-14") })))
      program.hook("preAction", (_root, action) => runs.start(action))
      await program.parseAsync(args, { from: "user" })
      await runs.succeed()
      return 0
    },
  })

  expect(linesOf(text).at(0)).toMatchObject({ fetched: 0, total: null })
  expect(linesOf(text).at(-1)).toMatchObject({ fetched: 3, total: 3 })
  expect(text).not.toContain("Secret title")
  expect(logged(env)).not.toHaveLength(0)
})

it("a mailbox's sync says how many it will read; sending mail, which syncs on the way, says nothing", async () => {
  const { store } = await sandbox()
  const messages = [1, 2, 3].map((n) => ({
    uid: String(n),
    messageId: String(9000 + n),
    threadId: String(9000 + n),
    receivedAt: `2026-11-1${n}T08:00:00Z`,
    subject: "Secret subject",
    from: ["Rin Example", "rin@example.test"] as [string, string],
    to: [[null, "owner@example.test"]] as [null, string][],
    text: "Synthetic body",
  }))
  const sync = async (...argv: string[]) => {
    const said: string[] = []
    await withSyncProgress(
      argv,
      { WIRECAT_CALLER: "desktop" },
      (line) => said.push(line),
      () =>
        syncMail(fakeMailSource({ messages }), store, {
          account: { address: "owner@example.test", mode: "imap", folders: ["INBOX"] },
          since: new Date("2026-11-01T00:00:00Z"),
          now: () => NOW,
        }),
    )
    return linesOf(said.join("\n"))
  }

  expect((await sync("sync", "--json")).at(-1)).toMatchObject({ fetched: 3, total: 3 })
  expect(await sync("send", "--json")).toEqual([])
})

it("a long sync in text says every ten seconds how much it saved, and nothing in its first ten or under --json", async () => {
  let now = NOW
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  const sync = async (...argv: string[]) => {
    const said: string[] = []
    await withSyncProgress(
      argv,
      {},
      (line) => said.push(line),
      async () => {
        for (const [seconds, saved] of [
          [0, 5],
          [11, 3],
          [13, 1],
          [23, 1],
        ] as const) {
          now = NOW + seconds * 1000
          syncSaved(saved)
        }
      },
    )
    return said
  }

  expect(await sync("sync")).toEqual(["sync: 8 saved so far, still reading", "sync: 10 saved so far, still reading"])
  expect(await sync("sync", "--json")).toEqual([])
})

it("a CLI says once why its sync is long and what it reads in place of the count, in text only", async () => {
  let now = NOW
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  const sync = async (...argv: string[]) => {
    const said: string[] = []
    await withSyncProgress(
      argv,
      {},
      (line) => said.push(line),
      async () => {
        syncNote("octo-org/app has about 260 pull requests; the first sync takes a few minutes")
        syncSaved(5)
        now = NOW + 11_000
        syncReading("code octo-org/app: pull requests 100/260")
        now = NOW + 15_000
        syncReading("code octo-org/app: pull requests 125/260")
        now = NOW + 22_000
        syncSaved(1)
        syncReading(undefined)
        now = NOW + 33_000
        syncSaved(1)
      },
    )
    return said
  }

  expect(await sync("sync")).toEqual([
    "sync: octo-org/app has about 260 pull requests; the first sync takes a few minutes",
    "sync: code octo-org/app: pull requests 100/260",
    "sync: code octo-org/app: pull requests 125/260",
    "sync: 7 saved so far, still reading",
  ])
  expect(await sync("sync", "--json")).toEqual([])
})

it("a code sync after a part that told its total leaves the total unknown, not the other part's", async () => {
  const { store } = await sandbox()
  const said: string[] = []
  await withSyncProgress(
    ["sync", "--json"],
    { WIRECAT_CALLER: "desktop" },
    (line) => said.push(line),
    async () => {
      syncExpects(1)
      syncSaved(1)
      await syncCode(fakeCodeSource({ repositories: exampleCodeRows() }), store, {
        provider: "fake-code",
        account: "acme",
      })
    },
  )
  const last = linesOf(said.join("\n")).at(-1)
  expect(last.fetched).toBeGreaterThan(1)
  expect(last.total).toBeNull()
})
