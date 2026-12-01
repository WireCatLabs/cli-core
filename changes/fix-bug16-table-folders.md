### Added

- **A folder of tables is one import.** `envelopeOfFolder(files, { source })` reads every `.csv` and `.json` file of a
  folder as one envelope of one account, the type from each file's name (`people.csv`, `companies.csv`, `deals.csv`,
  `tableTypeOfFile`), organizations first, then people, then projects. A relation between files resolves in the same
  run, and a dry run checks every file in one transaction. An unknown name refuses the whole folder before anything is
  written. `envelopeOfJsonRows` reads a JSON array of rows keyed by the template's columns as that type's sheet, and
  `isJsonRows` tells such a file from an envelope. `TablePlace` carries the `file`, so every refusal names its file,
  line and column. `envelopeOfRows` is what the CSV and JSON readers share.

### Fixed

- **A person's e-mails and phones in a sheet split on `|`.** `marta@acme-test.org|mq@acme-test.org` was one value that
  read as no address, so the person was linked by neither. One value stays a value, so a sheet read before keeps its
  fingerprints.
- **People a records import made are its account's people.** `people.people(provider, { account })` read only
  identities an account had seen in a chat or mail, and an import's people are never seen that way, so a search of
  people by account (wcat `search people`) found none of them. It now also reads the contacts of the account's live
  person records, so imports made before this version are found too, and a deleted record's person is not.
