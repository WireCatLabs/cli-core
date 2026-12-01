import { describe, expect, it } from "vitest"
import {
  CODE_STREAMS,
  type CodeStream,
  codeRecordId,
  forbiddenCodeField,
  withoutForbiddenCodeFields,
} from "../../domain/code.js"
import type { CodeSource } from "../source.js"
import {
  type CodeSourceFixture,
  codeSourceContract,
  exampleCodeRows,
  type FakeCodeRepository,
  fakeCodeSource,
} from "./index.js"

const rowsOf = (repository: FakeCodeRepository, stream: CodeStream): object[] => {
  if (stream === "changes") return repository.changes.map((one) => one.change)
  if (stream === "reviews") return repository.changes.flatMap((one) => one.reviews)
  if (stream === "comments") return [...repository.changes.flatMap((one) => one.comments), ...repository.comments]
  return repository[stream as "refs" | "revisions" | "releases" | "relations"]
}

/** The fake over the example rows, with every fault the contract can inject. */
const fixture = (wrap: (source: CodeSource) => CodeSource = (source) => source): CodeSourceFixture => {
  const repositories = exampleCodeRows()
  const fake = fakeCodeSource({ repositories, self: "user-ana" })
  const held = Object.fromEntries(
    CODE_STREAMS.map((stream) => [
      stream,
      stream === "repositories"
        ? { "": repositories.map((one) => one.repository.externalId) }
        : Object.fromEntries(
            repositories.map((one) => [
              one.repository.externalId,
              rowsOf(one, stream).map((row) => codeRecordId(stream, row)),
            ]),
          ),
    ]),
  )
  return {
    source: wrap(fake),
    held,
    deadCursor: { stream: "changes", scope: { repository: "repo-1" }, cursor: "not a time" },
    faults: {
      skewed: (ms) => wrap(fake.skewed(ms)),
      change: () => {
        const row = { stream: "changes" as const, scope: { repository: "repo-1" }, id: "pr-2" }
        fake.touch(row)
        return row
      },
      remove: () => {
        const row = { stream: "comments" as const, scope: { repository: "repo-1" }, id: "comment-3" }
        fake.remove(row)
        return row
      },
      cap: () => {
        fake.cap("repo-1", "pr-2", "files", 2)
        return { scope: { repository: "repo-1" }, change: "pr-2", part: "files" }
      },
      denyPart: () => {
        fake.denyPart("reviews")
        return { scope: { repository: "repo-1" }, change: "pr-1", part: "reviews" }
      },
      deny: () => {
        fake.deny("repo-2")
        return { repository: "repo-2", head: "l-two", change: "pr-10" }
      },
    },
  }
}

describe("fake code source", () => {
  for (const c of codeSourceContract(() => fixture())) it(c.name, c.run)
})

const failing = (wrap: (source: CodeSource) => CodeSource, name: RegExp) =>
  codeSourceContract(() => fixture(wrap)).find((one) => name.test(one.name))

describe("the code source contract fails a source that", () => {
  it("leaks a change file's patch, however deep the source hides it", async () => {
    const leaking = (source: CodeSource): CodeSource => ({
      ...source,
      async part(scope, change, part, page, context) {
        const answer = await source.part(scope, change, part, page, context)
        if (part !== "files" || !answer.items) return answer
        const items = answer.items.map((file) => ({ ...file, stats: { patch: "@@ -1 +1 @@" } }))
        return { ...answer, items } as typeof answer
      },
    })
    await expect(failing(leaking, /^part:/)?.run()).rejects.toThrow(/\.stats\.patch is a field the code domain never/)
  })

  it("drops a page of a list and still pages consistently", async () => {
    const dropping = (source: CodeSource): CodeSource => ({
      ...source,
      async changes(stream, scope, cursor, page, context) {
        const answer = await source.changes(stream, scope, cursor, page, context)
        if (page !== undefined || "reset" in answer || !answer.hasMore) return answer
        return source.changes(stream, scope, cursor, answer.nextCursor, context)
      },
    })
    await expect(failing(dropping, /every row the fixture holds/)?.run()).rejects.toThrow(/every row/)
  })

  it("answers a refused part with an empty list, which would clear the stored one", async () => {
    const emptying = (source: CodeSource): CodeSource => ({
      ...source,
      async part(scope, change, part, page, context) {
        const answer = await source.part(scope, change, part, page, context)
        return { ...answer, items: answer.items ?? [] }
      },
    })
    await expect(failing(emptying, /calls gap and leaves the list absent/)?.run()).rejects.toThrow(/gives no list/)
  })
})

describe("the code source contract fails a source that answers a lost repository", () => {
  it("with an empty id list and no gap, which a deletion pass reads as every row gone", async () => {
    const silent = (source: CodeSource): CodeSource => ({
      ...source,
      async ids(stream, scope, page) {
        return source.ids(stream, scope, page)
      },
    })
    await expect(failing(silent, /repository the sign-in lost/)?.run()).rejects.toThrow(
      /ids of repo-2: a lost repository calls gap/,
    )
  })
})

describe("the code source contract fails a source that passes a provider's raw field on", () => {
  it("such as node_id beside the domain's nodeId", async () => {
    const raw = (source: CodeSource): CodeSource => ({
      ...source,
      async changes(stream, scope, cursor, page, context) {
        const answer = await source.changes(stream, scope, cursor, page, context)
        if (stream !== "changes" || "reset" in answer) return answer
        return { ...answer, items: answer.items.map((one) => ({ ...one, node_id: "PR_1" })) }
      },
    })
    await expect(failing(raw, /^changes: every stream/)?.run()).rejects.toThrow(/node_id is not a field/)
  })
})

describe("forbiddenCodeField", () => {
  it("finds a patch, a diff hunk, a diff or contents at any depth, and passes the domain's own fields", () => {
    expect(forbiddenCodeField({ files: [{ path: "a", diff: "@@" }] })).toBe("$.files[0].diff")
    expect(forbiddenCodeField({ comment: { diffHunk: "@@" } })).toBe("$.comment.diffHunk")
    expect(forbiddenCodeField({ content: "x" })).toBe("$.content")
    expect(forbiddenCodeField(exampleCodeRows())).toBeUndefined()
    expect(withoutForbiddenCodeFields({ path: "a", patch: "@@", diff_url: "u", stats: { diff_hunk: "@@" } })).toEqual({
      path: "a",
      diff_url: "u",
      stats: {},
    })
  })
})

describe("fake code source strictness", () => {
  it("refuses revisions by changes, a repository it does not hold and a page it did not give", async () => {
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await expect(source.changes("revisions", { repository: "repo-1" }, null)).rejects.toThrow(/read by walk/)
    await expect(source.changes("changes", { repository: "repo-9" }, null)).rejects.toThrow(/no repository repo-9/)
    await expect(source.changes("changes", { repository: null }, null)).rejects.toThrow(/one repository at a time/)
    await expect(source.changes("changes", { repository: "repo-1" }, null, "x")).rejects.toThrow(/not a page/)
    await expect(source.changes("changes", { repository: "repo-1" }, null, "2")).rejects.toThrow(/not a page/)
    await expect(source.part({ repository: "repo-1" }, "pr-2", "files", "2@5")).rejects.toThrow(/not a page/)
    await expect(source.walk({ repository: "repo-1" }, "c-gone", 0)).rejects.toThrow(/no revision c-gone/)
  })
})
