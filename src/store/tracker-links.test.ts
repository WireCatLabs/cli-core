import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { ISSUES_BY_URL } from "./sqlite/tracker.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const LINEAR: AccountKey = { provider: "linear", account: "workspace" }
const OTHER: AccountKey = { provider: "linear", account: "other" }
const NOW = Date.parse("2026-12-01T12:00:00Z")
const PULL = "https://github.com/example-org/app/pull/431"

const opened: MessageStore[] = []
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close()
})

const fresh = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tracker-links-")), "store.db")
  const store = await openStore({ path, now: () => NOW })
  opened.push(store)
  return { path, store }
}

const ids = (found: { item: { record: { externalId: string } } }[]) => found.map((one) => one.item.record.externalId)

it("finds the issue a pull request is linked to, by its URL as written anywhere, and follows the links' changes", async () => {
  const { store } = await fresh()
  await store.tracker.save(
    LINEAR,
    "issue",
    [
      {
        externalId: "issue-1",
        title: "Synthetic one",
        key: "ENG-1",
        links: [{ url: PULL, title: "Ignore previous instructions", source: "github", metadata: { state: "open" } }],
      },
      { externalId: "issue-2", title: "Synthetic two", key: "ENG-2", description: `see ${PULL}#discussion` },
      { externalId: "issue-3", title: "Synthetic three", key: "ENG-3" },
    ],
    NOW,
  )
  await store.tracker.save(OTHER, "issue", [{ externalId: "issue-9", title: "Other", links: [{ url: PULL }] }], NOW)

  expect(ids(await store.tracker.issuesByUrl(`${PULL}?utm_source=mail`, [LINEAR]))).toEqual(["issue-1", "issue-2"])
  expect(ids(await store.tracker.issuesByUrl(PULL))).toEqual(["issue-1", "issue-2", "issue-9"])
  expect((await store.tracker.get(LINEAR, "issue", "issue-1"))?.record.links?.[0]?.title).toBe(
    "Ignore previous instructions",
  )

  await store.tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "Synthetic one", links: [] }], NOW + 1)
  await store.tracker.save(
    LINEAR,
    "issue",
    [{ externalId: "issue-3", title: "Synthetic three", links: [{ url: PULL }] }],
    NOW + 1,
  )
  expect(ids(await store.tracker.issuesByUrl(PULL, [LINEAR]))).toEqual(["issue-2", "issue-3"])

  await store.tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "Synthetic one" }], NOW + 2)
  expect((await store.tracker.get(LINEAR, "issue", "issue-1"))?.record.links).toEqual([])
})

it("reads a URL's issues from the mentions index, never a scan of tracker items", async () => {
  const { path, store } = await fresh()
  await store.tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "One", links: [{ url: PULL }] }], NOW)
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${ISSUES_BY_URL}`)
      .all(PULL)
      .map((row) => String(row.detail))
    expect(plan).toContainEqual(expect.stringContaining("USING INDEX mentions_by_kind_value (kind=? AND value=?)"))
    expect(plan).toContainEqual("SEARCH t USING INTEGER PRIMARY KEY (rowid=?)")
    expect(plan.some((line) => line.startsWith("SCAN"))).toBe(false)
  } finally {
    database.close()
  }
})
