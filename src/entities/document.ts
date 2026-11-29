import * as v from "valibot"
import { about, count, id, reference, text, time } from "./fields.js"

/** A file kept elsewhere — Google Drive, a notes folder, a message. */
export const document = v.strictObject({
  ref: reference,
  id,
  title: v.nullable(text),
  url: v.nullable(text),
  mime: v.optional(text),
  size: v.optional(count),
  source_modified_at: about(v.nullable(time), "When its source last changed it."),
  stored_at: about(v.optional(v.nullable(time)), "When the store last read it; not the source's time."),
  owners: v.optional(v.array(text)),
})
