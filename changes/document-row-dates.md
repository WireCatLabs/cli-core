### Added

- **A search hit of a long note or document says how much text it has.** Hits of `search all` and `search notes`
  carry `text_length` when the excerpt is only a part of the text, so an app can offer the command that reads the
  rest. The compact page can draw one record under a row (`under` takes a record as well as a list), as wcat draws a
  hit's `read` command.

### Fixed

- **A document edited after a period it records is found in that period.** A Sheet of payments edited in October
  dropped out of `date:[2026-07-01 TO 2026-09-30]` though its rows are dated in that quarter, and that is the window a
  `search all` page offers for a question about July to September. Now a `date:` window of up to 400 days also keeps a
  note or a document edited after the window when one of its lines is dated inside it: a Sheet row or a line holding
  `2026-07-15` or `15.07.2026` (day first), or a line under a heading that holds one. Slash dates (`07/08/2026`)
  count for nothing, since they read as either month. An open window (`date<2026-10-01`), a `NOT date:` and a
  document edited before the window still read only the document's own date, so `date:today` does not bring back
  every plan that names today. The check reads the documents of the window's years once a search: 0.2–0.35 s on
  1,534 documents.
- **The hit shows the rows of the period, not the document's first rows.** Under such a window the excerpt shows the
  lines dated inside it, those holding more of the asked words first, and the hit carries `dated_inside`, how many
  such lines it has. A question that names a period ("payments from July to September") shows the dated lines that
  hold an asked word, ranks the document as inside the period as it ranks a message written then, and keeps the
  matched passage when no dated line holds an asked word.
