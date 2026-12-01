import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import type { CodeSource } from "../code/source.js"
import { exampleCodeRows, fakeCodeSource } from "../code/testing/index.js"
import type { CodeRecords, CodeStream } from "../domain/code.js"
import type { MessageStore } from "./message-store.js"
import { NEXT_QUEUED } from "./sqlite/code-queue.js"
import { openStore } from "./store.js"

const account = { provider: "fake-code", account: "acme" }
const NOW = Date.UTC(2026, 0, 20)
const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const opened = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "code-store-")), "store.db")
  const store = await openStore({ path })
  stores.push(store)
  return {
    store,
    path,
    sql: (query: string, ...params: (string | number)[]) => {
      const database = new DatabaseSync(path, { readOnly: true })
      try {
        return database.prepare(query).all(...params) as Record<string, unknown>[]
      } finally {
        database.close()
      }
    },
  }
}

const listAll = async <S extends CodeStream>(source: CodeSource, stream: S, repository: string | null) => {
  const items: CodeRecords[S][] = []
  let page: string | undefined
  for (;;) {
    const answer = await source.changes(stream, { repository }, null, page)
    if ("reset" in answer) throw new Error("reset")
    items.push(...answer.items)
    if (!answer.hasMore) return items
    page = answer.nextCursor
  }
}

/** Every stream of the fake saved page by page, revisions walked from each ref's head. */
const saveAll = async (store: MessageStore, source: CodeSource, now = NOW) => {
  let changed = await store.code.save(account, "repositories", null, await listAll(source, "repositories", null), now)
  for (const { repository } of await source.scopes("refs")) {
    const refs = await listAll(source, "refs", repository)
    for (const ref of refs) {
      let page: string | undefined
      for (;;) {
        const answer = await source.walk({ repository }, ref.head, 0, page)
        changed += await store.code.save(account, "revisions", repository, answer.items, now)
        if (!answer.hasMore) break
        page = answer.nextCursor
      }
    }
    for (const stream of ["refs", "changes", "reviews", "comments", "releases", "relations"] as const)
      changed += await store.code.save(account, stream, repository, await listAll(source, stream, repository), now)
  }
  return changed
}

describe("store.code save", () => {
  it("stores every stream, resolves parents, heads, comment parents and relations, and saves nothing the second time", async () => {
    const { store, sql } = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    expect(await saveAll(store, source)).toBeGreaterThan(0)
    expect(await saveAll(store, source, NOW + 1000)).toBe(0)

    expect(sql("SELECT full_name, status FROM code_repositories ORDER BY full_name")).toEqual([
      { full_name: "acme/app", status: "active" },
      { full_name: "acme/lib", status: "active" },
    ])
    expect(sql("SELECT count(*) AS n FROM code_revision_parents WHERE parent_id IS NULL")).toEqual([{ n: 0 }])
    expect(
      sql(
        "SELECT p.parent_external_id AS parent FROM code_revision_parents p JOIN code_revisions r ON r.id = p.revision_id " +
          "WHERE r.external_id = 'c-merge' ORDER BY p.position",
      ),
    ).toEqual([{ parent: "c-base" }, { parent: "c-login" }])
    expect(sql("SELECT count(*) AS n FROM code_ref_heads WHERE revision_id IS NULL OR ended_at IS NOT NULL")).toEqual([
      { n: 0 },
    ])
    expect(sql("SELECT count(*) AS n FROM code_comments WHERE commentable_id IS NULL")).toEqual([{ n: 0 }])
    expect(sql("SELECT kind, to_type, to_id IS NOT NULL AS resolved FROM code_relations")).toEqual([
      { kind: "review-requested", to_type: "code_identity", resolved: 1 },
    ])
    expect(sql("SELECT kind, count(*) AS n FROM code_identities GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "signature", n: 1 },
      { kind: "user", n: 3 },
    ])
  })

  it("keeps a field a read leaves out, clears one it gives as null, and refuses a provider's raw field", async () => {
    const { store, sql } = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await saveAll(store, source)
    const [first] = await listAll(source, "changes", "repo-1")
    const { body: _, ...withoutBody } = first as CodeRecords["changes"]
    await store.code.save(account, "changes", "repo-1", [{ ...withoutBody, title: "Add the login form, again" }], NOW)
    expect(sql("SELECT title, body FROM code_changes WHERE external_id = 'pr-1'")).toEqual([
      { title: "Add the login form, again", body: "Closes #7" },
    ])
    await store.code.save(account, "changes", "repo-1", [{ ...withoutBody, body: null }], NOW)
    expect(sql("SELECT body FROM code_changes WHERE external_id = 'pr-1'")).toEqual([{ body: null }])

    const raw = { ...(first as CodeRecords["changes"]), node_id: "PR_1" } as CodeRecords["changes"]
    await expect(store.code.save(account, "changes", "repo-1", [raw], NOW)).rejects.toThrow(/node_id is not a field/)
    const leaked = {
      ...(first as CodeRecords["changes"]),
      author: { login: "ana", user: {} },
    } as CodeRecords["changes"]
    await expect(store.code.save(account, "changes", "repo-1", [leaked], NOW)).rejects.toThrow(/author\.user/)
  })
})

describe("store.code queue", () => {
  it("reads changes before files, files newest first, across repositories, through code_sync_queue_next", async () => {
    const { store, path } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const first = await store.code.nextQueued(account)
    expect(first).toMatchObject({ repository: "repo-1", task: "change", externalId: "pr-1", part: "files" })

    const database = new DatabaseSync(path, { readOnly: true })
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${NEXT_QUEUED}`)
      .all(1)
      .map((row) => String(row.detail))
    database.close()
    expect(plan).toContainEqual(expect.stringContaining("USING INDEX code_sync_queue_next (account_id=?)"))
    expect(plan.join(" ")).not.toContain("TEMP B-TREE")

    for (let queued = first; queued?.task === "change"; queued = await store.code.nextQueued(account))
      await store.code.dropQueued(account, queued.id)
    const files = []
    for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
      files.push(queued.externalId)
      await store.code.dropQueued(account, queued.id)
    }
    expect(files[0]).toBe("c-agent")
    expect(files.at(-1)).toMatch(/^(c-root|l-one)$/)
  })

  it("gives a task up at its third failure, and starts a change read again at most three times", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const first = await store.code.nextQueued(account)
    if (!first) throw new Error("a task waits")
    for (const attempt of [1, 2, 3]) await store.code.failQueued(account, first.id, `read failed ${attempt}`, NOW)
    expect((await store.code.nextQueued(account))?.id).not.toBe(first.id)
    expect(sql("SELECT attempts, error, given_up_at FROM code_sync_queue WHERE id = ?", first.id)).toEqual([
      { attempts: 3, error: "read failed 3", given_up_at: NOW },
    ])

    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    const second = await store.code.nextQueued(account)
    if (!second) throw new Error("a task waits")
    for (let reset = 0; reset < 5; reset += 1) {
      const answer = await source.part({ repository: second.repository }, second.externalId, "files")
      await store.code.savePart(account, second, answer.items, {}, NOW)
      await store.code.queue(account, second.repository, { task: "change", externalId: second.externalId }, NOW)
    }
    expect(sql("SELECT resets, part FROM code_sync_queue WHERE id = ?", second.id)).toEqual([
      { resets: 3, part: "revisions" },
    ])
  })
})

describe("store.code savePart", () => {
  it("keeps the old list through a stop between pages, removes what the last page left out, and keeps it on a refused read", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const files = () =>
      sql(
        "SELECT f.path FROM code_change_files f JOIN code_changes c ON c.id = f.change_id WHERE c.external_id = 'pr-2' " +
          "ORDER BY f.position",
      ).map((row) => row.path)
    const task = async () => {
      await store.code.queue(account, "repo-1", { task: "change", externalId: "pr-2" }, NOW)
      for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
        if (queued.externalId === "pr-2" && queued.part === "files") return queued
        await store.code.dropQueued(account, queued.id)
      }
      throw new Error("pr-2's task waits")
    }
    const old = [
      { path: "a.ts", status: "added" as const },
      { path: "b.ts", status: "added" as const },
      { path: "c.ts", status: "added" as const },
    ]
    await store.code.savePart(account, await task(), old, {}, NOW)
    expect(files()).toEqual(["a.ts", "b.ts", "c.ts"])

    let queued = await task()
    await store.code.savePart(account, queued, [{ path: "a.ts", status: "modified" }], { next: "2" }, NOW + 10)
    expect(files()).toEqual(["a.ts", "b.ts", "c.ts"])
    queued = { ...queued, page: "2" }
    await store.code.savePart(account, queued, [{ path: "d.ts", status: "added" }], {}, NOW + 20)
    expect(files()).toEqual(["a.ts", "d.ts"])

    await store.code.savePart(account, await task(), undefined, {}, NOW + 30)
    expect(files()).toEqual(["a.ts", "d.ts"])
    await store.code.savePart(account, await task(), [], { truncated: false }, NOW + 40)
    expect(files()).toEqual([])
    expect(sql("SELECT files_status FROM code_changes WHERE external_id = 'pr-2'")).toEqual([
      { files_status: "complete" },
    ])
  })
})

describe("store.code passes and lookups", () => {
  it("marks deleted only the unlisted rows of the repository the pass read, and counts them on a dry run", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const started = NOW + 1000
    await store.code.markListed(account, "changes", "repo-1", ["pr-1", "pr-2", "pr-3"], started)
    expect(await store.code.sweepUnlisted(account, "changes", "repo-1", started, started, { dryRun: true })).toBe(1)
    expect(await store.code.sweepUnlisted(account, "changes", "repo-1", started, started)).toBe(1)
    expect(sql("SELECT external_id FROM code_changes WHERE deleted_at IS NOT NULL")).toEqual([{ external_id: "pr-4" }])
    expect(await store.code.count(account, "changes", "repo-2")).toBe(1)
    await expect(store.code.markListed(account, "revisions", "repo-1", ["c-root"], started)).rejects.toThrow(
      /no deletion pass/,
    )
  })

  it("finds a repository by id, full name or a name alone, a revision by prefix, and a change by number", async () => {
    const { store } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    expect((await store.code.repository(account, "ACME/App"))?.record.externalId).toBe("repo-1")
    expect((await store.code.repository(account, "lib"))?.record.externalId).toBe("repo-2")
    expect((await store.code.repository(account, "repo-2"))?.record.fullName).toBe("acme/lib")
    expect((await store.code.change(account, "app", "#2"))?.record.mergeRevision).toBe("c-squash")
    expect((await store.code.change(account, "app", "pr-4"))?.record.sourceRepository).toBe("repo-fork-9")
    expect(await store.code.change(account, "lib", "#2")).toBeUndefined()
    expect((await store.code.revision(account, "app", "c-merge"))?.record.parents).toEqual(["c-base", "c-login"])

    const sha = (n: number) => `a1b2c3d${n}`.padEnd(40, "0")
    const revision = (externalId: string) => ({ externalId, committedAt: NOW, title: "Synthetic", parents: [] })
    await store.code.save(account, "revisions", "repo-2", [revision(sha(1)), revision(sha(2))], NOW)
    expect((await store.code.revision(account, "lib", "a1b2c3d1"))?.record.externalId).toBe(sha(1))
    await expect(store.code.revision(account, "lib", "a1b2c3d")).rejects.toThrow(/more than one revision/)

    await store.code.setStatus(account, "repo-2", "inaccessible", NOW)
    expect((await store.code.repository(account, "lib"))?.status).toBe("inaccessible")
  })
})
