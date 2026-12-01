import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import type { CodeSource } from "../code/source.js"
import { exampleCodeRows, fakeCodeSource } from "../code/testing/index.js"
import type { CodeFile, CodeRecords, CodeStream } from "../domain/code.js"
import type { MessageStore } from "./message-store.js"
import { type CodeQueued, NEXT_QUEUED } from "./sqlite/code-queue.js"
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
    expect(sql("SELECT kind, to_type, to_id IS NOT NULL AS resolved FROM code_relations ORDER BY kind")).toEqual([
      { kind: "reverts", to_type: "code_revision", resolved: 1 },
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
    expect(sql("SELECT count(*) AS n FROM code_changes WHERE normalized_text LIKE '%form, again%closes%'")).toEqual([
      { n: 1 },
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

  it("**refuses a patch, a diff hunk or file contents at any depth**, whatever filter the adapter forgot", async () => {
    const { store, sql } = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await saveAll(store, source)
    const [change] = await listAll(source, "changes", "repo-1")
    const [comment] = await listAll(source, "comments", "repo-1")
    const before = sql("SELECT * FROM code_changes ORDER BY id")
    const author = (change as CodeRecords["changes"]).author
    const leaks: [CodeStream, object, RegExp][] = [
      ["changes", { ...change, patch: "@@ -1 +1 @@" }, /\$\.patch holds code/],
      ["changes", { ...change, author: { ...author, diff_hunk: "@@" } }, /\$\.author\.diff_hunk holds code/],
      ["comments", { ...comment, diffHunk: "@@ -3,4 +3,5 @@" }, /\$\.diffHunk holds code/],
    ]
    for (const [stream, record, at] of leaks)
      await expect(
        store.code.save(account, stream, "repo-1", [record as CodeRecords[CodeStream]], NOW),
      ).rejects.toMatchObject({ message: expect.stringMatching(at), details: { reason: "code.forbidden-field" } })
    expect(sql("SELECT * FROM code_changes ORDER BY id")).toEqual(before)
    expect(sql("SELECT count(*) AS n FROM code_comments WHERE body LIKE '%@@%'")).toEqual([{ n: 0 }])
  })

  it("fills the pointers of rows saved before what they name, within their own repository only", async () => {
    const { store, sql } = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await store.code.save(account, "repositories", null, await listAll(source, "repositories", null), NOW)
    const [, , , pr4] = await listAll(source, "changes", "repo-1")
    await store.code.save(account, "changes", "repo-1", [pr4 as CodeRecords["changes"]], NOW)
    await store.code.save(account, "relations", "repo-1", await listAll(source, "relations", "repo-1"), NOW)
    expect(sql("SELECT count(*) AS n FROM code_relations WHERE to_id IS NULL")).toEqual([{ n: 1 }])
    for (const stream of ["comments", "refs"] as const)
      await store.code.save(account, stream, "repo-1", await listAll(source, stream, "repo-1"), NOW)
    expect(sql("SELECT count(*) AS n FROM code_relations WHERE to_id IS NULL")).toEqual([{ n: 0 }])
    const forkComment = {
      externalId: "comment-fork",
      kind: "revision" as const,
      on: { type: "revision" as const, externalId: "c-base" },
      body: "The same sha in another repository.",
      createdAt: NOW,
    }
    await store.code.save(account, "comments", "repo-2", [forkComment], NOW)
    expect(sql("SELECT count(*) AS n FROM code_ref_heads WHERE revision_id IS NULL")).toEqual([{ n: 2 }])

    await saveAll(store, source)
    expect(sql("SELECT count(*) AS n FROM code_relations WHERE to_id IS NULL")).toEqual([{ n: 0 }])
    expect(sql("SELECT count(*) AS n FROM code_ref_heads WHERE revision_id IS NULL")).toEqual([{ n: 0 }])
    expect(sql("SELECT external_id, commentable_id IS NULL AS open FROM code_comments ORDER BY external_id")).toEqual([
      { external_id: "comment-1", open: 0 },
      { external_id: "comment-2", open: 0 },
      { external_id: "comment-3", open: 0 },
      { external_id: "comment-fork", open: 1 },
    ])
  })

  it("keeps a release made again for its tag, and finds a change by a provider id of digits", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const again = { externalId: "release-2", tagName: "v1.0", target: "c-squash", prerelease: false }
    await store.code.save(account, "releases", "repo-1", [again], NOW)
    expect(sql("SELECT external_id, tag_name, deleted_at FROM code_releases ORDER BY external_id")).toEqual([
      { external_id: "release-1", tag_name: "v1.0@release-1", deleted_at: NOW },
      { external_id: "release-2", tag_name: "v1.0", deleted_at: null },
    ])

    const numbered = { externalId: "98765", number: 5, title: "Synthetic", status: "open" as const, draft: false }
    await store.code.save(account, "changes", "repo-2", [{ ...numbered, createdAt: NOW, updatedAt: NOW }], NOW)
    expect((await store.code.change(account, "lib", "98765"))?.record.number).toBe(5)
    expect((await store.code.change(account, "lib", "#5"))?.record.externalId).toBe("98765")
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
    expect(plan).toContainEqual(
      expect.stringContaining("USING INDEX code_sync_queue_next (account_id=? AND priority<?)"),
    )
    expect(plan.join(" ")).not.toContain("TEMP B-TREE")

    for (let queued = first; queued?.task === "change"; queued = await store.code.nextQueued(account))
      await store.code.dropQueued(account, queued.id)
    const files = []
    for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
      files.push(queued.externalId)
      await store.code.dropQueued(account, queued.id)
    }
    expect(files).toEqual([
      "c-agent",
      "c-revert",
      "c-rebase-2",
      "c-rebase-1",
      "c-squash",
      "c-merge",
      "l-two",
      "c-login",
      "c-base",
      "c-root",
      "l-one",
    ])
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
      const queued = await store.code.nextQueued(account)
      if (queued?.id !== second.id) throw new Error("the same task waits")
      const answer = await source.part({ repository: queued.repository }, queued.externalId, queued.part ?? "files")
      await store.code.savePart(account, queued, answer.items, {}, NOW)
      await store.code.queue(account, queued.repository, { task: "change", externalId: queued.externalId }, NOW)
    }
    expect(sql("SELECT resets, part FROM code_sync_queue WHERE id = ?", second.id)).toEqual([
      { resets: 3, part: "reviews" },
    ])
    await expect(store.code.savePart(account, second, [], {}, NOW)).rejects.toThrow(/moved on/)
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

    await store.code.savePart(account, await task(), [{ path: "a.ts", status: "modified" }], { next: "2" }, NOW + 10)
    expect(files()).toEqual(["a.ts", "b.ts", "c.ts"])
    const second = await store.code.nextQueued(account)
    expect(second).toMatchObject({ externalId: "pr-2", part: "files", page: "2" })
    await store.code.savePart(account, second as CodeQueued, [{ path: "d.ts", status: "added" }], {}, NOW + 20)
    expect(files()).toEqual(["a.ts", "d.ts"])
    expect(sql("SELECT status FROM code_change_files WHERE path = 'a.ts'")).toEqual([{ status: "modified" }])

    await store.code.savePart(account, await task(), undefined, {}, NOW + 30)
    expect(files()).toEqual(["a.ts", "d.ts"])
    await store.code.savePart(account, await task(), [], { truncated: false }, NOW + 40)
    expect(files()).toEqual([])
    expect(sql("SELECT files_status FROM code_changes WHERE external_id = 'pr-2'")).toEqual([
      { files_status: "complete" },
    ])
  })

  it("stamps a change read in full only when no part of it was refused", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const readAll = async (refused?: string) => {
      let failed = false
      for (let queued = await store.code.nextQueued(account); queued?.task === "change"; ) {
        if (refused && queued.part === "revisions" && !failed) {
          failed = true
          await store.code.failQueued(account, queued.id, "the host timed out", NOW)
        } else await store.code.savePart(account, queued, queued.part === refused ? undefined : [], {}, NOW + 50)
        queued = await store.code.nextQueued(account)
      }
    }
    await store.code.queue(account, "repo-1", { task: "change", externalId: "pr-3" }, NOW)
    await readAll("files")
    expect(sql("SELECT read_at FROM code_changes WHERE external_id = 'pr-3'")).toEqual([{ read_at: null }])
    await store.code.queue(account, "repo-1", { task: "change", externalId: "pr-3" }, NOW)
    await readAll()
    expect(sql("SELECT read_at, reviews_read_at FROM code_changes WHERE external_id = 'pr-3'")).toEqual([
      { read_at: NOW + 50, reviews_read_at: NOW + 50 },
    ])
  })

  it("starts a stopped files read over, and refuses a page of a task that moved on", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const filesTask = async () => {
      for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
        if (queued.task === "files" && queued.externalId === "c-agent") return queued
        await store.code.dropQueued(account, queued.id)
      }
      throw new Error("c-agent's files task waits")
    }
    const first = await filesTask()
    await store.code.saveFiles(account, first, [{ path: "a.md", status: "added" }], { next: "2" }, NOW)
    await expect(store.code.saveFiles(account, first, [{ path: "a.md", status: "added" }], {}, NOW)).rejects.toThrow(
      /moved on/,
    )
    await store.code.dropQueued(account, (await filesTask()).id)
    await store.code.queue(account, "repo-1", { task: "files", externalId: "c-agent" }, NOW)
    await store.code.saveFiles(account, await filesTask(), [{ path: "b.md", status: "added" }], {}, NOW)
    expect(
      sql(
        "SELECT f.position, f.path FROM code_revision_files f JOIN code_revisions v ON v.id = f.revision_id " +
          "WHERE v.external_id = 'c-agent'",
      ),
    ).toEqual([{ position: 0, path: "b.md" }])
  })

  it("saves a revision's files page by page, and leaves files already read when the task comes again", async () => {
    const { store, sql } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const filesTask = async (revision = "c-agent") => {
      for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
        if (queued.task === "files" && queued.externalId === revision) return queued
        await store.code.dropQueued(account, queued.id)
      }
      throw new Error(`${revision}'s files task waits`)
    }
    expect(
      await store.code.saveFiles(account, await filesTask(), [{ path: "a.md", status: "added" }], { next: "2" }, NOW),
    ).toBe(1)
    await store.code.saveFiles(
      account,
      await filesTask(),
      [{ path: "b.md", status: "added" }],
      { truncated: true },
      NOW,
    )
    const stored = () =>
      sql(
        "SELECT f.position, f.path, v.files_status, v.files_queued FROM code_revision_files f " +
          "JOIN code_revisions v ON v.id = f.revision_id WHERE v.external_id = 'c-agent' ORDER BY f.position",
      )
    expect(stored()).toEqual([
      { position: 0, path: "a.md", files_status: "truncated", files_queued: 0 },
      { position: 1, path: "b.md", files_status: "truncated", files_queued: 0 },
    ])
    await store.code.queue(account, "repo-1", { task: "files", externalId: "c-agent" }, NOW)
    expect(await store.code.saveFiles(account, await filesTask(), [{ path: "c.md", status: "added" }], {}, NOW)).toBe(0)
    expect(stored().map((row) => row.path)).toEqual(["a.md", "b.md"])
    await store.code.queue(account, "repo-1", { task: "files", externalId: "c-base" }, NOW)
    const raw = { path: "x.ts", status: "added", blob_url: "https://example.test/x" } as CodeFile
    await expect(store.code.saveFiles(account, await filesTask("c-base"), [raw], {}, NOW)).rejects.toThrow(
      /blob_url is not a field/,
    )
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
    await store.code.markListed(account, "changes", "repo-1", ["pr-4"], started + 1)
    expect(sql("SELECT count(*) AS n FROM code_changes WHERE deleted_at IS NOT NULL")).toEqual([{ n: 0 }])
    await expect(store.code.markListed(account, "revisions", "repo-1", ["c-root"], started)).rejects.toThrow(
      /no deletion pass/,
    )

    await expect(store.code.markListed(account, "comments", "repo-1", [], started)).rejects.toThrow(/one kind/)
    await store.code.markListed(account, "comments", "repo-1", ["comment-1"], started, { kind: "conversation" })
    expect(
      await store.code.sweepUnlisted(account, "comments", "repo-1", started, started, { kind: "conversation" }),
    ).toBe(1)
    expect(sql("SELECT external_id FROM code_comments WHERE deleted_at IS NOT NULL")).toEqual([
      { external_id: "comment-2" },
    ])

    const other = { ...account, account: "other" }
    await store.code.save(
      other,
      "repositories",
      null,
      exampleCodeRows()
        .map((one) => one.repository)
        .slice(0, 1),
      NOW,
    )
    await store.code.sweepUnlisted(other, "repositories", null, started, started)
    expect((await store.code.repository(other, "repo-1"))?.status).toBe("inaccessible")
    expect((await store.code.repository(other, "repo-1"))?.deletedAt).toBeNull()
    expect(await store.code.count(account, "repositories", null)).toBe(2)
  })

  it("never moves a comment's seen time back when a part read in an earlier round resumes", async () => {
    const { store, sql } = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await saveAll(store, source)
    const [line] = await listAll(source, "comments", "repo-1")
    const task = await store.code.nextQueued(account)
    if (!task) throw new Error("a task waits")
    await store.code.markListed(account, "comments", "repo-1", ["comment-1"], NOW + 5000, { kind: "line" })
    await store.code.savePart(account, { ...task, part: "files" }, undefined, {}, NOW)
    await store.code.savePart(account, { ...task, part: "revisions" }, undefined, {}, NOW)
    await store.code.savePart(account, { ...task, part: "reviews" }, undefined, {}, NOW)
    await store.code.savePart(account, { ...task, part: "comments" }, [line as CodeRecords["comments"]], {}, NOW)
    expect(sql("SELECT seen_at FROM code_comments WHERE external_id = 'comment-1'")).toEqual([{ seen_at: NOW + 5000 }])
  })

  it("skips the queue of a repository that is not active, and keeps a relation the owner made", async () => {
    const { store, sql, path } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    await store.code.setStatus(account, "repo-1", "inaccessible", NOW)
    const seen = new Set<string>()
    for (let queued = await store.code.nextQueued(account); queued; queued = await store.code.nextQueued(account)) {
      seen.add(queued.repository)
      await store.code.dropQueued(account, queued.id)
    }
    expect([...seen]).toEqual(["repo-2"])

    const database = new DatabaseSync(path)
    database.prepare("UPDATE code_relations SET method = 'manual', confidence = 0.5 WHERE kind = 'reverts'").run()
    database.close()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    expect(sql("SELECT method, confidence FROM code_relations WHERE kind = 'reverts'")).toEqual([
      { method: "manual", confidence: 0.5 },
    ])
  })

  it("answers the readable repository of a name an unlisted one had, and refuses two readable ones", async () => {
    const { store } = await opened()
    await saveAll(store, fakeCodeSource({ repositories: exampleCodeRows() }))
    const [app] = exampleCodeRows().map((one) => one.repository)
    const again = { ...(app as CodeRecords["repositories"]), externalId: "repo-3" }
    await store.code.save(account, "repositories", null, [again], NOW)
    await expect(store.code.repository(account, "acme/app")).rejects.toThrow(/names 2 repositories/)
    await store.code.markListed(account, "repositories", null, ["repo-2", "repo-3"], NOW + 1)
    await store.code.sweepUnlisted(account, "repositories", null, NOW + 1, NOW + 1)
    expect((await store.code.repository(account, "acme/app"))?.record.externalId).toBe("repo-3")
    await expect(store.code.markListed(account, "changes", "repo-2", [], NOW, { kind: "line" })).rejects.toThrow(
      /only it/,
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
