import { INTERNAL_NOTES } from "../domain/providers.js"
import type { FoundNote } from "./notes-search.js"
import type { SearchAllRecordItem } from "./search-all.js"

/** A note or document the notes lane found, as a `search all` hit. */
export const noteLaneItem = (hit: FoundNote): SearchAllRecordItem => ({
  kind: hit.kind ?? "note",
  ref: hit.ref,
  provider: hit.provider ?? "notes",
  account: hit.account ?? hit.folder_id ?? INTERNAL_NOTES,
  ...(hit.url ? { url: hit.url } : {}),
  title: hit.title,
  timestamp: hit.updated_at,
  text: hit.excerpt,
  ...(hit.text_length === undefined ? {} : { textLength: hit.text_length }),
  ...(hit.dated_inside ? { datedInside: hit.dated_inside } : {}),
  ...(hit.author === undefined ? {} : { from: { name: hit.author, ref: null } }),
  foundBy: hit.found_by,
})
