### Added

- **Payments, bank statement lines and tasks are found by meaning.** `embedBusinessRecords` gives each live payment,
  statement line and task one chunk, cut from its own fields (names, amount with currency, dates, status, reference,
  description, comments), and embeds it with the chosen text model; a sync calls it as it calls `embedEvents`, and
  `left` says more is waiting. `search all`'s `business` lane then finds payments and statement lines by meaning as well
  as by words (`business.by`, `business.meaningSkipped`), and a new `tasks` lane finds the owner's tasks by the words of
  their title, key and description and by meaning (`tasks.by`). See the
  [query language](../docs/search/query-language.md).
