import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { runBudget } from "../background/budget.js"
import { openStore } from "../store/store.js"
import { codeStatus, saveCodeTotals } from "./status.js"
import { syncCode } from "./sync.js"
import { exampleCodeRows, fakeCodeSource } from "./testing/index.js"

const account = { provider: "fake-code", account: "acme" }
const NOW = Date.UTC(2026, 0, 20, 12)
const words = { changes: "pull requests", revisions: "commits" }

it("status counts each repository's changes against the host's total, and is partial until no read waits", async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-status-")), "store.db") })
  onTestFinished(() => store.close())
  const source = fakeCodeSource({ repositories: exampleCodeRows() })
  expect(await codeStatus(store, account, { profile: "work", words, now: NOW })).toEqual([])

  await saveCodeTotals(store, account, "repo-1", { changes: 9 })
  await syncCode(source, store, account, { now: NOW, budget: runBudget({ requests: 6 }) })
  const midway = await codeStatus(store, account, { profile: "work", words, now: NOW })
  const app = midway.find((one) => one.repository === "acme/app")
  expect(app).toMatchObject({ job: "code acme/app pull requests", total: 9, state: "partial" })
  expect(app?.line).toMatch(/^code acme\/app pull requests work: \d+ of 9 \(\d+%\), \d+ left — partial/)

  for (let run = 1; run < 20; run += 1) await syncCode(source, store, account, { now: NOW + run * 60_000 })
  const done = await codeStatus(store, account, { profile: "work", words, now: NOW + 3_600_000 })
  const held = (repository: string) => store.code.count(account, "changes", repository)
  expect(
    done.map(({ repository, done: changes, total, queued, state }) => ({ repository, changes, total, queued, state })),
  ).toEqual(
    expect.arrayContaining([
      { repository: "acme/app", changes: await held("repo-1"), total: 9, queued: 0, state: "complete" },
      { repository: "acme/lib", changes: await held("repo-2"), total: null, queued: 0, state: "complete" },
    ]),
  )
  expect(done).toHaveLength(2)
  const lib = done.find((one) => one.repository === "acme/lib")
  expect(lib?.revisions).toBe(await store.code.count(account, "revisions", "repo-2"))
  expect(lib?.line).toMatch(
    /^code acme\/lib pull requests work: \d+ — complete, updated [^;]+; \d+ commits, 0 reads queued$/,
  )
})
