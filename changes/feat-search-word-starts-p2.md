### Fixed

- **A search finds the words a typed word begins from 3 letters, in every engine** (owner's ruling, 2026-11-29:
  every entity is searched the same way). `ana` finds «Anastasia» in messages, mail, notes, documents and events,
  and in tracker issues, deals, CRM files and content posts. Messages, mail, tracker and deals needed 4 letters
  before; notes, documents and events never matched a word's start. Inside a longer query a function word (`для`,
  `the`, `and`, `for`, `with`) stays whole, so `for fine` does not find «format» and `with` there no longer finds
  «without»; typed alone, `and` finds «Andrew» as `an` and `andr` do. In messages and mail a
  bare word's start also reaches file names and file text. `--exact` is unchanged: whole words only, no starts
  ([query language](../docs/search/query-language.md#формы-слов)).
- **1–2 letters that are the whole query match the start of a word** (owner's ruling, 2026-11-29): `an` finds
  «Anna» in messages, mail, notes, documents, events, tracker issues, CRM files and content posts. Inside a longer
  query such a word stays whole.
- **Hits come whole word first, then the words it begins, then the word's other forms**, newest first within each,
  in messages, mail, notes and documents. A word's start used to rank below the stem forms.
- **`notes list --search`, annotations and contact notes answer 1–2 characters** with the start of a word instead
  of refusing them, and a note still waiting to be indexed is matched by its title as well as its text.
