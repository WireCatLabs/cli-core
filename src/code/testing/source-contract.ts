import assert from "node:assert/strict"
import { CliError } from "@wirecat/cli-base"
import {
  CODE_PARTS,
  type CodePart,
  type CodeRecords,
  type CodeRevision,
  type CodeStream,
  codeRecordId,
  forbiddenCodeField,
  unknownCodeField,
} from "../../domain/code.js"
import type { ContractCase } from "../../meetings/index.js"
import type { CodeCallContext, CodeGap, CodeListPage, CodeScope, CodeSource, CodeTruncation } from "../source.js"

/** A row on the host's side, as a fault names it. */
export interface CodeSourceRow {
  stream: CodeStream
  scope: CodeScope
  id: string
}

export interface CodeDenied {
  repository: string
  head?: string
  change?: string
}

/** Faults a case injects; each is opt-in, and a case whose hook is absent passes without running. */
export interface CodeSourceFaults {
  /** A source over the same host whose own clock runs `ms` ahead of the host's, behind when negative. */
  skewed?(ms: number): CodeSource | Promise<CodeSource>
  /** Changes one row on the host's side, for the next read of changes to list. */
  change?(): CodeSourceRow | Promise<CodeSourceRow>
  /** Deletes one row on the host's side outright. */
  remove?(): CodeSourceRow | Promise<CodeSourceRow>
  /** Caps one part of one change below its length, as the host's own limit does. */
  cap?():
    | { scope: CodeScope; change: string; part: CodePart }
    | Promise<{ scope: CodeScope; change: string; part: CodePart }>
  /** Refuses one part of every change to the sign-in, and names a change to read it on. */
  denyPart?():
    | { scope: CodeScope; change: string; part: CodePart }
    | Promise<{ scope: CodeScope; change: string; part: CodePart }>
  /** Refuses one repository to the sign-in, and names a ref head and a change in it to read. */
  deny?(): CodeDenied | Promise<CodeDenied>
}

/** One adapter over recorded or faked answers, fresh for each case. Every stream it names lists at least one row. */
export interface CodeSourceFixture {
  source: CodeSource
  /**
   * The ids of every row of a stream, by repository (`""` for the account), each changed before the overlap: a full
   * list gives back each of them.
   */
  held?: Partial<Record<CodeStream, Record<string, readonly string[]>>>
  /** A cursor the host refuses; absent skips that case. */
  deadCursor?: { stream: CodeStream; scope: CodeScope; cursor: string }
  faults?: CodeSourceFaults
}

/** Within any change feed's overlap: a computer's clock that is off by more is broken, not skewed. */
const SKEW_MS = 10 * 60_000
const MAX_PAGES = 1_000

/** Streams read by `changes`; revisions are walked from heads. */
const changeStreams = (source: CodeSource) => source.traits.streams.filter((stream) => stream !== "revisions")
const scopeKey = (scope: CodeScope) => scope.repository ?? ""
const noForbidden = (what: string, value: unknown) => {
  const found = forbiddenCodeField(value)
  assert.equal(found, undefined, `${what}: ${found} is a field the code domain never stores`)
}

/** What a context records, for a case to read back. */
const recording = () => {
  const gaps: CodeGap[] = []
  const truncations: CodeTruncation[] = []
  const context: CodeCallContext = {
    spend: () => {},
    gap: (gap) => gaps.push(gap),
    truncated: (truncation) => truncations.push(truncation),
  }
  return { gaps, truncations, context }
}

/** Every page of a paged call, checking each page is new and the paging fields agree. */
const pages = async <T>(
  what: string,
  read: (page: string | undefined) => Promise<CodeListPage<T> | { reset: true }>,
): Promise<{ items: T[] | undefined; cursor: string | null }> => {
  let items: T[] | undefined
  const seen = new Set<string>()
  let page: string | undefined
  for (let count = 0; count < MAX_PAGES; count += 1) {
    const answer = await read(page)
    assert.ok(!("reset" in answer), `${what}: a full list is never a dead cursor`)
    noForbidden(what, answer.items)
    if (answer.items !== undefined) {
      assert.ok(Array.isArray(answer.items), `${what}: a page's items are a list`)
      items = [...(items ?? []), ...answer.items]
    }
    assert.equal(answer.hasMore, answer.nextCursor !== undefined, `${what}: a next page exactly when there is more`)
    if (!answer.hasMore) {
      const cursor = (answer as { cursor?: string | null }).cursor
      assert.ok(cursor === undefined || cursor === null || typeof cursor === "string", `${what}: a cursor is text`)
      return { items, cursor: cursor ?? null }
    }
    const next = answer.nextCursor as string
    assert.ok(!seen.has(next), `${what}: the same page twice`)
    seen.add(next)
    page = next
  }
  throw new assert.AssertionError({ message: `${what}: more than ${MAX_PAGES} pages` })
}

const listAll = async <S extends CodeStream>(
  source: CodeSource,
  stream: S,
  scope: CodeScope,
  cursor: string | null,
  context?: CodeCallContext,
) => {
  const { items, cursor: next } = await pages(`${stream} of ${scopeKey(scope) || "the account"}`, (page) =>
    source.changes(stream, scope, cursor, page, context),
  )
  return { items: (items ?? []) as CodeRecords[S][], cursor: next }
}

const allIds = async (source: CodeSource, stream: CodeStream, scope: CodeScope) => {
  const listed = new Set<string>()
  let page: string | undefined
  for (let read = 0; read < MAX_PAGES; read += 1) {
    const answer = await source.ids(stream, scope, page)
    for (const id of answer.items) listed.add(id)
    if (!answer.hasMore) return listed
    assert.ok(answer.nextCursor !== undefined && answer.nextCursor !== page, `${stream}: ids() gives a new page`)
    page = answer.nextCursor
  }
  throw new assert.AssertionError({ message: `${stream}: more than ${MAX_PAGES} pages of ids` })
}

const walkAll = async (source: CodeSource, scope: CodeScope, from: string, since: number) =>
  ((await pages(`walk from ${from}`, (page) => source.walk(scope, from, since, page))).items ?? []) as CodeRevision[]

const isTime = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value)
const optionalTime = (value: unknown) => value === undefined || value === null || isTime(value)
const isText = (value: unknown) => typeof value === "string" && value.trim() !== ""

/** The fields every record of the stream keeps, in the code domain's names. */
const checkShape = (stream: CodeStream, record: Record<string, unknown>) => {
  const at = `${stream} ${codeRecordId(stream, record)}`
  noForbidden(at, record)
  const extra = unknownCodeField(stream, record)
  assert.equal(extra, undefined, `${at}: ${extra} is not a field of the code domain's ${stream}`)
  if (stream !== "relations") assert.ok(isText(record.externalId), `${stream}: a record has an id`)
  for (const field of ["createdAt", "updatedAt", "mergedAt", "closedAt", "submittedAt", "publishedAt", "pushedAt"])
    assert.ok(optionalTime(record[field]), `${at}: ${field} is epoch ms or null`)
  const required: Partial<Record<CodeStream, readonly string[]>> = {
    repositories: ["host", "fullName"],
    refs: ["name", "head"],
    revisions: ["title"],
    changes: ["title"],
    reviews: ["change", "status"],
    comments: ["kind"],
    releases: ["tagName"],
    relations: ["kind"],
  }
  for (const field of required[stream] ?? []) assert.ok(isText(record[field]), `${at} has its ${field}`)
  if (stream === "changes") {
    assert.ok(Number.isSafeInteger(record.number), `${at}: number is an integer`)
    assert.ok(["open", "closed", "merged"].includes(String(record.status)), `${at}: status is open, closed or merged`)
    assert.ok(isTime(record.createdAt) && isTime(record.updatedAt), `${at}: createdAt and updatedAt are set`)
  }
  if (stream === "revisions") {
    assert.ok(isTime(record.committedAt), `${at}: committedAt is set`)
    assert.ok(Array.isArray(record.parents) && record.parents.every(isText), `${at}: parents are a list of ids`)
    assert.ok(!("files" in record), `${at}: a revision's files come from files(), not with it`)
  }
  if (stream === "comments") {
    const on = record.on as { type?: unknown; externalId?: unknown } | undefined
    assert.ok(on && isText(on.type) && isText(on.externalId), `${at}: names what it is on`)
    assert.equal(typeof record.body, "string", `${at} has its body`)
  }
  if (stream === "relations") {
    const { from, to } = record as { from?: { externalId?: unknown }; to?: { ref?: unknown } }
    assert.ok(isText(from?.externalId) && isText(to?.ref), `${at}: names both its ends`)
  }
}

const checkFile = (at: string, file: Record<string, unknown>) => {
  const extra = unknownCodeField("files", file)
  assert.equal(extra, undefined, `${at}: ${extra} is not a field of a file`)
  assert.ok(isText(file.path), `${at}: a file has its path`)
  assert.ok(isText(file.status), `${at}: a file has its status`)
}

/** Every change of every repository, with its scope, from full lists. */
const everyChange = async (source: CodeSource) => {
  if (!source.traits.streams.includes("changes")) return []
  const found: { scope: CodeScope; change: string }[] = []
  for (const scope of await source.scopes("changes"))
    for (const change of (await listAll(source, "changes", scope, null)).items)
      found.push({ scope, change: change.externalId })
  return found
}

/** What every code adapter answers, whatever the host: run each case in the adapter's tests. */
export const codeSourceContract = (make: () => CodeSourceFixture | Promise<CodeSourceFixture>): ContractCase[] => [
  {
    name: "changes: every stream's full list pages to its end, each record in the code domain's shape",
    async run() {
      const { source } = await make()
      assert.ok(source.traits.streams.length > 0, "the source names its streams")
      for (const stream of changeStreams(source)) {
        let listed = 0
        for (const scope of await source.scopes(stream)) {
          const { items } = await listAll(source, stream, scope, null)
          for (const item of items) checkShape(stream, item as unknown as Record<string, unknown>)
          const ids = items.map((item) => codeRecordId(stream, item))
          assert.equal(new Set(ids).size, ids.length, `${stream}: no row twice in one full list`)
          listed += items.length
        }
        assert.ok(listed > 0, `${stream}: the fixture lists at least one`)
      }
    },
  },
  {
    name: "part: every part of every change reads in full, in the domain's shape, with no forbidden field",
    async run() {
      const { source } = await make()
      for (const { scope, change } of await everyChange(source))
        for (const part of CODE_PARTS) {
          const { items } = await pages(`${change} ${part}`, (page) => source.part(scope, change, part, page))
          assert.ok(items !== undefined, `${change} ${part}: a part read without a gap gives a list, [] when empty`)
          for (const item of items as unknown as Record<string, unknown>[]) {
            if (part === "files") checkFile(`${change} files`, item)
            if (part === "revisions") {
              assert.ok(isText(item.revision), `${change} revisions: each names a revision`)
              assert.equal(unknownCodeField("changeRevisions", item), undefined, `${change} revisions: domain fields`)
            }
            if (part === "reviews") checkShape("reviews", item)
            if (part === "comments") checkShape("comments", item)
          }
        }
    },
  },
  {
    name: "changes: a full list gives every row the fixture holds, none lost between the host's pages",
    async run() {
      const { source, held } = await make()
      if (!held) return
      for (const stream of changeStreams(source))
        for (const [repository, ids] of Object.entries(held[stream] ?? {}) as [string, readonly string[]][]) {
          const scope: CodeScope = { repository: repository === "" ? null : repository }
          const listed: string[] = (await listAll(source, stream, scope, null)).items.map((item) =>
            codeRecordId(stream, item),
          )
          assert.deepEqual(listed.sort(), [...ids].sort(), `${stream} of ${repository || "the account"}: every row`)
        }
    },
  },
  {
    name: "changes: the cursor a full list gave reads again without failing",
    async run() {
      const { source } = await make()
      for (const stream of changeStreams(source))
        for (const scope of await source.scopes(stream)) {
          const { cursor } = await listAll(source, stream, scope, null)
          if (cursor !== null) await listAll(source, stream, scope, cursor)
        }
    },
  },
  {
    name: "changes: a dead cursor answers reset",
    async run() {
      const { source, deadCursor } = await make()
      if (!deadCursor) return
      const answer = await source.changes(deadCursor.stream, deadCursor.scope, deadCursor.cursor)
      assert.ok("reset" in answer, `${deadCursor.stream}: a cursor the host refuses answers reset`)
    },
  },
  {
    name: "ids: a list of every id holds every row a full list gave",
    async run() {
      const { source } = await make()
      for (const stream of changeStreams(source))
        for (const scope of await source.scopes(stream)) {
          const listed = await allIds(source, stream, scope)
          for (const item of (await listAll(source, stream, scope, null)).items) {
            const id = codeRecordId(stream, item)
            assert.ok(listed.has(id), `${stream} ${id} is missing from ids()`)
          }
        }
    },
  },
  {
    name: "walk: from every ref's head, each revision before its parents, with no files, reaching every one behind it",
    async run() {
      const { source, held } = await make()
      if (!source.traits.streams.includes("refs")) return
      for (const scope of await source.scopes("refs")) {
        const reached = new Set<string>()
        for (const ref of (await listAll(source, "refs", scope, null)).items) {
          const revisions = await walkAll(source, scope, ref.head, 0)
          assert.ok(revisions.length > 0, `${ref.name}: a walk from its head gives the head`)
          for (const revision of revisions) checkShape("revisions", revision as unknown as Record<string, unknown>)
          // Child before parent, not strict date order: a host lists in its log's order, and committer clocks skew.
          const at = new Map(revisions.map((one, index) => [one.externalId, index]))
          for (const revision of revisions)
            for (const parent of revision.parents)
              assert.ok(
                (at.get(parent) ?? Number.POSITIVE_INFINITY) > (at.get(revision.externalId) as number),
                `${ref.name}: ${revision.externalId} comes before its parent ${parent}`,
              )
          const ids = new Set(at.keys())
          assert.ok(ids.has(ref.head), `${ref.name}: the walk holds its head`)
          for (const revision of revisions)
            for (const parent of source.traits.graph ? revision.parents : [])
              assert.ok(ids.has(parent), `${ref.name}: ${revision.externalId}'s parent ${parent} is reached`)
          const times = revisions.map((one) => one.committedAt).sort((a, b) => b - a)
          const floor = times[Math.floor(times.length / 2)] as number
          const head = revisions.find((one) => one.externalId === ref.head)
          const since = await walkAll(source, scope, ref.head, floor)
          if (head && head.committedAt >= floor)
            assert.ok(
              since.some((one) => one.externalId === ref.head),
              `${ref.name}: a walk since a time gives the head`,
            )
          for (const one of since) {
            assert.ok(one.committedAt >= floor, `${ref.name}: a walk since a time gives nothing older`)
            assert.ok(ids.has(one.externalId), `${ref.name}: a walk since a time gives only what the full walk gave`)
          }
          for (const id of ids) reached.add(id)
          for (const revision of revisions.slice(0, 3)) {
            const files = (
              await pages(`${revision.externalId} files`, (page) => source.files(scope, revision.externalId, page))
            ).items
            for (const file of files ?? [])
              checkFile(`${revision.externalId} files`, file as unknown as Record<string, unknown>)
          }
        }
        const expected = held?.revisions?.[scopeKey(scope)]
        if (expected)
          for (const id of expected)
            assert.ok(reached.has(id), `revision ${id} is behind no ref's head the walk reached`)
      }
    },
  },
  {
    name: "faults: a clock off by ten minutes either way loses no change",
    async run() {
      for (const ms of [SKEW_MS, -SKEW_MS]) {
        const { faults, held } = await make()
        if (!faults?.skewed || !faults.change) return
        const source = await faults.skewed(ms)
        const cursors = new Map<string, string | null>()
        for (const stream of changeStreams(source))
          for (const scope of await source.scopes(stream))
            cursors.set(`${stream}/${scopeKey(scope)}`, (await listAll(source, stream, scope, null)).cursor)
        const { stream, scope, id } = await faults.change()
        const cursor = cursors.get(`${stream}/${scopeKey(scope)}`) ?? null
        assert.ok(cursor !== null, `${stream}: a full list gives a cursor for the change to be read after`)
        const listed = (await listAll(source, stream, scope, cursor)).items.map((item) => codeRecordId(stream, item))
        assert.ok(listed.includes(id), `${stream} ${id} is in the changes with the clock ${ms / 60_000} min off`)
        for (const one of held?.[stream]?.[scopeKey(scope)]?.filter((other) => other !== id) ?? [])
          assert.ok(!listed.includes(one), `${stream} ${one} did not change, yet a read of changes lists it`)
      }
    },
  },
  {
    name: "faults: a row deleted outright leaves ids()",
    async run() {
      const { source, faults } = await make()
      if (!faults?.remove) return
      const { stream, scope, id } = await faults.remove()
      assert.ok(!(await allIds(source, stream, scope)).has(id), `${stream} ${id}: a deleted row is not in ids()`)
    },
  },
  {
    name: "faults: a part the host caps says so through truncated, on the read that ends it",
    async run() {
      const { source, faults } = await make()
      if (!faults?.cap) return
      const { scope, change, part } = await faults.cap()
      const { truncations, context } = recording()
      const read: number[] = []
      const { items } = await pages(`${change} ${part}`, async (page) => {
        const answer = await source.part(scope, change, part, page, context)
        read.push(truncations.length)
        return answer
      })
      assert.deepEqual(
        truncations.map((one) => [one.record, one.part]),
        [[change, part]],
        `${change} ${part}: a capped list calls truncated once`,
      )
      assert.ok(
        read.slice(0, -1).every((count) => count === 0),
        `${change} ${part}: truncated comes on the last page`,
      )
      assert.equal(items?.length, truncations[0]?.cap, `${change} ${part}: the list holds as many as the cap`)
    },
  },
  {
    name: "faults: a part the sign-in cannot read calls gap and leaves the list absent, never []",
    async run() {
      const { source, faults } = await make()
      if (!faults?.denyPart) return
      const { scope, change, part } = await faults.denyPart()
      const { gaps, context } = recording()
      const { items } = await pages(`${change} ${part}`, (page) => source.part(scope, change, part, page, context))
      assert.equal(items, undefined, `${change} ${part}: a refused part gives no list, so the stored one stays`)
      assert.ok(
        gaps.some((gap) => gap.part === part),
        `${change} ${part}: a refused part calls gap with the part`,
      )
    },
  },
  {
    name: "faults: a repository the sign-in lost leaves the repository list, and every read in it calls gap, no rows",
    async run() {
      const { source, faults } = await make()
      if (!faults?.deny) return
      const { repository, head, change } = await faults.deny()
      const listed = (await listAll(source, "repositories", { repository: null }, null)).items
      assert.ok(!listed.some((one) => one.externalId === repository), `${repository}: a lost repository is not listed`)
      const lost = { repository }
      type Read = [string, (context: CodeCallContext) => Promise<{ items?: unknown[] }>]
      const reads: Read[] = changeStreams(source)
        .filter((stream) => stream !== "repositories")
        .flatMap((stream): Read[] => [
          [
            stream,
            (context) => source.changes(stream, lost, null, undefined, context) as Promise<{ items?: unknown[] }>,
          ],
          [`${stream} ids`, (context) => source.ids(stream, lost, undefined, context)],
        ])
      if (head) reads.push(["walk", (context) => source.walk(lost, head, 0, undefined, context)])
      if (change) reads.push(["part", (context) => source.part(lost, change, "files", undefined, context)])
      for (const [what, read] of reads) {
        const { gaps, context } = recording()
        const answer = await read(context).catch((error: unknown) =>
          assert.fail(`${what} of ${repository}: a lost repository answers a gap, not ${String(error)}`),
        )
        assert.ok(!answer.items?.length, `${what} of ${repository}: no rows from a lost repository`)
        assert.ok(gaps.length > 0, `${what} of ${repository}: a lost repository calls gap, never an empty answer alone`)
      }
      if (change && source.exists) {
        const { gaps, context } = recording()
        const answer = await source.exists("changes", lost, change, context).catch(() => "refused")
        assert.ok(
          answer === "refused" || gaps.length > 0,
          `exists in ${repository}: a lost repository throws or calls gap, never answers false alone`,
        )
      }
    },
  },
  {
    name: "faults: a call that pages inside stops when the run's budget is spent, and says so",
    async run() {
      const { source, faults } = await make()
      if (!faults) return
      const spent = new CliError("provider_error", "the run's budget is spent", { reason: "sync.partial" })
      for (const stream of changeStreams(source))
        for (const scope of await source.scopes(stream)) {
          let asked = false
          const context: CodeCallContext = {
            spend: () => {
              asked = true
              throw spent
            },
            gap: () => {},
            truncated: () => {},
          }
          const ended = await source.changes(stream, scope, null, undefined, context).then(
            () => undefined,
            (error: unknown) => error,
          )
          if (asked) assert.equal(ended, spent, `${stream}: a spent budget ends the call with its own error`)
          else assert.equal(ended, undefined, `${stream}: a call that asks for no more requests is not stopped`)
        }
    },
  },
]
