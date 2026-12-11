import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { loadLance, modelFolder } from "../store/lance/lance-vectors.js"
import type { StoreContext } from "../store/sqlite/open.js"
import { indexRowsSql } from "../store/sqlite/vector-index.js"
import { saveVectors } from "../store/sqlite/vectors.js"

/** A store path in a new folder whose shared config chooses `backend`. */
export const storeWithBackend = (backend: "sqlite" | "lancedb", prefix = "lance-"): string => {
  const path = join(mkdtempSync(join(tmpdir(), prefix)), "wirecat.db")
  chooseBackend(path, backend)
  return path
}

export const chooseBackend = (store: string, backend: "sqlite" | "lancedb"): void =>
  writeFileSync(join(dirname(store), "config.json"), JSON.stringify({ vector_backend: backend }))

const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648 - 0.5
}

export const unitVectors = (dims: number, seed = 7) => {
  const next = seeded(seed)
  return () => {
    const vector = Float32Array.from({ length: dims }, next)
    const norm = Math.hypot(...vector)
    return vector.map((value) => value / norm)
  }
}

/**
 * `count` messages with one chunk and one vector each, in `chats` chats of one account, sent one second apart from
 * `from`; a run with another `tag` adds new ones beside them. The chat and message ids it made.
 */
export const addMessages = (
  context: StoreContext,
  {
    model,
    dims,
    count,
    chats = 4,
    from = 1_000_000,
    tag = "m",
    vector,
  }: {
    model: string
    dims: number
    count: number
    chats?: number
    from?: number
    tag?: string
    vector: () => Float32Array
  },
) => {
  const { database } = context
  const id = (sql: string, ...values: (string | number | null)[]) => Number(database.prepare(sql).get(...values)?.id)
  database.exec("BEGIN IMMEDIATE")
  try {
    const account = id(
      `INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', 'a1', 1, 1)
        ON CONFLICT DO UPDATE SET updated_at = 1 RETURNING id`,
    )
    const chatIds = Array.from({ length: chats }, (_, n) =>
      id(
        `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
          VALUES (?, ?, 'group', 1, 1, 1) ON CONFLICT DO UPDATE SET updated_at = 1 RETURNING id`,
        account,
        `c${n}`,
      ),
    )
    const vectors: { hash: string; vector: Float32Array }[] = []
    const messages: number[] = []
    for (let n = 0; n < count; n++) {
      const chat = chatIds[n % chats] as number
      const at = from + n * 1_000
      const message = id(
        `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'x', 'fixture', 1, 1) RETURNING id`,
        chat,
        account,
        `${tag}${n}`,
        at,
      )
      messages.push(message)
      const hash = `h-${tag}-${n}`
      vectors.push({ hash, vector: vector() })
      database
        .prepare(
          `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash,
            account_id, occurred_at, created_at, updated_at) VALUES ('message', ?, 0, 0, 1, ?, ?, ?, 1, 1)`,
        )
        .run(message, hash, account, at)
    }
    saveVectors(context, model, dims, vectors)
    database.exec("COMMIT")
    return { account, chats: chatIds, messages }
  } catch (error) {
    database.exec("ROLLBACK")
    throw error
  }
}

const key = (row: Record<string, unknown>) =>
  [row.id, row.kind, row.account, row.chat, row.occurred_at, row.hash].map((value) => String(value)).join("|")

/** The rows the store derives for `model` now, as keys. */
export const expectedRows = (context: StoreContext, model: string, dims: number): string[] =>
  context.database
    .prepare(indexRowsSql(model, dims, "ORDER BY k.id"))
    .all()
    .map(key)
    .sort()

/** The rows `model`'s LanceDB folder holds, as keys. */
export const heldRows = async (store: string, model: string): Promise<string[]> => {
  const { lancedb } = await loadLance()
  const connection = (await lancedb.connect(modelFolder(store, model))) as unknown as {
    openTable(name: string): Promise<{
      query(): { select(columns: string[]): { toArray(): Promise<Record<string, unknown>[]> } }
    }>
    close(): void
  }
  try {
    const table = await connection.openTable("vectors")
    const rows = await table.query().select(["id", "kind", "account", "chat", "occurred_at", "hash"]).toArray()
    return rows.map(key).sort()
  } finally {
    connection.close()
  }
}
