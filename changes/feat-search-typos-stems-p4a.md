### Added

- **Typos and other word forms are found beyond chat messages** (search parity, owner's rule of 2026-11-29: every
  source is searched the same way).
  - `search meetings` corrects a word no passage holds to the nearest spelling the meetings hold, in Cyrillic too
    (`бюджте` finds «бюджет»), ranked with the garbled spellings, after the typed form and its other forms. A word some
    passage holds is never corrected, and `exact:` corrects nothing.
  - `memories search` finds other forms of a word (`packed` finds "packing") and corrects a typo once the typo
    vocabulary holds the memories' words. Hits come whole word first, then word start, then other forms, then a
    corrected spelling, newest first within each.
  - `tasks list text:` finds other forms of a title's or description's words (`text:packed` finds "Packing the
    boxes"). A quoted phrase still matches as written.
  - The typo vocabulary now holds the words of mail, notes, documents, events, meetings, memories, tasks, tracker
    issues, content posts, CRM files and transcripts beside the messages'. `store migrate`, `store rebuild` and
    `store recover` add them. Each source corrects only to words it holds itself. Mail adds only words two mails
    share, which keeps out ids and encoded parts. Words of digits or over 24 letters are left out. Searches of
    notes, documents, events and mail do not correct typos with it yet.
