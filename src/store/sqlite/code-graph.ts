import type { CodeRevision } from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import type { CodeQueued } from "./code-queue.js"
import { dropQueued, queueTask, repositoryRowOf } from "./code-rows.js"
import { saveCodeRecords } from "./code-save.js"

/** The revisions a force-push walk may call dropped; past it the walk marks nothing, rather than guess. */
export const FORCED_WALK_CAP = 1_000
/** Revisions any one graph walk reads before it gives up and marks nothing. */
export const GRAPH_WALK_CAP = 100_000

/** What the end of a repository's round did. */
export interface CodeRoundEnd {
  /** Walks the closing step queued: the round goes on, and nothing below ran. */
  queued: number
  backfillDone: boolean
  /** Revisions whose generation was written or raised. */
  generations: number
  /** Heads that moved to a revision not descending from them. */
  forced: number
  unreachable: number
  cleared: number
}

const repositoryOf = (database: CacheDatabase, accountId: number, repository: string) => {
  const { id } = repositoryRowOf(database, accountId, repository)
  const row = database
    .prepare("SELECT backfill_from, backfill_done_at FROM code_repositories WHERE id = ?")
    .get(id) as { backfill_from: number | null; backfill_done_at: number | null }
  return { id, from: row.backfill_from, doneAt: row.backfill_done_at }
}

/**
 * The oldest commit time the walks reach. A first floor is kept; a lower one clears the boundaries and the done mark,
 * so the walks go on below; a higher one changes nothing, since what is stored stays.
 */
export const setFloor = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  since: number,
  now: number,
): number => {
  const { id, from } = repositoryOf(database, accountId, repository)
  if (from !== null && since >= from) return from
  database
    .prepare("UPDATE code_repositories SET backfill_from = ?, backfill_done_at = NULL WHERE id = ?")
    .run(since, id)
  if (from === null) return since
  database
    .prepare("UPDATE code_revision_parents SET boundary_at = NULL WHERE repository_id = ? AND boundary_at IS NOT NULL")
    .run(id)
  // A head whose whole history lay below the old floor has no edge to clear: its walk starts again from the head.
  for (const row of database
    .prepare(
      "SELECT h.revision_external_id FROM code_ref_heads h JOIN code_refs r ON r.id = h.ref_id " +
        "WHERE r.repository_id = ? AND r.deleted_at IS NULL AND h.ended_at IS NULL AND h.revision_id IS NULL",
    )
    .all(id))
    queueTask(database, accountId, id, { task: "walk", externalId: String(row.revision_external_id) }, now)
  return since
}

/** Marks every unstored edge to `parent` a boundary of the stored history, so no walk is queued from it again. */
const markBoundary = (database: CacheDatabase, repositoryId: number, parent: string, now: number) =>
  database
    .prepare(
      "UPDATE code_revision_parents SET boundary_at = ? WHERE repository_id = ? AND parent_external_id = ? " +
        "AND parent_id IS NULL",
    )
    .run(now, repositoryId, parent)

const walkTask = (database: CacheDatabase, accountId: number, queued: CodeQueued) => {
  const row = database
    .prepare("SELECT repository_id, page FROM code_sync_queue WHERE id = ? AND account_id = ? AND task = 'walk'")
    .get(queued.id, accountId)
  if (!row || (row.page === null ? undefined : String(row.page)) !== queued.page) return undefined
  return { repositoryId: Number(row.repository_id), first: row.page === null }
}

/**
 * One page of a walk, saved with the task moved on. The walk ends on its last page, or on a page that holds only
 * revisions already stored: the listing is by date, so what lies below is either stored or caught by the closing step.
 * A first page with nothing on it means the start is older than the floor: its edges become a boundary.
 */
export const saveWalkPage = (
  database: CacheDatabase,
  account: { id: number; provider: string },
  queued: CodeQueued,
  revisions: readonly CodeRevision[],
  next: string | undefined,
  now: number,
): number => {
  const task = walkTask(database, account.id, queued)
  if (!task) return 0
  const stored = database.prepare("SELECT 1 FROM code_revisions WHERE repository_id = ? AND external_id = ?")
  const fresh = revisions.filter((one) => !stored.get(task.repositoryId, one.externalId)).length
  const changed = saveCodeRecords(database, account, "revisions", queued.repository, revisions, now)
  // A first page without the start means the source keeps it below the floor, whatever its own time says: without the
  // mark the closing step would queue the same walk again and again.
  if (task.first && !revisions.some((one) => one.externalId === queued.externalId))
    markBoundary(database, task.repositoryId, queued.externalId, now)
  if (next === undefined || fresh === 0) dropQueued(database, account.id, queued.id)
  else
    database
      .prepare("UPDATE code_sync_queue SET page = ?, attempts = 0, error = NULL WHERE id = ?")
      .run(next, queued.id)
  return changed
}

/** A walk from a revision the provider no longer has: given up at once, and its edges are a boundary. */
export const walkGone = (
  database: CacheDatabase,
  accountId: number,
  queued: CodeQueued,
  error: string,
  now: number,
) => {
  const task = walkTask(database, accountId, queued)
  if (!task) return
  markBoundary(database, task.repositoryId, queued.externalId, now)
  database
    .prepare("UPDATE code_sync_queue SET attempts = attempts + 1, error = ?, given_up_at = ? WHERE id = ?")
    .run(error, now, queued.id)
}

/** Edges whose parent is not stored, not a boundary and not behind a given-up walk, from revisions above the floor. */
const OPEN_EDGES =
  "FROM code_revision_parents p JOIN code_revisions c ON c.id = p.revision_id " +
  "WHERE p.repository_id = ? AND p.parent_id IS NULL AND p.boundary_at IS NULL AND c.committed_at >= ? " +
  "AND NOT EXISTS (SELECT 1 FROM code_sync_queue q WHERE q.repository_id = ? AND q.task = 'walk' " +
  "AND q.external_id = p.parent_external_id AND q.given_up_at IS NOT NULL)"

const waitingWalks = (database: CacheDatabase, repositoryId: number) =>
  Number(
    database
      .prepare(
        "SELECT count(*) AS n FROM code_sync_queue WHERE repository_id = ? AND task = 'walk' AND given_up_at IS NULL",
      )
      .get(repositoryId)?.n,
  )

/**
 * The end of a repository's round, after its queue's walks are drained. First the closing step: every open edge above
 * the floor queues a walk from its parent, since a date-ordered walk may stop early or skip a side branch. When none is
 * left the backfill is done; then generations are written and moved heads are checked for force-pushes. Nothing here
 * makes a request.
 */
export const finishCodeRound = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  now: number,
  { graph, checkedSince }: { graph: boolean; checkedSince: number | undefined },
): CodeRoundEnd => {
  const end: CodeRoundEnd = {
    queued: 0,
    backfillDone: false,
    generations: 0,
    forced: 0,
    unreachable: 0,
    cleared: 0,
  }
  const scope = repositoryOf(database, accountId, repository)
  if (scope.from === null) return end
  if (waitingWalks(database, scope.id) > 0) return end
  const parents = database
    .prepare(`SELECT DISTINCT p.parent_external_id AS parent ${OPEN_EDGES}`)
    .all(scope.id, scope.from, scope.id)
    .map((row) => String(row.parent))
  for (const parent of parents) queueTask(database, accountId, scope.id, { task: "walk", externalId: parent }, now)
  end.queued = waitingWalks(database, scope.id)
  if (end.queued > 0) return end
  let doneAt = scope.doneAt
  if (doneAt === null) {
    doneAt = now
    database.prepare("UPDATE code_repositories SET backfill_done_at = ? WHERE id = ?").run(now, scope.id)
  }
  end.backfillDone = true
  if (!graph) return end
  end.generations = writeGenerations(database, scope.id)
  // After a lower floor the done mark is new, but heads that moved since the last check still wait for theirs.
  Object.assign(end, checkHeads(database, scope.id, checkedSince ?? doneAt, now))
  return end
}

interface Edge {
  parent: number | null
  generation: number | null
  /** The parent is below the floor or gone: the stored history ends here by design. */
  boundary: boolean
}

const edgesOf = (database: CacheDatabase) => {
  const statement = database.prepare(
    "SELECT p.parent_id, p.boundary_at, r.generation FROM code_revision_parents p " +
      "LEFT JOIN code_revisions r ON r.id = p.parent_id WHERE p.revision_id = ? ORDER BY p.position",
  )
  return (id: number): Edge[] =>
    statement.all(id).map((row) => ({
      parent: row.parent_id === null ? null : Number(row.parent_id),
      generation: row.generation === null ? null : Number(row.generation),
      boundary: row.boundary_at !== null,
    }))
}

/**
 * Corrected commit dates (git's generation v2): a revision's value is the larger of its own time and one more than its
 * parents' largest; a parent not stored counts for nothing. The rows without one are written parents first, then any
 * stored row above them that now sits too low is raised, and the raise carried up: an older round arrived below it.
 */
const writeGenerations = (database: CacheDatabase, repositoryId: number): number => {
  const own = new Map<number, number>()
  for (const row of database
    .prepare("SELECT id, committed_at FROM code_revisions WHERE repository_id = ? AND generation IS NULL")
    .all(repositoryId))
    own.set(Number(row.id), Number(row.committed_at))
  if (own.size === 0) return 0
  const edges = edgesOf(database)
  const value = new Map<number, number>()
  const generationOf = (committed: number, list: readonly Edge[]) =>
    list.reduce((most, edge) => {
      const parent = edge.parent === null ? null : (value.get(edge.parent) ?? edge.generation)
      return parent === null ? most : Math.max(most, parent + 1)
    }, committed)
  const parentsOf = new Map<number, Edge[]>()
  const waiting = new Map<number, number>()
  const dependents = new Map<number, number[]>()
  const ready: number[] = []
  for (const id of own.keys()) {
    const list = edges(id)
    parentsOf.set(id, list)
    const inside = list.flatMap((edge) => (edge.parent !== null && own.has(edge.parent) ? [edge.parent] : []))
    waiting.set(id, inside.length)
    if (inside.length === 0) ready.push(id)
    for (const parent of inside) {
      const list = dependents.get(parent)
      if (list) list.push(id)
      else dependents.set(parent, [id])
    }
  }
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    value.set(id, generationOf(own.get(id) as number, parentsOf.get(id) ?? []))
    for (const child of dependents.get(id) ?? []) {
      const left = (waiting.get(child) ?? 0) - 1
      waiting.set(child, left)
      if (left === 0) ready.push(child)
    }
  }
  // A cycle has no git meaning; its rows still get a value, from what is known.
  for (const [id, committed] of own) if (!value.has(id)) value.set(id, generationOf(committed, parentsOf.get(id) ?? []))
  const write = database.prepare("UPDATE code_revisions SET generation = ? WHERE id = ?")
  for (const [id, generation] of value) write.run(generation, id)
  let written = value.size
  const children = database.prepare("SELECT revision_id FROM code_revision_parents WHERE parent_id = ?")
  const stored = database.prepare("SELECT committed_at, generation FROM code_revisions WHERE id = ?")
  const rising = [...own.keys()].flatMap((id) => children.all(id).map((row) => Number(row.revision_id)))
  // A new row counts too: its value came from a stored parent this loop may raise. Raises are capped for a cycle.
  for (let id = rising.pop(), raises = 0; id !== undefined && raises < GRAPH_WALK_CAP; id = rising.pop()) {
    const row = stored.get(id)
    if (!row || row.generation === null) continue
    const needed = generationOf(Number(row.committed_at), edges(id))
    if (needed <= Number(row.generation)) continue
    write.run(needed, id)
    raises += 1
    if (!own.has(id)) written += 1
    for (const child of children.all(id)) rising.push(Number(child.revision_id))
  }
  return written
}

type Entry = { id: number; generation: number }

/** A max-heap of revisions by generation: the paint takes the newest first, as git paints `a..b`. */
const heap = () => {
  const items: Entry[] = []
  const above = (a: number, b: number) =>
    (items[a]?.generation ?? Number.NEGATIVE_INFINITY) > (items[b]?.generation ?? Number.NEGATIVE_INFINITY)
  const swap = (a: number, b: number) => {
    ;[items[a], items[b]] = [items[b] as Entry, items[a] as Entry]
  }
  return {
    get size() {
      return items.length
    },
    push(entry: Entry) {
      items.push(entry)
      for (let at = items.length - 1; at > 0 && above(at, (at - 1) >> 1); at = (at - 1) >> 1) swap(at, (at - 1) >> 1)
    },
    pop(): number | undefined {
      const top = items[0]
      const last = items.pop()
      if (top === undefined || last === undefined) return undefined
      if (items.length > 0) items[0] = last
      for (let at = 0; ; ) {
        const left = at * 2 + 1
        const larger = above(left + 1, left) ? left + 1 : left
        if (larger >= items.length || !above(larger, at)) break
        swap(at, larger)
        at = larger
      }
      return top.id
    },
  }
}

const OLD = 1
const NEW = 2

/**
 * The revisions the old head reaches and the new one does not, painted from both heads newest first until every
 * revision still waiting is the new head's. `undefined` when the answer is not known: a walk past its cap, a revision
 * with no generation, or an edge the stored history has not resolved yet.
 */
const paint = (database: CacheDatabase, old: number, fresh: number) => {
  const edges = edgesOf(database)
  const generation = database.prepare("SELECT generation FROM code_revisions WHERE id = ?")
  const marks = new Map<number, number>()
  const queue = heap()
  let oldOnly = 0
  const reach = (id: number, value: number | null, mark: number) => {
    if (value === null) return false
    const had = marks.get(id) ?? 0
    if ((had & mark) === mark) return true
    marks.set(id, had | mark)
    if (had === 0) {
      queue.push({ id, generation: value })
      if (mark === OLD) oldOnly += 1
    } else if (had === OLD) oldOnly -= 1
    return true
  }
  const start = (id: number, mark: number) => {
    const row = generation.get(id)
    return reach(id, row?.generation === null || row === undefined ? null : Number(row.generation), mark)
  }
  if (!start(old, OLD) || !start(fresh, NEW)) return undefined
  const found: number[] = []
  for (let read = 0; queue.size > 0 && oldOnly > 0; read += 1) {
    if (read >= GRAPH_WALK_CAP) return undefined
    const id = queue.pop() as number
    const mark = marks.get(id) ?? 0
    if (mark === OLD) {
      oldOnly -= 1
      found.push(id)
      if (found.length > FORCED_WALK_CAP) return undefined
    }
    for (const edge of edges(id)) {
      if (edge.parent === null) {
        if (edge.boundary) continue
        return undefined
      }
      if (!reach(edge.parent, edge.generation, mark === OLD ? OLD : NEW)) return undefined
    }
  }
  return { forced: marks.get(old) === OLD, found }
}

/** Every revision reached from `starts` through rows at or above `floor`, stopping at the cap. */
const reached = (database: CacheDatabase, starts: readonly number[], floor: number) => {
  const edges = edgesOf(database)
  const seen = new Set<number>()
  const waiting = [...starts]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (seen.has(id)) continue
    if (seen.size >= GRAPH_WALK_CAP) return { seen, capped: true }
    seen.add(id)
    for (const edge of edges(id))
      if (edge.parent !== null && (edge.generation === null || edge.generation >= floor)) waiting.push(edge.parent)
  }
  return { seen, capped: false }
}

const LIVE_HEADS =
  "SELECT h.revision_id FROM code_ref_heads h JOIN code_refs r ON r.id = h.ref_id WHERE r.repository_id = ? " +
  "AND r.deleted_at IS NULL AND h.ended_at IS NULL AND h.revision_id IS NOT NULL"

/**
 * Heads that moved or appeared since `since`. A head that moved to a revision not descending from it is `forced`, and
 * the revisions it dropped that no other live head reaches are marked unreachable; a new head clears the marks on what
 * it reaches. A walk past its cap, or one the stored history cannot answer, marks nothing.
 */
const checkHeads = (database: CacheDatabase, repositoryId: number, since: number, now: number) => {
  const result = { forced: 0, unreachable: 0, cleared: 0 }
  const moved = database
    .prepare(
      "SELECT o.id, o.revision_id AS old, (SELECT n.revision_id FROM code_ref_heads n WHERE n.ref_id = o.ref_id " +
        "AND n.id > o.id ORDER BY n.id LIMIT 1) AS fresh FROM code_ref_heads o JOIN code_refs r ON r.id = o.ref_id " +
        "WHERE r.repository_id = ? AND o.ended_at >= ? AND o.forced IS NULL AND o.revision_id IS NOT NULL",
    )
    .all(repositoryId, since)
  const generation = database.prepare("SELECT generation FROM code_revisions WHERE id = ?")
  const liveHeads = database.prepare(LIVE_HEADS)
  const mark = database.prepare("UPDATE code_revisions SET unreachable_at = ? WHERE id = ? AND unreachable_at IS NULL")
  for (const row of moved) {
    if (row.fresh === null) continue
    const answer = paint(database, Number(row.old), Number(row.fresh))
    if (!answer) continue
    const live = answer.forced
      ? reached(
          database,
          liveHeads.all(repositoryId).map((one) => Number(one.revision_id)),
          answer.found.reduce((least, id) => Math.min(least, Number(generation.get(id)?.generation)), Infinity),
        )
      : undefined
    if (live?.capped) continue
    database.prepare("UPDATE code_ref_heads SET forced = ? WHERE id = ?").run(Number(answer.forced), Number(row.id))
    if (!live) continue
    result.forced += 1
    for (const id of answer.found) if (!live.seen.has(id)) result.unreachable += Number(mark.run(now, id).changes)
  }
  const lowest = database
    .prepare("SELECT min(generation) AS g FROM code_revisions WHERE repository_id = ? AND unreachable_at IS NOT NULL")
    .get(repositoryId)?.g
  if (lowest === null || lowest === undefined) return result
  const appeared = database
    .prepare(`${LIVE_HEADS} AND h.observed_at >= ?`)
    .all(repositoryId, since)
    .map((one) => Number(one.revision_id))
  // Past the cap what was reached is still reachable: clearing it is right, only the rest stays unknown.
  const clear = database.prepare(
    "UPDATE code_revisions SET unreachable_at = NULL WHERE id = ? AND unreachable_at IS NOT NULL",
  )
  for (const id of reached(database, appeared, Number(lowest)).seen) result.cleared += Number(clear.run(id).changes)
  return result
}

/** A change the provider says is gone: marked deleted, and its tasks dropped. */
export const removeChange = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  change: string,
  now: number,
) => {
  const { id } = repositoryRowOf(database, accountId, repository)
  database
    .prepare(
      "UPDATE code_changes SET deleted_at = ?, updated_at = ? WHERE repository_id = ? AND external_id = ? " +
        "AND deleted_at IS NULL",
    )
    .run(now, now, id, change)
  database
    .prepare(
      "DELETE FROM code_sync_queue WHERE account_id = ? AND repository_id = ? AND task IN ('change', 'reviews') " +
        "AND external_id = ?",
    )
    .run(accountId, id, change)
}

const DAY = 86_400_000

/**
 * Queues a reviews read for changes whose reviews may have moved, since a review need not move a change's `updatedAt`:
 * open ones and those merged or closed in the last 7 days, read longer than `every` ago, the longest-unread first, at
 * least 20 and `share` of those due. Answers how many were due and how many were queued.
 */
export const queueReviews = (
  database: CacheDatabase,
  accountId: number,
  now: number,
  { every, share }: { every: number; share: number },
) => {
  const due =
    "FROM code_changes c JOIN code_repositories r ON r.id = c.repository_id " +
    "WHERE c.account_id = ? AND c.deleted_at IS NULL AND r.status = 'active' AND r.deleted_at IS NULL " +
    "AND c.reviews_read_at IS NOT NULL AND c.reviews_read_at < ? " +
    "AND (c.status = 'open' OR coalesce(c.merged_at, c.closed_at) >= ?) " +
    "AND NOT EXISTS (SELECT 1 FROM code_sync_queue q WHERE q.repository_id = c.repository_id " +
    "AND q.task IN ('change', 'reviews') AND q.external_id = c.external_id)"
  const params = [accountId, now - every, now - 7 * DAY]
  const count = Number(database.prepare(`SELECT count(*) AS n ${due}`).get(...params)?.n)
  const limit = Math.max(20, Math.ceil(count * share))
  const rows = database
    .prepare(`SELECT c.repository_id, c.external_id ${due} ORDER BY c.reviews_read_at, c.id LIMIT ?`)
    .all(...params, limit)
  for (const row of rows)
    queueTask(
      database,
      accountId,
      Number(row.repository_id),
      { task: "reviews", externalId: String(row.external_id) },
      now,
    )
  return { due: count, queued: rows.length }
}
