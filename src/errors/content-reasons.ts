import { type Entry, validation } from "./sftp-reasons.js"

/** Posts and pages: their sync, their writes, and a channel that publishes on create. */
export const CONTENT: Entry[] = [
  validation(
    "content.unlisted-held",
    "a content id list would mark too much deleted, the sign-in read only part, or the site moved; nothing was",
  ),
  validation("content.conflict", "the post changed at the source since the last sync; sync, then write again"),
  validation("content.lossy-body", "the post's text holds blocks or embeds Markdown does not keep; --replace-body"),
  validation("content.schedule-past", "a post is scheduled for a time to come, not one that passed"),
  validation("content.already-published", "a published post cannot be scheduled; unpublish it first"),
  [
    "content.still-scheduled",
    "outcome_unknown",
    "a publish was sent, and the source still holds the post as scheduled; look at its date there",
  ],
  validation("content.empty", "a write names no field to set"),
  ["content.get-unsupported", "configuration_error", "the source cannot read one post, author or term by its id"],
  validation("content.write-unsupported", "the source does not take this write, such as a deletion past the trash"),
  validation("content.attachment", "a post carries one link, image or video, each a readable address or file"),
  validation(
    "content.visibility",
    "the visibility is missing where the channel requires one, or is not one it offers; details.values lists them",
  ),
  validation("content.text-twice", "the text is given twice: --text or --text-file, one of the two"),
]
