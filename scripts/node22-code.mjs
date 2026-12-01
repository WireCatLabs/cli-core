import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { openStore, syncCode } from "@wirecat/cli-core"
import { exampleCodeRows, fakeCodeSource } from "@wirecat/cli-core/testing"

const path = process.argv[2]
assert.ok(path && !existsSync(path), "supply a new isolated database path")
const account = { provider: "fake-code", account: "acme" }
const hour = 3_600_000
const now = Date.UTC(2026, 0, 20, 12)
const store = await openStore({ path })
try {
  const source = fakeCodeSource({ repositories: exampleCodeRows() })
  const failed = (report) => report.synced.filter((one) => one.error)
  const first = await syncCode(source, store, account, { now, since: Date.UTC(2026, 0, 2) })
  assert.deepEqual(failed(first), [])
  assert.ok((await store.code.revision(account, "repo-1", "c-login"))?.generation != null)
  // A later run past the review interval, with a repository gone: queued reviews and the inaccessible sweep.
  source.deny("repo-2")
  const later = await syncCode(source, store, account, { now: now + 25 * hour })
  assert.deepEqual(
    failed(later).filter((one) => one.repository !== "repo-2"),
    [],
  )
  assert.equal((await store.code.repository(account, "repo-2"))?.status, "inaccessible")
  process.stdout.write(`${JSON.stringify({ node: process.version, code: true })}\n`)
} finally {
  await store.close()
}
