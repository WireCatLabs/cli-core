### Added

- **A sheet names a message's or an event's people by e-mail, phone, profile page or handle.** A `sender`,
  `recipients`, `attendees`, `organizer` or `counterpart` cell takes `email:<address>` or a bare address (`Name
  <address>` keeps the name), `phone:<+number>` or a bare `+`/`00` number, `url:<page>` or a bare `http(s)://` page, or
  `handle:<name>`. The sheet (CSV, JSON rows or a folder) then carries a person record keyed by the normalised
  identifier (`email:zorvia@acme-test.org`), matched or made as a person row with that identifier is, so a
  `messages.csv` of addresses imports with no `people.csv`, a re-import is `unchanged`, and a later people sheet with
  the same e-mail links to the same person. A plain word stays a record key, as before.
- **A person an import made with no name takes the first name a later matched record gives.**

### Fixed

- **`records templates show message|event --format json` imports as it is**: one `email` message or `meeting` event
  with the person records it names, not every kind's fields at once.
