### Fixed

- **Every search reads a question by any of its content words.** `search notes`, the documents list, `search events`,
  `search meetings` (with `--model` too), `tasks list` and `posts search` needed every word of "where did Anastasia go
  in Valencia?", so a question found nothing that `search all` and `search memories` found. They now find what holds
  some of its content words, as those do; `--quick` and `--exact` still read every word. The
  [parity table](../docs/search/query-language.md#одинаково-во-всех-поисках) has no question gap left.
- **`search all` searches memories for `exact:` and `body:`.** The memories lane was refused with the name lanes'
  "found by the words of their names and text only", though `search memories` answers both.
- **`search all` says when memories were searched by words only**, as it says for notes and events (`memories by words
  only: …`; `memories.meaningSkipped` in the answer).
- **A query of dates alone lists no "not searched" lane it could not ask.** `search all 'date:[2024-03-01 TO
  2024-04-01}'` printed eight lines for people, tags, projects, organizations, memories, posts, CRM and business
  records, which read words only. They are named now only when `--only` asks for them (`SearchAllRequest.named` says
  which, for a caller that fills `only` itself), in text and JSON alike.
