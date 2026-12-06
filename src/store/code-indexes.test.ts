import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type SeededCodeStore, seedCodeStore } from "../testing/code-store.js"
import type { CacheDatabase, SqlValue } from "./driver.js"
import { migrate } from "./migrations.js"
import { openCache } from "./open.js"
import {
  type CodeSql,
  type CodeWordIndex,
  changeByExternalIdSql,
  changeByNumberSql,
  changesListSql,
  changesOfRevisionSql,
  codeWordHitsSql,
  identitiesSql,
  releaseByTagSql,
  releasesListSql,
  repositoriesByShortNameSql,
  repositoryByNameSql,
  revisionSql,
  revisionsByPrefixSql,
  revisionsListSql,
} from "./sqlite/code-queries.js"

// Plans, not cost (WC-TEST-20): what a plan costs at scale is measured in cli-testing, never here.

let database: CacheDatabase
let seeded: SeededCodeStore

beforeAll(async () => {
  database = await openCache(join(mkdtempSync(join(tmpdir(), "code-indexes-")), "store.db"))
  migrate(database)
  seeded = seedCodeStore(database)
})

afterAll(() => database.close())

type Search = readonly [table: string, index: string, keys: string]

const planOf = ({ sql, params }: CodeSql): string[] =>
  database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => String(row.detail))

const asserted = new Set<string>()

/**
 * Each table the query reads is searched by the named index on exactly these key columns. "No SCAN" alone is not
 * enough: `SEARCH … (commentable_type=?)` reads nearly the whole table and still says SEARCH.
 */
const expectSearches = (query: CodeSql, searches: readonly Search[]) => {
  const plan = planOf(query)
  for (const [table, index, keys] of searches) {
    const line = `SEARCH ${table} USING INDEX ${index} (${keys})`
    const covering = line.replace(" USING INDEX ", " USING COVERING INDEX ")
    expect(
      plan.some((detail) => detail === line || detail === covering),
      `${line} in ${plan.join(" | ")}`,
    ).toBe(true)
    asserted.add(index)
  }
  expect(plan.filter((detail) => /^SCAN (?!\(|CONSTANT ROW|.* VIRTUAL TABLE)/.test(detail))).toEqual([])
  return plan
}

const rows = ({ sql, params }: CodeSql) => database.prepare(sql).all(...params)

/** The same query with every code table read without its indexes: the answer an index must not change. */
const unindexed = ({ sql, params }: CodeSql) => {
  const rewritten = sql.replace(/\b(FROM|JOIN) (code_\w+)( [a-z]\b(?! *=))?/g, "$1 $2$3 NOT INDEXED")
  expect(rewritten.match(/ NOT INDEXED/g)?.length).toBe(sql.match(/(?:\bFROM|\bJOIN|,)\s+code_\w+/g)?.length)
  return rows({ sql: rewritten, params })
}

const q = (sql: string, ...params: SqlValue[]): CodeSql => ({ sql, params })

const byNumber = (a: number, b: number) => a - b

/** Every file row of a repository, read whole, for answers computed without SQL's filters. */
const filesOf = (repository: number) =>
  database
    .prepare("SELECT revision_id, path, repository_id FROM code_revision_files")
    .all()
    .filter((row) => Number(row.repository_id) === repository)
    .map((row) => ({ revision: Number(row.revision_id), path: String(row.path) }))

const one = (sql: string, ...params: SqlValue[]) => database.prepare(sql).get(...params) ?? {}

/** `path:src/auth/` as a range: the last character plus one. */
const folder = (path: string): [string, string] => [
  path,
  path.slice(0, -1) + String.fromCharCode(path.charCodeAt(path.length - 1) + 1),
]

describe("the code domain's lookups", () => {
  it("finds a repository by its full name in any letter case, and by its name alone within the account", () => {
    const { accounts, repositories } = seeded
    const byName = repositoryByNameSql(accounts.a, "ACME/app")
    expectSearches(byName, [["code_repositories", "code_repositories_by_name", "account_id=? AND full_name_folded=?"]])
    expect(rows(byName).map((row) => row.id)).toEqual([repositories.app])
    const short = repositoriesByShortNameSql(accounts.a, "App")
    expectSearches(short, [["code_repositories", "code_repositories_by_name", "account_id=?"]])
    expect(rows(short).map((row) => row.full_name)).toEqual(["Acme/App"])
    expect(rows(repositoriesByShortNameSql(accounts.a, "pp"))).toEqual([])
  })

  it("finds a revision by its full sha and by a hex prefix as a range on the repository's unique key", () => {
    const { repositories } = seeded
    const sha = String(
      one("SELECT external_id FROM code_revisions WHERE repository_id = ? LIMIT 1", repositories.app).external_id,
    )
    const exact = revisionSql(repositories.app, sha)
    expectSearches(exact, [
      ["code_revisions", "sqlite_autoindex_code_revisions_1", "repository_id=? AND external_id=?"],
    ])
    expect(rows(exact)).toHaveLength(1)
    const prefix = revisionsByPrefixSql(repositories.app, sha.slice(0, 7).toUpperCase())
    expectSearches(prefix, [
      ["code_revisions", "sqlite_autoindex_code_revisions_1", "repository_id=? AND external_id>? AND external_id<?"],
    ])
    expect(rows(prefix).map((row) => row.external_id)).toContain(sha)
    expect(rows(revisionsByPrefixSql(repositories.web, sha.slice(0, 7))).map((row) => row.external_id)).not.toContain(
      sha,
    )
  })

  it("finds a change by its number in the repository and by its id in the account (Q5, Q18)", () => {
    const { accounts, repositories } = seeded
    const byNumber = changeByNumberSql(repositories.web, 3)
    expectSearches(byNumber, [["code_changes", "sqlite_autoindex_code_changes_2", "repository_id=? AND number=?"]])
    const [change] = rows(byNumber)
    expect(change).toMatchObject({ repository_id: repositories.web, number: 3 })
    const byId = changeByExternalIdSql(accounts.a, String(change?.external_id))
    expectSearches(byId, [["code_changes", "sqlite_autoindex_code_changes_1", "account_id=? AND external_id=?"]])
    expect(rows(byId).map((row) => row.id)).toEqual([change?.id])
    expect(rows(changeByExternalIdSql(accounts.b, String(change?.external_id)))).toEqual([])
  })

  it("finds a release by its tag (Q13)", () => {
    const query = releaseByTagSql(seeded.repositories.app, "v1.3.0")
    expectSearches(query, [["code_releases", "sqlite_autoindex_code_releases_2", "repository_id=? AND tag_name=?"]])
    expect(rows(query).map((row) => row.name)).toEqual(["Release 1.3"])
  })

  it("routes a sha to its change by what the change holds, what it landed as and its merge revision (Q8, Q9)", () => {
    const { repositories } = seeded
    const squash = one(
      "SELECT id, repository_id, merge_revision_external_id AS sha FROM code_changes " +
        "WHERE merge_method = 'squash' AND repository_id = ? ORDER BY id LIMIT 1",
      repositories.app,
    )
    const routes = changesOfRevisionSql(repositories.app, String(squash.sha))
    expectSearches(routes, [
      ["code_change_revisions", "code_change_revisions_by_sha", "repository_id=? AND revision_external_id=?"],
      ["code_change_revisions", "code_change_revisions_by_landed", "repository_id=? AND landed_external_id=?"],
      ["code_changes", "code_changes_by_merge_revision", "repository_id=? AND merge_revision_external_id=?"],
    ])
    expect(rows(routes).map((row) => [row.change_id, row.route])).toEqual([[squash.id, 2]])
    const held = one(
      "SELECT r.change_id, r.revision_external_id AS sha FROM code_change_revisions r " +
        "JOIN code_changes c ON c.id = r.change_id WHERE c.merge_method = 'rebase' AND r.repository_id = ? " +
        "ORDER BY r.change_id, r.position LIMIT 1",
      repositories.app,
    )
    expect(rows(changesOfRevisionSql(repositories.app, String(held.sha)))).toContainEqual({
      change_id: held.change_id,
      route: 1,
    })
    expect(() => revisionsByPrefixSql(repositories.app, "a1b2c3")).toThrow("not a revision prefix")
    expect(() => revisionsByPrefixSql(repositories.app, "1234567g")).toThrow("not a revision prefix")
  })
})

// The routes below are written here until their reads land (G4-4, G4-5); each then moves to a builder in
// code-queries.ts and the case plans the builder's text instead.
describe("the questions' routes", () => {
  const [authFrom, authTo] = folder("src/auth/")
  const [hotFrom, hotTo] = folder("src/hot/")

  it("Q1: revisions touching a folder, path first with and without a repository, and time first", () => {
    const { repositories, hotFolder } = seeded
    const withRepo = q(
      "SELECT revision_id, path, committed_at FROM code_revision_files WHERE repository_id = ? AND path >= ? AND path < ? " +
        "AND committed_at >= ? ORDER BY committed_at DESC, revision_id, path",
      repositories.app,
      authFrom,
      authTo,
      0,
    )
    expectSearches(withRepo, [
      ["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path>? AND path<?"],
    ])
    expect(rows(withRepo).length).toBeGreaterThan(0)
    expect(rows(withRepo)).toEqual(unindexed(withRepo))
    expect(rows(withRepo).every((row) => String(row.path).startsWith("src/auth/"))).toBe(true)
    const allRepos = q(
      "SELECT DISTINCT revision_id FROM code_revision_files WHERE repository_id IN (?, ?) AND path >= ? AND path < ? " +
        "ORDER BY revision_id",
      repositories.app,
      repositories.web,
      authFrom,
      authTo,
    )
    expectSearches(allRepos, [
      ["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path>? AND path<?"],
    ])
    expect(rows(allRepos)).toEqual(unindexed(allRepos))
    const since = Number(one("SELECT max(committed_at) - 7 * 86400000 AS at FROM code_revisions").at)
    const count = q(
      "SELECT count(*) AS n FROM (SELECT 1 FROM code_revisions WHERE repository_id = ? AND committed_at >= ? LIMIT 2000)",
      repositories.app,
      since,
    )
    expectSearches(count, [["code_revisions", "code_revisions_by_time", "repository_id=? AND committed_at>?"]])
    const timeFirst = q(
      "SELECT DISTINCT f.revision_id FROM code_revisions r JOIN code_revision_files f ON f.revision_id = r.id " +
        "WHERE r.repository_id = ? AND r.committed_at >= ? AND f.path >= ? AND f.path < ? ORDER BY f.revision_id",
      repositories.app,
      since,
      ...folder(hotFolder),
    )
    expectSearches(timeFirst, [
      ["r", "code_revisions_by_time", "repository_id=? AND committed_at>?"],
      ["f", "sqlite_autoindex_code_revision_files_1", "revision_id=?"],
    ])
    expect(rows(timeFirst).length).toBeGreaterThan(0)
    expect(rows(timeFirst)).toEqual(
      rows(
        q(
          "SELECT DISTINCT revision_id FROM code_revision_files WHERE repository_id = ? AND path >= ? AND path < ? " +
            "AND committed_at >= ? ORDER BY revision_id",
          repositories.app,
          hotFrom,
          hotTo,
          since,
        ),
      ),
    )
  })

  it("Q1: a path without a slash is the file and the folder, two selects joined by UNION ALL", () => {
    const { repositories } = seeded
    const query = q(
      "SELECT revision_id FROM code_revision_files WHERE repository_id = ? AND path = ? " +
        "UNION ALL SELECT revision_id FROM code_revision_files WHERE repository_id = ? AND path >= ? AND path < ?",
      repositories.app,
      "src/auth",
      repositories.app,
      authFrom,
      authTo,
    )
    expectSearches(query, [
      ["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path=?"],
      ["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path>? AND path<?"],
    ])
    const files = filesOf(repositories.app)
    const file = files.filter(({ path }) => path === "src/auth").map(({ revision }) => revision)
    const inside = files.filter(({ path }) => path.startsWith("src/auth/")).map(({ revision }) => revision)
    expect(file.length).toBeGreaterThan(0)
    expect(
      rows(query)
        .map((row) => Number(row.revision_id))
        .toSorted(byNumber),
    ).toEqual([...file, ...inside].toSorted(byNumber))
  })

  it("Q2: changes that touched the paths an issue names, merged before it, newest first", () => {
    const { repositories, hotFolder } = seeded
    const paths = [`${hotFolder}file1.ts`, `${hotFolder}file2.ts`, `${hotFolder}file3.ts`]
    const changes = database
      .prepare("SELECT id, repository_id, merged_at FROM code_changes")
      .all()
      .map((row) => ({ id: Number(row.id), repository: Number(row.repository_id), mergedAt: row.merged_at }))
      .filter(({ repository, mergedAt }) => repository === repositories.app && mergedAt !== null)
    const cutoff = changes.map(({ mergedAt }) => Number(mergedAt)).toSorted(byNumber)[changes.length >> 1] as number
    const touched = new Set(
      database
        .prepare("SELECT change_id, path FROM code_change_files")
        .all()
        .filter((row) => paths.includes(String(row.path)))
        .map((row) => Number(row.change_id)),
    )
    const expected = changes
      .filter(({ id, mergedAt }) => touched.has(id) && Number(mergedAt) <= cutoff)
      .toSorted((x, y) => Number(y.mergedAt) - Number(x.mergedAt) || x.id - y.id)
      .map(({ id }) => id)
    const query = q(
      "SELECT DISTINCT c.id, c.merged_at FROM code_change_files f JOIN code_changes c ON c.id = f.change_id " +
        "WHERE f.repository_id = ? AND f.path IN (?, ?, ?) AND c.merged_at IS NOT NULL AND c.merged_at <= ? " +
        "ORDER BY c.merged_at DESC, c.id",
      repositories.app,
      ...paths,
      cutoff,
    )
    expectSearches(query, [["f", "code_change_files_by_path", "repository_id=? AND path=?"]])
    expect(planOf(query)).toContain("SEARCH c USING INTEGER PRIMARY KEY (rowid=?)")
    expect(expected.length).toBeGreaterThan(1)
    expect(rows(query).map((row) => Number(row.id))).toEqual(expected)
    const merged = q(
      "SELECT id FROM code_changes WHERE account_id = ? AND merged_at >= ? ORDER BY merged_at, id",
      seeded.accounts.a,
      0,
    )
    expectSearches(merged, [["code_changes", "code_changes_by_merged", "account_id=? AND merged_at>?"]])
    expect(rows(merged)).toEqual(unindexed(merged))
  })

  it("Q3: an agent's changes and revisions, one agent or any", () => {
    const { accounts } = seeded
    const named = q(
      "SELECT id FROM code_changes WHERE account_id = ? AND agent = ? AND external_created_at >= ? ORDER BY id",
      accounts.a,
      "codex",
      0,
    )
    expectSearches(named, [
      ["code_changes", "code_changes_by_agent", "account_id=? AND agent=? AND external_created_at>?"],
    ])
    expect(rows(named).length).toBeGreaterThan(0)
    expect(rows(named)).toEqual(unindexed(named))
    // `ORDER BY id` alone makes the planner read every revision of the account by code_revisions_by_account.
    const any = q(
      "SELECT id FROM code_revisions WHERE account_id = ? AND agent IS NOT NULL AND committed_at >= ? " +
        "ORDER BY committed_at DESC, id",
      accounts.a,
      0,
    )
    expectSearches(any, [["code_revisions", "code_revisions_by_agent", "account_id=? AND agent>?"]])
    expect(rows(any)).toEqual(unindexed(any))
  })

  it("Q5, Q16: everything about one change, its relations both ways and the mentions that name it", () => {
    const change = Number(one("SELECT id FROM code_changes WHERE status = 'merged' ORDER BY id LIMIT 1").id)
    for (const [query, search] of [
      [
        q("SELECT id FROM code_reviews WHERE change_id = ? ORDER BY submitted_at", change),
        ["code_reviews", "code_reviews_by_change", "change_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_comments WHERE commentable_type = 'code_change' AND commentable_id = ? " +
            "ORDER BY external_created_at",
          change,
        ),
        ["code_comments", "code_comments_by_parent", "commentable_type=? AND commentable_id=?"],
      ],
      [
        q("SELECT revision_external_id FROM code_change_revisions WHERE change_id = ? ORDER BY position", change),
        ["code_change_revisions", "sqlite_autoindex_code_change_revisions_1", "change_id=?"],
      ],
      [
        q("SELECT path FROM code_change_files WHERE change_id = ? ORDER BY position", change),
        ["code_change_files", "sqlite_autoindex_code_change_files_1", "change_id=?"],
      ],
      [
        q("SELECT id FROM code_relations WHERE from_type = 'code_change' AND from_id = ?", change),
        ["code_relations", "sqlite_autoindex_code_relations_1", "from_type=? AND from_id=?"],
      ],
      [
        q("SELECT id FROM code_relations WHERE to_type = 'code_change' AND to_id = ?", change),
        ["code_relations", "code_relations_by_target", "to_type=? AND to_id=?"],
      ],
      [
        q("SELECT id FROM code_relations WHERE to_type = 'tracker_item' AND to_id = ? AND kind = 'closes'", 1),
        ["code_relations", "code_relations_by_target", "to_type=? AND to_id=? AND kind=?"],
      ],
      [
        q("SELECT id FROM mentions WHERE target_type = 'code_change' AND target_id = ?", change),
        ["mentions", "mentions_by_target_type_target_id", "target_type=? AND target_id=?"],
      ],
    ] as const) {
      expectSearches(query, [search])
      if (search[0] !== "mentions") expect(rows(query)).toEqual(unindexed(query))
    }
    expect(
      rows(q("SELECT id FROM code_comments WHERE commentable_type = 'code_change' AND commentable_id = ?", change)),
    ).not.toEqual([])
  })

  it("Q6: a key named in code texts, by the existing mentions index", () => {
    expectSearches(
      q("SELECT source_type, source_id FROM mentions WHERE kind = 'tracker-key' AND value = ?", "ENG-214"),
      [["mentions", "mentions_by_kind_value", "kind=? AND value=?"]],
    )
  })

  it("Q7: who knows a folder, grouped by author from the covering path index, with and without a repository", () => {
    const { repositories } = seeded
    const [from, to] = folder("src/billing/")
    for (const [scope, params] of [
      ["repository_id = ?", [repositories.app]],
      ["repository_id IN (?, ?)", [repositories.app, repositories.web]],
    ] as const) {
      const query = q(
        `SELECT author_identity_id, count(*) AS n FROM code_revision_files WHERE ${scope} AND path >= ? AND path < ? ` +
          "AND committed_at >= ? GROUP BY author_identity_id ORDER BY author_identity_id",
        ...params,
        from,
        to,
        0,
      )
      const plan = expectSearches(query, [
        ["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path>? AND path<?"],
      ])
      expect(plan.some((line) => line.includes("COVERING INDEX code_revision_files_by_path"))).toBe(true)
      expect(rows(query).length).toBeGreaterThan(0)
      expect(rows(query)).toEqual(unindexed(query))
    }
  })

  it("Q10: agents' changes later reverted", () => {
    const query = q(
      "SELECT c.id FROM code_changes c WHERE c.account_id = ? AND c.agent IS NOT NULL AND c.external_created_at >= ? " +
        "AND EXISTS (SELECT 1 FROM code_relations r WHERE r.to_type = 'code_change' AND r.to_id = c.id " +
        "AND r.kind = 'reverts' AND r.deleted_at IS NULL) ORDER BY c.id",
      seeded.accounts.a,
      0,
    )
    expectSearches(query, [
      ["c", "code_changes_by_agent", "account_id=? AND agent>?"],
      ["r EXISTS", "code_relations_by_target", "to_type=? AND to_id=? AND kind=?"],
    ])
    const reverted = new Set(
      database
        .prepare("SELECT kind, to_type, to_id FROM code_relations")
        .all()
        .filter((row) => row.kind === "reverts" && row.to_type === "code_change")
        .map((row) => Number(row.to_id)),
    )
    const expected = database
      .prepare("SELECT id, account_id, agent FROM code_changes ORDER BY id")
      .all()
      .filter(
        (row) => Number(row.account_id) === seeded.accounts.a && row.agent !== null && reverted.has(Number(row.id)),
      )
      .map((row) => ({ id: row.id }))
    expect(expected.length).toBeGreaterThan(0)
    expect(rows(query)).toEqual(expected)
  })

  it("Q11: changes merged in a window, their times read from the row", () => {
    const query = q(
      "SELECT id FROM code_changes WHERE account_id = ? AND merged_at >= ? AND merged_at < ? ORDER BY id",
      seeded.accounts.a,
      0,
      Number.MAX_SAFE_INTEGER,
    )
    expectSearches(query, [["code_changes", "code_changes_by_merged", "account_id=? AND merged_at>? AND merged_at<?"]])
    expect(rows(query)).toEqual(unindexed(query))
  })

  it("Q12: open changes waiting for my review or my team's", () => {
    const query = q(
      "SELECT c.id FROM code_relations r JOIN code_changes c ON c.id = r.from_id WHERE r.to_type = 'code_identity' " +
        "AND r.to_id IN (?, ?) AND r.kind = 'review-requested' AND r.from_type = 'code_change' " +
        "AND r.deleted_at IS NULL AND c.status = 'open' ORDER BY c.id",
      seeded.me,
      seeded.team,
    )
    expectSearches(query, [["r", "code_relations_by_target", "to_type=? AND to_id=? AND kind=?"]])
    expect(planOf(query)).toContain("SEARCH c USING INTEGER PRIMARY KEY (rowid=?)")
    const open = database
      .prepare("SELECT id FROM code_changes WHERE account_id = ? AND status = 'open' ORDER BY id")
      .all(seeded.accounts.a)
    expect(open.length).toBeGreaterThan(0)
    expect(rows(query)).toEqual(open)
  })

  it("Q13: what went into a release, from its stored contains relations", () => {
    const release = Number(rows(releaseByTagSql(seeded.repositories.app, "v1.3.0"))[0]?.id)
    const query = q(
      "SELECT to_id FROM code_relations WHERE from_type = 'code_release' AND from_id = ? AND kind = 'contains' " +
        "ORDER BY to_id",
      release,
    )
    expectSearches(query, [
      ["code_relations", "sqlite_autoindex_code_relations_1", "from_type=? AND from_id=? AND kind=?"],
    ])
    expect(rows(query)).toHaveLength(30)
  })

  it("Q14: hot files by revisions in a window and their file rows by key, and review comments by time", () => {
    const { repositories } = seeded
    const since = Number(one("SELECT max(committed_at) - 30 * 86400000 AS at FROM code_revisions").at)
    const files = q(
      "SELECT f.path, count(*) AS n FROM code_revisions r JOIN code_revision_files f ON f.revision_id = r.id " +
        "WHERE r.repository_id = ? AND r.committed_at >= ? GROUP BY f.path ORDER BY n DESC, f.path",
      repositories.app,
      since,
    )
    expectSearches(files, [
      ["r", "code_revisions_by_time", "repository_id=? AND committed_at>?"],
      ["f", "sqlite_autoindex_code_revision_files_1", "revision_id=?"],
    ])
    expect(rows(files)).toEqual(unindexed(files))
    // `path IS NOT NULL` would let the planner take code_comments_by_path and read the repository's whole history.
    const comments = q(
      "SELECT path, count(*) AS n FROM code_comments WHERE repository_id = ? AND external_created_at >= ? " +
        "AND +path IS NOT NULL GROUP BY path ORDER BY path",
      repositories.app,
      0,
    )
    expectSearches(comments, [
      ["code_comments", "code_comments_by_repository", "repository_id=? AND external_created_at>?"],
    ])
    expect(rows(comments)).toEqual(unindexed(comments))
  })

  it("Q17: comment word hits join their table by id, the kind filter kept off its index", () => {
    const query = q(
      "SELECT c.id FROM code_comments c " +
        "WHERE c.id IN (SELECT rowid FROM code_comment_words WHERE code_comment_words MATCH ?) " +
        "AND +c.commentable_type = 'code_change' AND c.deleted_at IS NULL ORDER BY c.id",
      "retry",
    )
    const plan = planOf(query)
    expect(plan).toContain("SEARCH c USING INTEGER PRIMARY KEY (rowid=?)")
    expect(plan.some((line) => line.includes("code_comments_by_parent"))).toBe(false)
    expect(rows(query).length).toBeGreaterThan(0)
  })

  it("Q4: each word index of find is read first, its rows by id, the filters kept off their indexes", () => {
    const words: Record<CodeWordIndex, string> = {
      change: '"change"',
      review: '"looks"',
      comment: '"retry"',
      release: '"release"',
    }
    for (const [kind, match] of Object.entries(words) as [CodeWordIndex, string][]) {
      const query = codeWordHitsSql(kind, match, [seeded.accounts.a], 50)
      const plan = planOf(query)
      expect(
        plan.some((line) => /^SCAN \S+ VIRTUAL TABLE INDEX/.test(line)),
        `${kind}: ${plan.join(" | ")}`,
      ).toBe(true)
      expect(plan, kind).toContain("SEARCH x USING INTEGER PRIMARY KEY (rowid=?)")
      expect(plan, kind).toContain("SEARCH r USING INTEGER PRIMARY KEY (rowid=?)")
      expect(
        plan.filter((line) => /^SCAN (?!.* VIRTUAL TABLE)/.test(line) || /USING (COVERING )?INDEX/.test(line)),
        kind,
      ).toEqual([])
      expect(rows(query).length, kind).toBeGreaterThan(0)
    }
  })

  it("Q19: which revisions changed one file", () => {
    const query = q(
      "SELECT revision_id FROM code_revision_files WHERE repository_id = ? AND path = ? ORDER BY committed_at DESC, revision_id",
      seeded.repositories.app,
      "README.md",
    )
    expectSearches(query, [["code_revision_files", "code_revision_files_by_path", "repository_id=? AND path=?"]])
    expect(rows(query).length).toBeGreaterThan(0)
    expect(rows(query)).toEqual(unindexed(query))
  })
})

describe("the lists' routes", () => {
  const page = { limit: 1_000, offset: 0 }
  const scope = () => ({ accountId: seeded.accounts.a, ...page })
  const ids = (query: CodeSql) => rows(query).map((row) => Number(row.id))

  it("changes of a repository by state, newest change first", () => {
    const query = changesListSql({ ...scope(), repositoryIds: [seeded.repositories.app], states: ["open"] })
    expectSearches(query, [["x", "code_changes_by_status", "repository_id=? AND status=?"]])
    const found = rows(query)
    expect(found.length).toBeGreaterThan(0)
    expect(found.every((row) => row.status === "open")).toBe(true)
    const times = found.map((row) => Number(row.external_updated_at))
    expect(times).toEqual([...times].sort((a, b) => b - a))
    expect(found).toEqual(unindexed(query))
  })

  it("changes of an author over every repository, and merged in a window", () => {
    const repositoryIds = [seeded.repositories.app, seeded.repositories.web]
    const byAuthor = changesListSql({ ...scope(), repositoryIds, authorIds: [seeded.me] })
    expectSearches(byAuthor, [["x", "code_changes_by_author", "author_identity_id=?"]])
    expect(ids(byAuthor).length).toBeGreaterThan(0)
    expect(rows(byAuthor)).toEqual(unindexed(byAuthor))
    const at = Number(one("SELECT max(merged_at) AS at FROM code_changes").at)
    const merged = changesListSql({ ...scope(), repositoryIds, merged: { from: at - 30 * 86_400_000, until: at } })
    expectSearches(merged, [["x", "code_changes_by_merged", "account_id=? AND merged_at>? AND merged_at<?"]])
    expect(ids(merged).length).toBeGreaterThan(0)
    expect(rows(merged)).toEqual(unindexed(merged))
  })

  it("revisions of a repository in a window, and of an author", () => {
    const at = Number(one("SELECT max(committed_at) AS at FROM code_revisions").at)
    const inWindow = revisionsListSql({
      ...scope(),
      repositoryIds: [seeded.repositories.app],
      committed: { from: at - 30 * 86_400_000 },
    })
    expectSearches(inWindow, [["x", "code_revisions_by_time", "repository_id=? AND committed_at>?"]])
    expect(ids(inWindow).length).toBeGreaterThan(0)
    expect(rows(inWindow)).toEqual(unindexed(inWindow))
    const byAuthor = revisionsListSql({ ...scope(), repositoryIds: [seeded.repositories.app], authorIds: [seeded.me] })
    expectSearches(byAuthor, [["x", "code_revisions_by_author", "author_identity_id=?"]])
    expect(rows(byAuthor)).toEqual(unindexed(byAuthor))
  })

  it("revisions under a path by their own files and by the files of the changes that hold or merged as them", () => {
    const query = revisionsListSql({ ...scope(), repositoryIds: [seeded.repositories.app], path: "src/auth" })
    expectSearches(query, [
      ["f", "code_revision_files_by_path", "repository_id=? AND path>? AND path<?"],
      ["g", "code_change_files_by_path", "repository_id=? AND path>? AND path<?"],
    ])
    const found = ids(query)
    expect(found.length).toBeGreaterThan(0)
    expect(rows(query)).toEqual(unindexed(query))
    const own = new Set(
      filesOf(seeded.repositories.app)
        .filter(({ path }) => path.startsWith("src/auth/"))
        .map(({ revision }) => revision),
    )
    expect(filesOf(seeded.repositories.app).some(({ path }) => path.startsWith("src/auth0/"))).toBe(true)
    for (const revision of own) expect(found).toContain(revision)
  })

  it("every repository of the account with no filter, by repository and time, and none of another account's", () => {
    const repositoryIds = [seeded.repositories.app, seeded.repositories.web]
    const revisions = revisionsListSql({ ...scope(), repositoryIds })
    expectSearches(revisions, [["x", "code_revisions_by_time", "repository_id=?"]])
    expect(rows(revisions)).toEqual(unindexed(revisions))
    const changes = changesListSql({ ...scope(), repositoryIds })
    expectSearches(changes, [])
    expect(ids(changes).length).toBeGreaterThan(0)
    expect(rows(changes)).toEqual(unindexed(changes))
    const other = { accountId: seeded.accounts.b, repositoryIds, ...page }
    expect(ids(changesListSql(other))).toEqual([])
    expect(ids(revisionsListSql(other))).toEqual([])
    expect(ids(releasesListSql(other))).toEqual([])
  })

  it("releases of a repository newest first", () => {
    const query = releasesListSql({ ...scope(), repositoryIds: [seeded.repositories.app] })
    expectSearches(query, [["x", "code_releases_by_time", "repository_id=?"]])
    expect(ids(query).length).toBeGreaterThan(0)
    expect(rows(query)).toEqual(unindexed(query))
  })

  it("an author by login in any letter case, by id or by e-mail", () => {
    const query = identitiesSql(seeded.accounts.a, "USER3")
    expectSearches(query, [
      ["code_identities", "code_identities_by_login", "account_id=? AND login_folded=?"],
      ["code_identities", "sqlite_autoindex_code_identities_1", "account_id=? AND external_id=?"],
      ["code_identities", "code_identities_by_email", "email=?"],
    ])
    expect(ids(query)).toHaveLength(1)
    expect(ids(identitiesSql(seeded.accounts.a, "user3@example.com"))).toEqual(ids(query))
    // A signature keeps its address as written; its key is the address in lower case.
    expect(ids(identitiesSql(seeded.accounts.a, "User21@Example.com"))).toHaveLength(1)
  })
})

describe("the sync's and the purge's routes", () => {
  it("each reads by the index planned for it", () => {
    const { accounts, repositories } = seeded
    const cases: [CodeSql, Search][] = [
      [
        q(
          "SELECT id FROM code_sync_queue WHERE account_id = ? AND given_up_at IS NULL " +
            "ORDER BY priority, order_at DESC, id LIMIT 1",
          accounts.a,
        ),
        ["code_sync_queue", "code_sync_queue_next", "account_id=?"],
      ],
      [
        q("SELECT id FROM code_sync_queue WHERE repository_id = ?", repositories.app),
        ["code_sync_queue", "code_sync_queue_by_repository", "repository_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_sync_queue WHERE account_id = ? AND repository_id = ? AND task = ? AND external_id = ?",
          accounts.a,
          repositories.app,
          "change",
          "50000",
        ),
        [
          "code_sync_queue",
          "sqlite_autoindex_code_sync_queue_1",
          "account_id=? AND repository_id=? AND task=? AND external_id=?",
        ],
      ],
      [
        q("SELECT id FROM code_ref_heads WHERE ref_id = ? AND ended_at IS NULL", 1),
        ["code_ref_heads", "code_ref_heads_current", "ref_id=?"],
      ],
      [
        q("SELECT id FROM code_ref_heads WHERE ref_id = ? ORDER BY observed_at DESC", 1),
        ["code_ref_heads", "code_ref_heads_by_ref", "ref_id=?"],
      ],
      [
        q("SELECT id FROM code_ref_heads WHERE revision_id = ?", 1),
        ["code_ref_heads", "code_ref_heads_by_revision", "revision_id=?"],
      ],
      [
        q("SELECT id FROM code_ref_heads WHERE revision_external_id = ? AND revision_id IS NULL", "ab"),
        ["code_ref_heads", "code_ref_heads_unresolved", "revision_external_id=?"],
      ],
      [
        q("SELECT id FROM code_refs WHERE account_id = ?", accounts.a),
        ["code_refs", "code_refs_by_account", "account_id=?"],
      ],
      [
        q("SELECT id FROM code_refs WHERE repository_id = ? AND external_id = ?", repositories.app, "refs/heads/main"),
        ["code_refs", "sqlite_autoindex_code_refs_1", "repository_id=? AND external_id=?"],
      ],
      [
        q("SELECT id FROM code_revisions WHERE account_id = ?", accounts.a),
        ["code_revisions", "code_revisions_by_account", "account_id=?"],
      ],
      [
        q("SELECT id FROM code_revisions WHERE author_identity_id = ? ORDER BY committed_at", 3),
        ["code_revisions", "code_revisions_by_author", "author_identity_id=?"],
      ],
      [
        q("SELECT id FROM code_revisions WHERE committer_identity_id = ?", 3),
        ["code_revisions", "code_revisions_by_committer", "committer_identity_id=?"],
      ],
      [
        q("SELECT revision_id FROM code_revision_parents WHERE parent_id = ?", 3),
        ["code_revision_parents", "code_revision_parents_by_parent", "parent_id=?"],
      ],
      [
        q(
          "SELECT revision_id FROM code_revision_parents WHERE repository_id = ? AND parent_external_id = ?",
          repositories.app,
          "ab",
        ),
        ["code_revision_parents", "code_revision_parents_by_sha", "repository_id=? AND parent_external_id=?"],
      ],
      [
        q(
          "SELECT revision_id FROM code_revision_parents WHERE repository_id = ? AND parent_id IS NULL AND boundary_at IS NULL",
          repositories.app,
        ),
        ["code_revision_parents", "code_revision_parents_unresolved", "repository_id=?"],
      ],
      [
        q("SELECT parent_id FROM code_revision_parents WHERE revision_id = ? ORDER BY position", 3),
        ["code_revision_parents", "sqlite_autoindex_code_revision_parents_1", "revision_id=?"],
      ],
      [
        q("SELECT revision_id FROM code_revision_files WHERE author_identity_id = ?", 3),
        ["code_revision_files", "code_revision_files_by_author", "author_identity_id=?"],
      ],
      [
        q("SELECT id FROM code_identities WHERE account_id = ? AND login_folded = ?", accounts.a, "user1"),
        ["code_identities", "code_identities_by_login", "account_id=? AND login_folded=?"],
      ],
      [
        q("SELECT id FROM code_identities WHERE email = ?", "user3@example.com"),
        ["code_identities", "code_identities_by_email", "email=?"],
      ],
      [
        q("SELECT id FROM code_identities WHERE account_id = ? AND external_id = ?", accounts.a, "1000"),
        ["code_identities", "sqlite_autoindex_code_identities_1", "account_id=? AND external_id=?"],
      ],
      [
        q("SELECT id FROM code_repositories WHERE account_id = ? AND external_id = ?", accounts.a, "101"),
        ["code_repositories", "sqlite_autoindex_code_repositories_1", "account_id=? AND external_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_changes WHERE repository_id = ? AND status = 'open' ORDER BY external_updated_at DESC",
          repositories.app,
        ),
        ["code_changes", "code_changes_by_status", "repository_id=? AND status=?"],
      ],
      [
        q("SELECT id FROM code_changes WHERE author_identity_id = ? ORDER BY external_created_at", 3),
        ["code_changes", "code_changes_by_author", "author_identity_id=?"],
      ],
      [
        q("SELECT id FROM code_changes WHERE merged_by_identity_id = ?", 3),
        ["code_changes", "code_changes_by_merger", "merged_by_identity_id=?"],
      ],
      [
        q("SELECT change_id FROM code_change_revisions WHERE revision_id = ?", 3),
        ["code_change_revisions", "code_change_revisions_by_revision", "revision_id=?"],
      ],
      [
        q("SELECT id FROM code_reviews WHERE author_identity_id = ? ORDER BY submitted_at", 3),
        ["code_reviews", "code_reviews_by_author", "author_identity_id=?"],
      ],
      [
        q("SELECT id FROM code_reviews WHERE account_id = ? AND external_id = ?", accounts.a, "1-r0"),
        ["code_reviews", "sqlite_autoindex_code_reviews_1", "account_id=? AND external_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_comments WHERE account_id = ? AND commentable_type = ? AND commentable_external_id = ? " +
            "AND commentable_id IS NULL",
          accounts.a,
          "code_change",
          "50000",
        ),
        [
          "code_comments",
          "code_comments_unresolved",
          "account_id=? AND commentable_type=? AND commentable_external_id=?",
        ],
      ],
      [
        q("SELECT id FROM code_comments WHERE review_id = ?", 3),
        ["code_comments", "code_comments_by_review", "review_id=?"],
      ],
      [
        q("SELECT id FROM code_comments WHERE author_identity_id = ? ORDER BY external_created_at", 3),
        ["code_comments", "code_comments_by_author", "author_identity_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_comments WHERE repository_id = ? AND path = ? AND external_created_at >= ?",
          repositories.app,
          "src/hot/file1.ts",
          0,
        ),
        ["code_comments", "code_comments_by_path", "repository_id=? AND path=? AND external_created_at>?"],
      ],
      [
        q(
          "SELECT id FROM code_comments WHERE account_id = ? AND kind = ? AND external_id = ?",
          accounts.a,
          "line",
          "1-l0",
        ),
        ["code_comments", "sqlite_autoindex_code_comments_1", "account_id=? AND kind=? AND external_id=?"],
      ],
      [
        q("SELECT id FROM code_releases WHERE repository_id = ? ORDER BY published_at DESC", repositories.app),
        ["code_releases", "code_releases_by_time", "repository_id=?"],
      ],
      [
        q("SELECT id FROM code_releases WHERE author_identity_id = ?", 3),
        ["code_releases", "code_releases_by_author", "author_identity_id=?"],
      ],
      [
        q("SELECT id FROM code_releases WHERE account_id = ? AND external_id = ?", accounts.a, "1-r0"),
        ["code_releases", "sqlite_autoindex_code_releases_1", "account_id=? AND external_id=?"],
      ],
      [
        q("SELECT id FROM code_relations WHERE account_id = ?", accounts.a),
        ["code_relations", "code_relations_by_account", "account_id=?"],
      ],
      [
        q(
          "SELECT id FROM code_relations WHERE account_id = ? AND to_type = ? AND target_external_ref = ? AND to_id IS NULL",
          accounts.a,
          "tracker_item",
          "github/a/issue/900",
        ),
        ["code_relations", "code_relations_unresolved", "account_id=? AND to_type=? AND target_external_ref=?"],
      ],
      [
        q("SELECT id FROM code_mention_pending WHERE source_type = ? AND source_id = ?", "code_revision", 3),
        ["code_mention_pending", "sqlite_autoindex_code_mention_pending_1", "source_type=? AND source_id=?"],
      ],
      [
        q("SELECT id FROM code_changes WHERE repository_id = ? AND number = ?", repositories.app, 1),
        ["code_changes", "sqlite_autoindex_code_changes_2", "repository_id=? AND number=?"],
      ],
      [
        q("SELECT id FROM code_changes WHERE account_id = ?", accounts.a),
        ["code_changes", "sqlite_autoindex_code_changes_1", "account_id=?"],
      ],
    ]
    for (const [query, search] of cases) expectSearches(query, [search])
  })

  it("drains the code mention queue by id, with no sort", () => {
    expect(planOf(q("SELECT source_type, source_id FROM code_mention_pending ORDER BY id LIMIT 500"))).toEqual([
      "SCAN code_mention_pending",
    ])
  })

  it("walks ancestry by the parents' key and the revisions' rowid", () => {
    const plan = planOf(
      q(
        "WITH RECURSIVE walk(id) AS (SELECT ? UNION SELECT p.parent_id FROM code_revision_parents p " +
          "JOIN walk w ON p.revision_id = w.id JOIN code_revisions r ON r.id = p.parent_id " +
          "WHERE ? IS NULL OR r.generation IS NULL OR r.generation >= ? LIMIT ?) " +
          "SELECT EXISTS (SELECT 1 FROM walk WHERE id = ?) AS found",
        100,
        null,
        null,
        100_000,
        3,
      ),
    )
    expect(plan).toContain("SEARCH p USING INDEX sqlite_autoindex_code_revision_parents_1 (revision_id=?)")
    expect(plan).toContain("SEARCH r USING INTEGER PRIMARY KEY (rowid=?)")
  })

  it("leaves no index of the code tables without a case", () => {
    const indexes = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'code\\_%' ESCAPE '\\' ORDER BY name",
      )
      .all()
      .map((row) => String(row.name))
    expect(indexes.length).toBeGreaterThan(40)
    expect(indexes.filter((name) => !asserted.has(name))).toEqual([])
  })
})
