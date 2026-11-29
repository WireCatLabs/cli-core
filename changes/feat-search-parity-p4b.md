### Added

- **One query syntax in every search** (search parity, owner's rule of 2026-11-29: every source is searched the same
  way).
  - `posts search` reads the query language: `pricing -draft` leaves out the posts holding "draft" instead of finding
    them, `pricing OR refunds` finds either, and `"a phrase"` keeps its words in order.
  - `search meetings` takes wildcards as messages do: `budg*` finds the words it begins, and `*cast*` or `te?m` the
    words of the meetings the pattern matches. A regex is still refused.
  - `memories search` takes OR, NOT and `-word` beside `scope:`, `"a phrase"` with its words in order, and `word*`.
  - `search all` leaves out the deals, leads, CRM files, tracker issues and business records holding a word after NOT
    or `-`, instead of skipping those sources with a refusal.
  - A deal or a lead is found by the start of a word from one letter when that word is the whole query, as every other
    source finds it.
- **People and notes fold names as every other search.**
  - `people list` finds a person by the name the owner gave their contact, and a person added by hand by their name in
    any letter case and script: «анна» finds «Анна Каренина».
  - A meeting's participants are found with ё and accents aside: «семен» finds «Семён», `jose` finds "José".
  - `notes list --search`, `contacts list notes:` and annotations find a note still waiting for its index by any piece
    of it in any letter case and script, as they find an indexed one.

### Fixed

- **`notes list --search` over documents** finds a piece of a document's title or file name, and the start of a word
  of its text, no longer a piece inside a word of its text, which in a long body was mostly noise. The
  `document_trigrams` index is no longer written.
- **A search never writes to the store:** the meeting search by words and meaning no longer refreshes the meeting
  index itself; a sync does, and passages not indexed yet are reported as pending.
- **A question's meeting passages found both ways vote once,** as notes and deals fuse theirs, so passages found by
  words alone are not buried.
- **Calendar event titles rank as note titles do:** a title holding the words whole comes first, a word's start or a
  piece inside one after every hit the words found.
