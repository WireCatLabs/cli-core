import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { seedCodeStore } from "../../testing/code-store.js"
import { migrate } from "../migrations.js"
import { openCache } from "../open.js"
import { openStore } from "../store.js"
import { ENTITY_TABLES, isEntityType, orphanPointers } from "./entity-types.js"
import { INDEX_CODES } from "./meeting-index-values.js"

const sources = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(ts|sql)$/.test(file) && !file.endsWith(".test.ts") && !file.endsWith(".generated.ts"))
    .map((file) => readFileSync(join(directory, file), "utf8"))

const POINTER_LITERALS = [
  /\b\w+_type\s*(?:=|IN\s*\()\s*((?:'\w+'\s*,?\s*)+)/g,
  /\b\w+_type, \w+_id\) VALUES \(('\w+')/g,
  /\b\w+Type: "(\w+)"/g,
]

describe("the entity types a pointer may hold", () => {
  it("include every type the store's code and triggers write or compare", () => {
    const written = new Set<string>()
    const texts = [
      ...sources("src/store").map((text) => ({ text, old: false })),
      ...sources("drizzle").map((text) => ({ text, old: true })),
    ]
    for (const { text, old } of texts)
      for (const pattern of POINTER_LITERALS)
        for (const match of text.matchAll(pattern))
          for (const type of (match[1] ?? "").match(/\w+/g) ?? []) {
            // Meeting FTS queue kinds are a separate closed registry, not polymorphic entity pointers.
            if (/^indexable_type\b/.test(match[0]) && Object.hasOwn(INDEX_CODES, type)) continue
            // A calendar entry's `event_type` is Google's kind of event, not a pointer.
            if (/^(event_type|eventType)\b/.test(match[0])) continue
            // A record relation's `target_type` of `ref` is the envelope's external id not matched yet, not a pointer.
            if (type === "ref" && /^target_type\b/.test(match[0])) continue
            // The agents' type until store version 78, which rewrote it to `agent`; migrations keep their words.
            if (type === "bot" && old) continue
            written.add(type)
          }

    expect(written.size).toBeGreaterThan(10)
    expect([...written].filter((type) => !isEntityType(type))).toEqual([])
  })

  it("keeps meeting search discriminators separate from polymorphic entity pointers", () => {
    expect(INDEX_CODES).toHaveProperty("meeting_chat_message")
    expect(INDEX_CODES).toHaveProperty("meeting_summary")
    expect(isEntityType("meeting_chat_message")).toBe(false)
    expect(isEntityType("meeting_summary")).toBe(false)
  })

  it("count a pointer still waiting for its row as no orphan: a code comment or relation before its target", async () => {
    const database = await openCache(join(mkdtempSync(join(tmpdir(), "entity-")), "store.db"))
    migrate(database)
    seedCodeStore(database, { revisions: 40, changes: 30, releasesPerRepository: 1 })
    expect(database.prepare("SELECT count(*) AS n FROM code_relations WHERE to_id IS NULL").get()?.n).toBeGreaterThan(0)
    expect(orphanPointers(database).filter(({ table }) => table.startsWith("code_"))).toEqual([])
    database.exec("UPDATE code_comments SET commentable_id = 999999 WHERE id = (SELECT min(id) FROM code_comments)")
    expect(orphanPointers(database)).toContainEqual(
      expect.objectContaining({ table: "code_comments", pointer: "commentable", count: 1, known: true }),
    )
    database.close()
  })

  it("each name a table keyed by id", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "entity-")), "store.db")
    await (await openStore({ path })).close()
    const database = await openCache(path)
    const keyed = (table: string) =>
      database.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'id' AND pk = 1").get(table) !== undefined
    expect(Object.values(ENTITY_TABLES).filter((table) => !keyed(table))).toEqual([])
    database.close()
  })
})
