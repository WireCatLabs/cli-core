import { describe, expect, it } from "vitest"
import { migrate } from "../migrations.js"
import { scoped, scopedContext } from "./candidate-cut.js"
import { MAIL, MESSAGES } from "./lucene-fields.js"
import { openSqlite } from "./open.js"

const opened = async () => {
  const { database } = await openSqlite(":memory:")
  migrate(database)
  database.exec(`
    INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'telegram', '1', 0, 0);
    INSERT INTO chats (id, account_id, external_id, kind, updated_at, created_at) VALUES (1, 1, '-100', 'group', 0, 0);
    INSERT INTO messages (id, account_id, chat_id, external_id, sender_identity_id, outgoing, sent_at, text, source,
      created_at, updated_at)
    VALUES (1, 1, 1, '1', NULL, 1, 100, 'a', 'sync', 0, 0), (2, 1, 1, '2', NULL, 0, 100, 'b', 'sync', 0, 0),
      (3, 1, 1, '3', NULL, NULL, 100, 'c', 'sync', 0, 0), (4, 1, 1, '4', NULL, 1, 200, 'd', 'sync', 0, 0);
  `)
  return database
}

const planOf = (database: Awaited<ReturnType<typeof opened>>, sql: string, params: unknown[] = []) =>
  database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[]))
    .map((row) => String(row.detail))

describe("candidates read from the indexes", () => {
  it("**tests `outgoing` in its own index**, so a `from:me` page never reads a candidate's row", async () => {
    const database = await opened()
    const statement =
      "WITH d(id) AS (SELECT value FROM json_each(?)) SELECT m.id AS id FROM d CROSS JOIN messages m JOIN chats c ON c.id=m.chat_id WHERE m.id=d.id AND m.deleted_at IS NULL AND (m.outgoing = 1) ORDER BY m.id"
    const rewritten = scoped(database, MESSAGES, statement)
    expect(rewritten).toBeDefined()
    expect(rewritten).not.toContain("m.outgoing")
    const plan = planOf(database, rewritten as string, ["[1,2,3,4]"])
    const reads = plan.filter((line) => /^SEARCH (m|o) /.test(line))
    expect(reads, plan.join("\n")).toEqual([
      "SEARCH m USING COVERING INDEX messages_by_id_scope (id=?)",
      expect.stringMatching(
        /^SEARCH o (EXISTS )?USING COVERING INDEX messages_by_chat_id_outgoing_sender_identity_id \(chat_id=\? AND outgoing=\? AND sender_identity_id=\? AND rowid=\?\)/,
      ),
    ])
    const ids = (sql: string) =>
      database
        .prepare(sql)
        .all("[1,2,3,4]")
        .map(({ id }) => Number(id))
    // A NULL sender and a NULL `outgoing` answer as the row does.
    expect(ids(rewritten as string)).toEqual([1, 4])
    expect(ids(rewritten as string)).toEqual(ids(statement))
    // A prohibited clause is `NOT coalesce(<test>,0)`: a NULL `outgoing` is kept by both.
    const others = statement.replace("(m.outgoing = 1)", "NOT coalesce((m.outgoing = 1),0)")
    expect(ids(scoped(database, MESSAGES, others) as string)).toEqual([2, 3])
    expect(ids(others)).toEqual([2, 3])
    database.close()
  })

  it("**reads a mail context set from the scope index**, unless it needs a column only the row holds", async () => {
    const database = await opened()
    const senders = `SELECT r.id FROM ${MAIL.rows} r WHERE r.id IN (SELECT value FROM json_each(?)) AND (r.sender_identity_id IN (SELECT value FROM json_each(?)) OR r.id IN (SELECT email_id FROM email_recipients WHERE identity_id IN (SELECT value FROM json_each(?))))`
    const one = (corpus: typeof MAIL, sql: string) => scopedContext(database, corpus, [{ sql, params: [] }])[0]?.sql
    const mail = one(MAIL, senders) as string
    expect(mail).toContain("FROM emails INDEXED BY emails_by_id_scope) r ")
    expect(planOf(database, mail, ["[1]", "[1]", "[1]"])).toContainEqual(
      "SEARCH emails USING COVERING INDEX emails_by_id_scope (id=?)",
    )
    // A mail's time is `coalesce(sent_at, received_at)`, which the index does not hold.
    const dated = `SELECT r.id FROM ${MAIL.rows} r WHERE r.id IN (SELECT value FROM json_each(?)) AND (r.sent_at >= ?)`
    expect(one(MAIL, dated)).toBe(dated)

    const messages = `SELECT r.id FROM messages r WHERE r.id IN (SELECT value FROM json_each(?)) AND (r.chat_id IN (SELECT value FROM json_each(?)))`
    expect(one(MESSAGES, messages)).toBe(
      messages.replace("FROM messages r ", "FROM messages r INDEXED BY messages_by_id_scope "),
    )
    database.close()
  })
})
