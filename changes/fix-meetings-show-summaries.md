### Fixed

- **`meetings show` prints its summaries in the text output, not only under `--json`.** Each summary is a row with
  its source (`rule:1/note`), day, title and overview, then its whole text (a note a recordings rule wrote is
  `content`), and its sections and next steps on indented lines below. Who took part is one row each (name, email,
  role, person). `meetings summary` draws its summaries the same way. The text is one line, as every text in this
  output is, so it cannot pass for a line of the answer's own. Wherever this text is drawn under an untrusted mark,
  the summary stays between the run's markers. The other lists (transcripts, chat, attachments, documents) still
  print their count; `--json` has them whole.
- **The built-in `crm-note` prompt (en and ru) asks for three things a review of real notes found missing.** It
  takes the next step from the end of the call (who, what, when, through which channel; a time that changed is the
  last one, marked to confirm). It no longer marks a number as doubtful when the call confirms it again, and it checks
  numbers against each other (profit is not above turnover, payback is price divided by profit). It writes only what
  was said in the call and leaves out personal requests unrelated to the deal. Notes already written keep the old
  text; `rules run --replace` writes them again with the new prompt.
