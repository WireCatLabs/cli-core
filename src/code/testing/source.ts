import { CliError } from "@wirecat/cli-base"
import {
  CODE_STREAMS,
  type CodeChange,
  type CodeChangeRevision,
  type CodeComment,
  type CodeFile,
  type CodeGivenParts,
  type CodePart,
  type CodePartRecords,
  type CodeRecords,
  type CodeRef,
  type CodeRelation,
  type CodeRelease,
  type CodeRepository,
  type CodeReview,
  type CodeRevision,
  type CodeStream,
  codeRecordId,
  codeRecordTime,
} from "../../domain/code.js"
import type {
  CodeCallContext,
  CodeChanges,
  CodeIdPage,
  CodeListPage,
  CodePage,
  CodeScope,
  CodeSource,
  CodeSourceTraits,
} from "../source.js"

const OVERLAP_MS = 10 * 60_000

export interface FakeCodeChange {
  change: CodeChange
  files: CodeFile[]
  revisions: CodeChangeRevision[]
  reviews: CodeReview[]
  comments: CodeComment[]
}

export interface FakeCodeRepository {
  repository: CodeRepository
  refs: CodeRef[]
  revisions: (CodeRevision & { files?: CodeFile[] })[]
  changes: FakeCodeChange[]
  /** Comments on revisions and releases; a change's comments are its own. */
  comments: CodeComment[]
  releases: CodeRelease[]
  relations: CodeRelation[]
}

export interface FakeCodeSourceOptions {
  repositories: FakeCodeRepository[]
  /** The host's own clock, which stamps what changed; this computer's is `skew` off it. */
  clock?: () => number
  skew?: number
  /** Rows on one page. */
  pageSize?: number
  provider?: string
  self?: string
  /** Each change's parts come with its card, as GitHub's GraphQL nests them; a capped or refused part is left out. */
  partsWithCards?: boolean
  revisionFiles?: CodeSourceTraits["revisionFiles"]
}

/** A row on the host's side, for a fault to name. */
export interface FakeCodeRow {
  stream: CodeStream
  scope: CodeScope
  id: string
}

export interface FakeCodeSource extends CodeSource {
  /** Changes one row: it is listed by the next read of changes. */
  touch(row: FakeCodeRow): void
  /** Deletes one row outright, as only an id pass finds. */
  remove(row: FakeCodeRow): void
  /** Cuts a change's part at `cap` rows, as GitHub stops at 3,000 files: the last page says so through `truncated`. */
  cap(repository: string, change: string, part: CodePart, cap: number): void
  /** Refuses one part of every change, as a 403 on a scope the token lacks. */
  denyPart(part: CodePart): void
  /** Refuses one repository, as GitHub answers 404 for one the token no longer reaches. */
  deny(repository: string): void
  /** A review given on a change that moves no `updatedAt` of the change, nor shows up as new anywhere else. */
  review(repository: string, review: CodeReview): void
  /** The host no longer has one revision: a walk or a files read from it answers 404. */
  gc(repository: string, revision: string): void
  /** Deletes `row` right after the `page`-th page of its stream's ids (from 0) is read: an offset pass skips a row. */
  removeDuring(row: FakeCodeRow, page: number): void
  /**
   * Points a ref at `head`, making it a branch when the host has no such ref, and adds `revisions` the host lacks: a
   * push, a force-push or a new branch alike. Revisions the ref no longer reaches stay on the host, as on GitHub.
   */
  forcePush(repository: string, ref: string, head: string, revisions?: (CodeRevision & { files?: CodeFile[] })[]): void
  /** Deletes a ref; its revisions stay on the host. */
  deleteRef(repository: string, ref: string): void
  /** The same host, read from a computer whose clock is `ms` off. */
  skewed(ms: number): FakeCodeSource
}

/**
 * A code host in memory, read the way a REST host is: changes by the host's modified time from the cursor less an
 * overlap, pages by offset, deletions only by their absence from `ids()`. It refuses what a host refuses: a stream it
 * does not name, a repository it does not hold, a scope of the wrong kind, a page it did not give.
 */
export const fakeCodeSource = (options: FakeCodeSourceOptions): FakeCodeSource => {
  let tick = 0
  const clock = options.clock ?? (() => Date.UTC(2026, 0, 20) + tick++ * 1000)
  const size = options.pageSize ?? 2
  const repositories = options.repositories
  const modified = new Map<string, number>()
  const keyOf = (stream: CodeStream, repository: string | null, id: string) => `${stream}\u0000${repository}\u0000${id}`
  const caps = new Map<string, number>()
  const deniedParts = new Set<CodePart>()
  const denied = new Set<string>()
  const removals: { row: FakeCodeRow; page: number }[] = []

  const holding = (repository: string) => {
    const found = repositories.find((one) => one.repository.externalId === repository)
    if (!found) throw new CliError("not_found", `the fake code host has no repository ${repository}`)
    return found
  }
  /** The repository a call of a stream reads: none for `repositories`, one held and not denied for the others. */
  const readable = (stream: CodeStream, scope: CodeScope, context: CodeCallContext | undefined) => {
    if (stream === "repositories") {
      if (scope.repository !== null) throw new CliError("validation_error", "repositories are read from the account")
      return undefined
    }
    if (scope.repository === null) throw new CliError("validation_error", `${stream} are read one repository at a time`)
    const found = holding(scope.repository)
    if (denied.has(scope.repository)) {
      context?.gap({ stream, scope, message: `repository ${scope.repository} is not found` })
      return null
    }
    return found
  }
  const rowsOf = (stream: CodeStream, scope: CodeScope, context?: CodeCallContext): CodeRecords[CodeStream][] => {
    const repository = readable(stream, scope, context)
    if (repository === null) return []
    if (repository === undefined)
      return repositories.filter((one) => !denied.has(one.repository.externalId)).map((one) => one.repository)
    if (stream === "changes") return repository.changes.map((one) => one.change)
    if (stream === "reviews") return repository.changes.flatMap((one) => one.reviews)
    if (stream === "comments") return [...repository.changes.flatMap((one) => one.comments), ...repository.comments]
    return repository[stream as "refs" | "revisions" | "releases" | "relations"]
  }
  const modifiedAt = (stream: CodeStream, scope: CodeScope, record: object) =>
    modified.get(keyOf(stream, scope.repository, codeRecordId(stream, record))) ?? codeRecordTime(record) ?? 0
  /** A page token: `<offset>`, or `<offset>@<time>` for changes, whose round keeps the time its first page read. */
  const offsetOf = (page: string | undefined, label: string, timed = false) => {
    if (page === undefined) return { offset: 0, at: undefined }
    const match = (timed ? /^([1-9]\d*)@(\d+)$/ : /^([1-9]\d*)$/).exec(page)
    if (!match) throw new CliError("validation_error", `not a page of the fake code host's ${label}: ${page}`)
    return { offset: Number(match[1]), at: match[2] === undefined ? undefined : Number(match[2]) }
  }
  const pageOf = <T>(all: readonly T[], offset: number, suffix = ""): CodePage<T> => {
    const items = all.slice(offset, offset + size).map((one) => structuredClone(one))
    const next = offset + size
    return next < all.length ? { items, hasMore: true, nextCursor: `${next}${suffix}` } : { items, hasMore: false }
  }
  const named = (stream: CodeStream) => {
    if (!(CODE_STREAMS as readonly string[]).includes(stream))
      throw new CliError("validation_error", `the fake code host has no stream ${stream}`)
  }
  const changeOf = (repository: FakeCodeRepository, change: string) => {
    const found = repository.changes.find((one) => one.change.externalId === change)
    if (!found) throw new CliError("not_found", `the fake code host has no change ${change}`)
    return found
  }

  const withParts = (scope: CodeScope, card: CodeChange): CodeChange => {
    const found = changeOf(holding(scope.repository ?? ""), card.externalId)
    const parts: Partial<Record<CodePart, unknown[]>> = {}
    for (const part of ["files", "revisions", "reviews", "comments"] as const) {
      const capped = caps.has(`${scope.repository}\u0000${card.externalId}\u0000${part}`)
      if (!capped && !deniedParts.has(part)) parts[part] = structuredClone(found[part])
    }
    return { ...card, parts: parts as CodeGivenParts }
  }

  const removeRow = ({ stream, scope, id }: FakeCodeRow) => {
    if (stream === "repositories") {
      const at = repositories.findIndex((one) => one.repository.externalId === id)
      if (at < 0) throw new Error(`the fake code host has no repository ${id}`)
      repositories.splice(at, 1)
      return
    }
    const repository = holding(scope.repository ?? "")
    const lists: object[][] =
      stream === "changes"
        ? [repository.changes]
        : stream === "reviews"
          ? repository.changes.map((one) => one.reviews)
          : stream === "comments"
            ? [...repository.changes.map((one) => one.comments), repository.comments]
            : [repository[stream as "refs" | "revisions" | "releases" | "relations"]]
    for (const list of lists) {
      const at = list.findIndex(
        (one) => codeRecordId(stream, stream === "changes" ? (one as FakeCodeChange).change : one) === id,
      )
      if (at >= 0) {
        list.splice(at, 1)
        return
      }
    }
    throw new Error(`the fake code host has no ${stream} ${id}`)
  }

  const make = (skew: number): FakeCodeSource => ({
    provider: options.provider ?? "fake-code",
    traits: {
      streams: CODE_STREAMS,
      vcs: "git",
      graph: true,
      ...(options.revisionFiles ? { revisionFiles: options.revisionFiles } : {}),
    },
    ...(options.self === undefined ? {} : { self: async () => options.self as string }),
    async scopes(stream) {
      named(stream)
      if (stream === "repositories") return [{ repository: null }]
      return repositories.map((one) => ({ repository: one.repository.externalId }))
    },
    async changes<S extends CodeStream>(
      stream: S,
      scope: CodeScope,
      cursor: string | null,
      page?: string,
      context?: CodeCallContext,
    ): Promise<CodeChanges<CodeRecords[S]>> {
      named(stream)
      if (stream === "revisions") throw new CliError("validation_error", "revisions are read by walk, not changes")
      const since = cursor === null ? null : Date.parse(cursor)
      if (since !== null && Number.isNaN(since)) return { reset: true }
      const { offset, at } = offsetOf(page, stream, true)
      const round = at ?? clock() + skew
      const listed = rowsOf(stream, scope, context)
        .map((record) => ({ record, at: modifiedAt(stream, scope, record) }))
        .filter((one) => since === null || one.at >= since - OVERLAP_MS)
        .sort((a, b) => a.at - b.at || codeRecordId(stream, a.record).localeCompare(codeRecordId(stream, b.record)))
        .map((one) => one.record as CodeRecords[S])
      const paged = pageOf(listed, offset, `@${round}`)
      const answer =
        stream === "changes" && options.partsWithCards
          ? { ...paged, items: paged.items.map((one) => withParts(scope, one as CodeChange) as CodeRecords[S]) }
          : paged
      return answer.hasMore ? answer : { ...answer, cursor: new Date(round).toISOString() }
    },
    async walk(scope, from, since, page, context) {
      const repository = readable("revisions", scope, context)
      if (!repository) return { items: [], hasMore: false }
      const byId = new Map(repository.revisions.map((one) => [one.externalId, one]))
      if (!byId.has(from)) throw new CliError("not_found", `the fake code host has no revision ${from}`)
      const reached = new Map<string, CodeRevision>()
      const waiting = [from]
      for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
        const revision = byId.get(id)
        if (!revision || reached.has(id) || revision.committedAt < since) continue
        const { files: _, ...card } = revision
        reached.set(id, card)
        waiting.push(...revision.parents)
      }
      const listed = [...reached.values()].sort(
        (a, b) => b.committedAt - a.committedAt || a.externalId.localeCompare(b.externalId),
      )
      return pageOf(listed, offsetOf(page, "walk").offset)
    },
    async files(scope, revision, page, context) {
      const repository = readable("revisions", scope, context)
      if (!repository) return { items: [], hasMore: false }
      const found = repository.revisions.find((one) => one.externalId === revision)
      if (!found) throw new CliError("not_found", `the fake code host has no revision ${revision}`)
      return pageOf(found.files ?? [], offsetOf(page, "files").offset)
    },
    async part<P extends CodePart>(
      scope: CodeScope,
      change: string,
      part: P,
      page?: string,
      context?: CodeCallContext,
    ): Promise<CodeListPage<CodePartRecords[P]>> {
      const repository = readable("changes", scope, context)
      if (!repository) return { hasMore: false }
      const found = changeOf(repository, change)
      if (deniedParts.has(part)) {
        context?.gap({ stream: "changes", scope, part, message: `the sign-in cannot read a change's ${part}` })
        return { hasMore: false }
      }
      const cap = caps.get(`${scope.repository}\u0000${change}\u0000${part}`)
      const all = found[part] as CodePartRecords[P][]
      const answer = pageOf(cap === undefined ? all : all.slice(0, cap), offsetOf(page, part).offset)
      if (!answer.hasMore && cap !== undefined && all.length > cap)
        context?.truncated({ scope, record: change, part, cap })
      return answer
    },
    async ids(stream, scope, page, context): Promise<CodeIdPage> {
      named(stream)
      const all = rowsOf(stream, scope, context).map((record) => codeRecordId(stream, record))
      const { offset } = offsetOf(page, `${stream} ids`)
      const { items, hasMore, nextCursor } = pageOf(all, offset)
      for (const removal of removals.filter(
        (one) =>
          one.row.stream === stream &&
          one.row.scope.repository === scope.repository &&
          one.page === Math.floor(offset / size),
      )) {
        removals.splice(removals.indexOf(removal), 1)
        removeRow(removal.row)
      }
      return hasMore ? { items, hasMore, nextCursor } : { items, hasMore }
    },
    async exists(stream, scope, id) {
      // An unreadable repository says nothing about its rows: false here would read as a deletion.
      if (scope.repository !== null && denied.has(scope.repository))
        throw new CliError("not_found", `the fake code host has no repository ${scope.repository}`)
      return rowsOf(stream, scope).some((record) => codeRecordId(stream, record) === id)
    },
    touch({ stream, scope, id }) {
      const record = rowsOf(stream, scope).find((one) => codeRecordId(stream, one) === id)
      if (!record) throw new Error(`the fake code host has no ${stream} ${id}`)
      const at = clock()
      modified.set(keyOf(stream, scope.repository, id), at)
      if ("updatedAt" in record) Object.assign(record, { updatedAt: at })
    },
    remove: (row) => removeRow(row),
    cap(repository, change, part, cap) {
      changeOf(holding(repository), change)
      caps.set(`${repository}\u0000${change}\u0000${part}`, cap)
    },
    denyPart(part) {
      deniedParts.add(part)
    },
    deny(repository) {
      holding(repository)
      denied.add(repository)
    },
    review(repository, review) {
      const change = changeOf(holding(repository), review.change)
      change.reviews.push(structuredClone(review))
      modified.set(keyOf("reviews", repository, review.externalId), change.change.updatedAt)
    },
    gc(repository, revision) {
      const held = holding(repository)
      const at = held.revisions.findIndex((one) => one.externalId === revision)
      if (at < 0) throw new Error(`the fake code host has no revision ${revision}`)
      held.revisions.splice(at, 1)
    },
    removeDuring(row, page) {
      removals.push({ row, page })
    },
    forcePush(repository, ref, head, revisions = []) {
      const held = holding(repository)
      for (const revision of revisions)
        if (!held.revisions.some((one) => one.externalId === revision.externalId))
          held.revisions.push(structuredClone(revision))
      if (!held.revisions.some((one) => one.externalId === head))
        throw new Error(`the fake code host has no revision ${head}`)
      const found = held.refs.find((one) => one.externalId === ref)
      if (found) found.head = head
      else held.refs.push({ externalId: ref, kind: "branch", name: ref.replace(/^branch:/, ""), head })
      modified.set(keyOf("refs", repository, ref), clock())
    },
    deleteRef(repository, ref) {
      removeRow({ stream: "refs", scope: { repository }, id: ref })
    },
    skewed: (ms) => make(ms),
  })
  return make(options.skew ?? 0)
}

const day = (date: number, hour = 9) => Date.UTC(2026, 0, date, hour)
const person = (login: string): { externalId: string; kind: "user"; login: string; name: string } => ({
  externalId: `user-${login}`,
  kind: "user",
  login,
  name: `Synthetic ${login}`,
})
const signature = (login: string) => ({
  kind: "signature" as const,
  name: `Synthetic ${login}`,
  email: `${login}@example.com`,
})
const commit = (
  externalId: string,
  committedAt: number,
  parents: string[],
  title: string,
  extra: Partial<CodeRevision> & { files?: CodeFile[] } = {},
): CodeRevision & { files?: CodeFile[] } => ({
  externalId,
  author: signature("ana"),
  authoredAt: committedAt,
  committer: signature("ana"),
  committedAt,
  title,
  parents,
  files: [{ path: "src/app.ts", status: "modified", additions: 3, deletions: 1 }],
  ...extra,
})

/**
 * Two synthetic repositories with what a code sync must get right: a merge, a squash merge, a rebase merge, a branch
 * committed before a cursor and merged after it, a merge whose first parent is known and whose second branch is not,
 * a revert, a fork's change, a line comment, a review with no comment, a review after the merge, a release and an
 * agent's commit.
 */
export const exampleCodeRows = (): FakeCodeRepository[] => [
  {
    repository: {
      externalId: "repo-1",
      host: "github.com",
      fullName: "acme/app",
      vcs: "git",
      defaultRef: "main",
      visibility: "private",
      archived: false,
      description: "A synthetic application",
      createdAt: day(1),
      updatedAt: day(14),
    },
    refs: [
      { externalId: "branch:main", kind: "branch", name: "main", head: "c-agent" },
      { externalId: "tag:v1.0", kind: "tag", name: "v1.0", head: "c-squash" },
    ],
    revisions: [
      commit("c-root", day(1), [], "Start the app", {
        files: [{ path: "src/app.ts", status: "added", additions: 10, deletions: 0 }],
      }),
      commit("c-base", day(2), ["c-root"], "Add the config"),
      commit("c-login", day(5), ["c-base"], "Add the login form"),
      commit("c-merge", day(10), ["c-base", "c-login"], "Merge pull request #1 from acme/login"),
      commit("c-squash", day(11), ["c-merge"], "Fix the cache (#2)"),
      commit("c-rebase-1", day(12), ["c-squash"], "Split the parser"),
      commit("c-rebase-2", day(12, 10), ["c-rebase-1"], "Name the parser's errors"),
      commit("c-revert", day(13), ["c-rebase-2"], 'Revert "Fix the cache (#2)"', {
        body: "This reverts commit c-squash.",
      }),
      commit("c-agent", day(14), ["c-revert"], "Explain the cache in the docs", {
        body: "Co-Authored-By: Claude <noreply@anthropic.com>",
        files: [{ path: "docs/cache.md", status: "added", additions: 20, deletions: 0 }],
      }),
    ],
    changes: [
      {
        change: {
          externalId: "pr-1",
          number: 1,
          title: "Add the login form",
          body: "Closes #7",
          status: "merged",
          draft: false,
          author: person("ana"),
          sourceRef: "login",
          sourceRevision: "c-login",
          targetRef: "main",
          targetRevision: "c-base",
          mergeRevision: "c-merge",
          createdAt: day(5),
          updatedAt: day(10),
          mergedAt: day(10),
          closedAt: day(10),
          filesCount: 1,
          revisionsCount: 1,
        },
        files: [{ path: "src/login.ts", status: "added", additions: 30, deletions: 0 }],
        revisions: [{ revision: "c-login", position: 0 }],
        reviews: [
          { externalId: "review-1", change: "pr-1", status: "approved", author: person("ben"), submittedAt: day(9) },
        ],
        comments: [
          {
            externalId: "comment-1",
            kind: "line",
            on: { type: "change", externalId: "pr-1" },
            author: person("ben"),
            body: "Name this field after the form.",
            path: "src/login.ts",
            side: "right",
            line: 12,
            revision: "c-login",
            createdAt: day(9),
          },
        ],
      },
      {
        change: {
          externalId: "pr-2",
          number: 2,
          title: "Fix the cache",
          status: "merged",
          draft: false,
          author: person("ana"),
          sourceRef: "cache",
          targetRef: "main",
          mergeRevision: "c-squash",
          createdAt: day(10),
          updatedAt: day(11),
          mergedAt: day(11),
          closedAt: day(11),
        },
        files: [
          { path: "src/cache.ts", status: "modified", additions: 4, deletions: 2 },
          { path: "src/cache.test.ts", status: "modified", additions: 8, deletions: 0 },
          { path: "src/old-cache.ts", oldPath: "src/cache-v0.ts", status: "renamed", additions: 0, deletions: 0 },
        ],
        revisions: [
          { revision: "c-cache-1", position: 0 },
          { revision: "c-cache-2", position: 1 },
        ],
        reviews: [
          {
            externalId: "review-2",
            change: "pr-2",
            status: "commented",
            author: person("ben"),
            body: "Seen after the merge: the cache needs a limit.",
            submittedAt: day(12),
          },
        ],
        comments: [],
      },
      {
        change: {
          externalId: "pr-3",
          number: 3,
          title: "Split the parser",
          status: "merged",
          draft: false,
          author: person("ben"),
          targetRef: "main",
          mergeRevision: "c-rebase-2",
          createdAt: day(11),
          updatedAt: day(12),
          mergedAt: day(12),
          closedAt: day(12),
        },
        files: [{ path: "src/parser.ts", status: "modified", additions: 40, deletions: 35 }],
        revisions: [
          { revision: "c-parse-1", position: 0 },
          { revision: "c-parse-2", position: 1 },
        ],
        reviews: [],
        comments: [],
      },
      {
        change: {
          externalId: "pr-4",
          number: 4,
          title: "Add a dark theme",
          status: "open",
          draft: true,
          author: person("dee"),
          sourceRef: "dark",
          sourceRepository: "repo-fork-9",
          targetRef: "main",
          createdAt: day(13),
          updatedAt: day(13),
        },
        files: [{ path: "src/theme.css", status: "added", additions: 50, deletions: 0 }],
        revisions: [{ revision: "c-fork-1", position: 0 }],
        reviews: [],
        comments: [
          {
            externalId: "comment-2",
            kind: "conversation",
            on: { type: "change", externalId: "pr-4" },
            author: person("ana"),
            body: "Thanks, a screenshot would help.",
            createdAt: day(13, 12),
          },
        ],
      },
    ],
    comments: [
      {
        externalId: "comment-3",
        kind: "revision",
        on: { type: "revision", externalId: "c-base" },
        author: person("ben"),
        body: "This config needs a default.",
        createdAt: day(3),
      },
    ],
    releases: [
      {
        externalId: "release-1",
        tagName: "v1.0",
        name: "Version 1.0",
        body: "The first release.",
        target: "c-squash",
        prerelease: false,
        author: person("ana"),
        publishedAt: day(11, 12),
        createdAt: day(11, 12),
      },
    ],
    relations: [
      {
        kind: "review-requested",
        from: { type: "change", externalId: "pr-4" },
        to: { type: "identity", ref: "user-ben" },
        createdAt: day(13),
      },
      {
        kind: "reverts",
        from: { type: "revision", externalId: "c-revert" },
        to: { type: "revision", ref: "repo-1/c-squash" },
      },
    ],
  },
  {
    repository: {
      externalId: "repo-2",
      host: "github.com",
      fullName: "acme/lib",
      vcs: "git",
      defaultRef: "main",
      visibility: "public",
      archived: false,
      license: "MIT",
      createdAt: day(1),
      updatedAt: day(6),
    },
    refs: [{ externalId: "branch:main", kind: "branch", name: "main", head: "l-two" }],
    revisions: [commit("l-one", day(1), [], "Start the library"), commit("l-two", day(6), ["l-one"], "Add a helper")],
    changes: [
      {
        change: {
          externalId: "pr-10",
          number: 1,
          title: "Add a second helper",
          status: "open",
          draft: false,
          author: person("ben"),
          targetRef: "main",
          createdAt: day(7),
          updatedAt: day(7),
        },
        files: [{ path: "src/helper.ts", status: "modified", additions: 6, deletions: 0 }],
        revisions: [{ revision: "l-three", position: 0 }],
        reviews: [],
        comments: [],
      },
    ],
    comments: [],
    releases: [],
    relations: [],
  },
]
