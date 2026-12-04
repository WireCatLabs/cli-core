### Added

- **`engineMissing` from `@wirecat/cli-core/documents`:** the sentence that says why a file was not read for want of a
  reader package and what fixes it, so a CLI that reports a skipped PDF names the fix instead of only the package.

### Fixed

- **`search all` reads Slack.** The registry had no `slack` entry: slk writes its entry only when it signs in, so a
  store filled from a Slack export skipped every Slack account ("unknown provider — run its CLI once") and refused
  `--source slack`. `slack` is now seeded as a messenger, `slk` its alias and command, as Telegram, MAX and WhatsApp
  are.
- **A statement line, a payment, an invoice, an order and a contract are dated by the day they happened.** The
  `business` lane of `search all` gave each hit the time of its last change, so every row of a bank statement import
  carried the import time and a question about March found nothing from March. A hit's `timestamp` is now its
  statement date, payment date, issue date, order date or signing date, at noon UTC so it is the same day in every
  time zone; a row with no date keeps its last change. Hits of the same score are ordered by that day too.
- **An `.xlsx` written by openpyxl is read.** openpyxl names its worksheets from the package root
  (`Target="/xl/worksheets/sheet1.xml"`), which Open Packaging allows; the reader refused every such target as an
  outside part. A target starting with one `/` now resolves from the package root; a scheme, `//`, a backslash or a
  path that climbs out of the package is still refused.
