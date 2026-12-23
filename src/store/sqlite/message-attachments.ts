import type { Attachment } from "../../domain/models.js"
import type { CacheDatabase } from "../driver.js"
import { dropUnusedVectors } from "./vector-index.js"

/** What the messenger says about a file, its kind apart: that column is never empty. */
const DESCRIBED = [
  "mime",
  "name",
  "title",
  "url",
  "size",
  "width",
  "height",
  "duration",
  "provider_ref",
  "name_folded",
  "contact",
]
/** What was read from its bytes. */
const READ = [
  "text",
  "normalized_text",
  "extraction",
  "extractor",
  "extraction_error",
  "content_sha256",
  "extracted_at",
]
const emptied = (columns: readonly string[]) => columns.map((column) => `${column} = NULL`).join(", ")

const OF_MESSAGE = "attachable_type = 'message' AND attachable_id = ?"

/** Drops the pieces of `type` made from these rows, and the vectors only they used, in the caller's write. */
export const dropChunksOf = (database: CacheDatabase, type: string, ids: readonly number[]): void => {
  if (ids.length === 0) return
  const hashes = database
    .prepare(
      `DELETE FROM chunks WHERE chunkable_type = ? AND chunkable_id IN (SELECT value FROM json_each(?))
         RETURNING content_hash AS hash`,
    )
    .all(type, JSON.stringify(ids))
    .map(({ hash }) => String(hash))
  dropUnusedVectors(database, hashes)
}

interface Held {
  id: number
  position: number
  kind: string
  name: string | null
  size: number | null
  width: number | null
  height: number | null
}

export const heldAttachments = (database: CacheDatabase, messagePk: number): Held[] =>
  database
    .prepare(`SELECT id, position, kind, name, size, width, height FROM attachments WHERE ${OF_MESSAGE}`)
    .all(messagePk) as unknown as Held[]

const differs = (held: string | number | null, given: string | number | undefined) =>
  held !== null && given !== undefined && held !== given

/**
 * Before an edited message's files are written over the held ones by position: a position that now holds another file
 * forgets the old one, with where it was saved and what was read from it, and positions past the end go. Files are told
 * apart by what both copies say. Two copies of one edit may measure a picture differently, so its size and dimensions
 * count only in a `newer` edit. An empty list says nothing: an edit event may carry only the text.
 */
export const forgetReplacedFiles = (
  database: CacheDatabase,
  held: readonly Held[],
  given: readonly Attachment[],
  { newer, now }: { newer: boolean; now: number },
): void => {
  if (given.length === 0) return
  const replaced: number[] = []
  const gone: number[] = []
  for (const file of held) {
    const next = given[file.position]
    if (!next) gone.push(file.id)
    else if (
      file.kind !== next.kind ||
      differs(file.name, next.name) ||
      ((newer || file.kind !== "photo") && differs(file.size, next.size)) ||
      (newer && (differs(file.width, next.width) || differs(file.height, next.height)))
    )
      replaced.push(file.id)
  }
  if (replaced.length + gone.length === 0) return
  dropChunksOf(database, "image", [...replaced, ...gone])
  const forget = database.prepare(
    `UPDATE attachments SET ${emptied([...DESCRIBED, ...READ, "local_path"])}, updated_at = ? WHERE id = ?`,
  )
  for (const id of replaced) forget.run(now, id)
  const drop = database.prepare("DELETE FROM attachments WHERE id = ?")
  for (const id of gone) drop.run(id)
}

/** A deleted message's files keep only their kind, and where a saved copy is on disk. */
export const emptyAttachments = (database: CacheDatabase, messagePk: number, now: number): void => {
  dropChunksOf(
    database,
    "image",
    heldAttachments(database, messagePk).map(({ id }) => id),
  )
  database
    .prepare(`UPDATE attachments SET ${emptied([...DESCRIBED, ...READ])}, updated_at = ? WHERE ${OF_MESSAGE}`)
    .run(now, messagePk)
}
