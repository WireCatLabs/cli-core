import { describe, expect, it } from "vitest"
import type { ResolvedNode } from "../search/lucene/resolved.js"
import { createStemmer } from "../search/stem.js"
import { migrate } from "./migrations.js"
import { matchingPks, matchQuery } from "./sqlite/lucene.js"
import { openSqlite } from "./sqlite/open.js"
import { matching, newestHits } from "./sqlite/search.js"
import { nearestChunks, readiness } from "./sqlite/vectors.js"

const opened = async () => {
  const sqlite = await openSqlite(":memory:")
  migrate(sqlite.database)
  return { ...sqlite, now: () => 0 }
}

const planOf = (context: Awaited<ReturnType<typeof opened>>, sql: string, params: unknown[]) =>
  context.database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[]))
    .map((row) => String(row.detail))

/** The shape the benchmark found slow: the index searched again for every message row, by its rowid. */
const perRow = (plan: string[]) => plan.some((line) => /VIRTUAL TABLE INDEX \d+:=/.test(line))

describe("the search query plan", () => {
  it("**reads the text index once**, not once per message, with text and chat filters", async () => {
    const context = await opened()
    const where = matching(context, {
      account: { provider: "telegram", account: "1" },
      chatId: "-100",
      text: "valencia",
    })
    const { sql, params } = newestHits(context, where, 21).toSQL()

    expect(perRow(planOf(context, sql, params))).toBe(false)
    context.database.close()
  })

  it("**reads the stems and words once** for a stemmed search, and never scans every message", async () => {
    const context = await opened()
    context.database.exec(
      `INSERT INTO accounts (id, provider, external_id, created_at,updated_at) VALUES (1, 'telegram', '1', 0,0)`,
    )
    context.database.exec(
      `INSERT INTO chats (id, account_id, external_id, kind, updated_at,created_at) VALUES (1, 1, '-100', 'group', 0,0)`,
    )
    const statements: { sql: string; params: unknown[] }[] = []
    const recording = {
      ...context,
      database: {
        ...context.database,
        prepare: (sql: string) => {
          const statement = context.database.prepare(sql)
          return {
            ...statement,
            all: (...params: never[]) => {
              statements.push({ sql, params })
              return statement.all(...params)
            },
          }
        },
      },
    }
    const account = { provider: "telegram", account: "1" }
    const span = { start: 0, end: 0 }
    const word = (value: string) => ({
      kind: "predicate" as const,
      field: "text",
      operator: "term" as const,
      value,
      span,
    })
    const root = {
      kind: "boolean" as const,
      clauses: [
        { occur: "must" as const, node: word("квартира") },
        { occur: "must" as const, node: word("сдали") },
      ],
      span,
    }
    const stemmer = createStemmer()
    await matchQuery(recording as never, { root, accounts: [account], limit: 20, stemmer })
    await matchQuery(recording as never, {
      root,
      accounts: [account],
      chat: { account, chatId: "-100" },
      limit: 20,
      stemmer,
    })

    // Per search: the exact page, the candidates in the index's order, then the rest from the stems.
    const searches = statements.filter(({ sql }) => /message_stems MATCH/.test(sql))
    expect(searches).toHaveLength(6)
    for (const { sql, params } of searches) {
      const plan = planOf(context, sql, params)
      expect(perRow(plan), plan.join("\n")).toBe(false)
      // The messages are read by key from the index sets, never walked by account or chat; the order reads an index.
      const reads = plan.filter((line) => / m\b/.test(line))
      if (/INDEXED BY messages_by_id_scope/.test(sql))
        expect(reads).toEqual([expect.stringMatching(/^SEARCH m USING COVERING INDEX messages_by_id_scope \(id=\?/)])
      else expect(reads).toEqual(["SEARCH m USING INTEGER PRIMARY KEY (rowid=?)"])
    }
    context.database.close()
  })

  it("**joins the word rarity scores** in a search across chats, never scans them once per row", async () => {
    const context = await opened()
    const statements: { sql: string; params: unknown[] }[] = []
    const recording = {
      ...context,
      database: {
        ...context.database,
        prepare: (sql: string) => {
          const statement = context.database.prepare(sql)
          return {
            ...statement,
            get: (...params: never[]) => statement.get(...params),
            all: (...params: never[]) => {
              statements.push({ sql, params })
              return statement.all(...params)
            },
          }
        },
      },
    }
    const span = { start: 0, end: 0 }
    const word = (value: string) => ({
      kind: "predicate" as const,
      field: "text",
      operator: "term" as const,
      value,
      span,
    })
    const root = {
      kind: "boolean" as const,
      clauses: ["квартира", "сдали"].map((value) => ({ occur: "should" as const, node: word(value) })),
      span,
    }
    const account = { provider: "telegram", account: "1" }
    const stemmer = createStemmer()
    await matchQuery(recording as never, {
      root,
      accounts: [account],
      limit: 20,
      perChat: 20,
      rareWordsFirst: true,
      stemmer,
    })

    const ranked = statements.filter(({ sql }) => sql.includes("PARTITION BY m.chat_id"))
    expect(ranked).toHaveLength(1)
    const [{ sql, params }] = ranked as [(typeof statements)[number]]
    expect(sql).toContain("rarity")
    // A scalar subquery inside the second window read the whole set once per row: 18 minutes on 954k messages.
    const plan = planOf(context, sql, params)
    expect(
      plan.filter((line) => /\bSCAN rarity\b/.test(line)),
      plan.join("\n"),
    ).toEqual([])
    context.database.close()
  })

  it("**lists own messages by chat and `outgoing`**, never by reading every message row of the account", async () => {
    const context = await opened()
    context.database.exec(`
      INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'telegram', '1', 0, 0);
      INSERT INTO chats (id, account_id, external_id, kind, updated_at, created_at) VALUES
        (1, 1, '-100', 'group', 0, 0), (2, 1, '-200', 'group', 0, 0);
      INSERT INTO messages (id, account_id, chat_id, external_id, outgoing, sent_at, deleted_at, text, source,
        created_at, updated_at)
      VALUES (1, 1, 1, '1', 1, 100, NULL, 'a', 'sync', 0, 0), (2, 1, 1, '2', 0, 100, NULL, 'b', 'sync', 0, 0),
        (3, 1, 2, '3', 1, 300, NULL, 'c', 'sync', 0, 0), (4, 1, 2, '4', 1, 300, 5, 'd', 'sync', 0, 0),
        (5, 1, 2, '5', 1, 50, NULL, 'e', 'sync', 0, 0);
    `)
    const statements: string[] = []
    const recording = {
      ...context,
      database: {
        ...context.database,
        prepare: (sql: string) => {
          statements.push(sql)
          return context.database.prepare(sql)
        },
      },
    }
    const span = { start: 0, end: 0 }
    const mine = { kind: "predicate" as const, field: "from", operator: "term" as const, value: "me", span }
    const since = {
      kind: "predicate" as const,
      field: "date",
      operator: "term" as const,
      value: "x",
      span,
      resolution: { date: { lower: 100, lower_inclusive: true } },
    }
    const pks = (root: ResolvedNode) =>
      matchingPks(recording as never, { root, accounts: [{ provider: "telegram", account: "1" }], limit: 20 }, 100)

    expect(pks({ ...mine, resolution: { outgoing: true } })?.sort()).toEqual([1, 3, 5])
    const dated = {
      kind: "boolean" as const,
      clauses: [
        { occur: "must" as const, node: { ...mine, resolution: { outgoing: true } } },
        { occur: "must" as const, node: since },
      ],
      span,
    }
    expect(pks(dated as ResolvedNode)?.sort()).toEqual([1, 3])

    const keys = statements.filter((sql) => /^SELECT m\.id /.test(sql))
    expect(keys).toHaveLength(2)
    for (const sql of keys) {
      const plan = context.database
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1 as never))
        .map((row) => String(row.detail))
      expect(plan, plan.join("\n")).toContainEqual(
        expect.stringMatching(
          /^SEARCH m USING INDEX messages_by_chat_id_outgoing_sender_identity_id \(chat_id=\? AND outgoing=\?\)/,
        ),
      )
    }
    context.database.close()
  })

  it("would notice the slow shape", async () => {
    const context = await opened()
    const forced = `SELECT m.id FROM chats c CROSS JOIN messages m CROSS JOIN messages_fts f
                    WHERE m.chat_id = c.id AND f.rowid = m.id AND messages_fts MATCH ? AND c.external_id = ?`

    expect(perRow(planOf(context, forced, ['"valencia"', "-100"]))).toBe(true)
    context.database.close()
  })
})

describe("the readiness a conversation search reports", () => {
  it("**reads only the chat's chunks**, never every chunk of the store", async () => {
    const context = await opened()
    context.database.exec(`
      INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'telegram', '1', 0, 0);
      INSERT INTO chats (id, account_id, external_id, kind, updated_at, created_at) VALUES (1, 1, '-100', 'group', 0, 0);
      INSERT INTO conversation_state (chat_id, enabled_at, built_at, algorithm_version, current_build) VALUES (1, 0, 1, 1, 1);
    `)
    const statements: { sql: string; params: unknown[] }[] = []
    const { orm } = context
    const dialect = (orm as unknown as { dialect: { sqlToQuery: (query: unknown) => (typeof statements)[number] } })
      .dialect
    const recording = {
      ...context,
      orm: {
        get: (query: unknown) => {
          statements.push(dialect.sqlToQuery(query))
          return orm.get(query as never)
        },
      },
    }

    readiness(recording as never, 1, "e5-small", [])

    expect(statements).toHaveLength(4)
    for (const { sql, params } of statements) {
      const plan = planOf(context, sql, params)
      expect(plan, plan.join("\n")).not.toContain("SEARCH k USING INDEX sqlite_autoindex_chunks_1 (chunkable_type=?)")
    }
    context.database.close()
  })
})

const BIG = ["chunks", "chunk_messages", "messages", "conversation_messages", "conversations", "embeddings"]

/** What makes a plan slow on a big store, whatever its data: a big table walked, or the chunks led by their kind alone. */
const slowLines = (plan: string[]) =>
  plan.filter(
    (line) =>
      BIG.some((table) => new RegExp(`^SCAN ${table}\\b|^SCAN \\w+ .*\\b${table}\\b`).test(line)) ||
      /USING (COVERING )?INDEX sqlite_autoindex_chunks_1 \(chunkable_type=\?\)$/.test(line),
  )

const ownerBlockOf = (context: Awaited<ReturnType<typeof opened>>) => {
  const statements: { sql: string; params: unknown[] }[] = []
  const dialect = (
    context.orm as unknown as { dialect: { sqlToQuery: (query: unknown) => (typeof statements)[number] } }
  ).dialect
  const recording = {
    ...context,
    orm: {
      all: (query: unknown) => {
        statements.push(dialect.sqlToQuery(query))
        return []
      },
    },
  }
  // Without an index to ask, it reads before its first await: the statements are all recorded when this returns.
  void nearestChunks(recording as never, 1, {
    model: "e5-small",
    limit: 5,
    query: new Float32Array(4),
    fromOwner: true,
  })
  const found = statements.find(({ sql }) => /SELECT DISTINCT k\.id FROM/.test(sql))
  if (!found) throw new Error("no owner block query")
  return found
}

describe("the owner block of a meaning search", () => {
  it("**has no planner statistics** to change its plan: what an empty store plans, a big one plans too", async () => {
    const context = await opened()
    const stats = context.database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()

    expect(stats, "a store with ANALYZE stats needs them injected here before plans can be trusted").toBeUndefined()
    context.database.close()
  })

  it("**finds the owner's chunks from the owner's messages**, never from every chunk of the store", async () => {
    const context = await opened()
    const { sql, params } = ownerBlockOf(context)
    const plan = planOf(context, sql, params)

    expect(slowLines(plan), plan.join("\n")).toEqual([])
    expect(plan.join("\n")).toMatch(/SEARCH m USING (COVERING )?INDEX messages_by_sender_identity_id/)
    context.database.close()
  })
})
