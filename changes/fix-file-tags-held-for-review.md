### Changed — may break callers

- **`notes.replaceFileTags` holds a tag that needs review instead of failing the import.** A file tag too close to
  an existing label (`budgets` beside `budget`, score 0.65 or more) used to throw `tag-review.required` and fail the
  whole import, on every sync, with no way for the owner to clear it. Now that tag is held: not created, not put on
  the note. The file's other tags are stored, and the method answers `{ tags, held: [{ tag, similar }] }` instead of
  the bare tag list, so the importer can report it. Tags that differ only by case were never affected: they are one
  tag.
