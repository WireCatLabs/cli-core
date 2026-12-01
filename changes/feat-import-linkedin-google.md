### Added

- **A LinkedIn archive and a Google Contacts CSV read as records.** `envelopeOfLinkedin(files, …)` takes the
  "Download your data" zip or its files: connections become people by their profile page with their company as an
  organization, `messages.csv` and invitations with a note become messages of kind `linkedin`, and every other table
  a document, so search reads it. Both forms of `Connections.csv` load, the one LinkedIn writes from 2026-12-20
  without address, company or title too. `envelopeOfGoogleContacts(text, …)` reads the current and the older Google
  CSV: addresses and numbers (` ::: ` lists), organization and title, notes searchable as a vCard's. `detectExport`
  names the kind of a file, folder or zip by shape only, and `ingestLinkedin` and `ingestGoogleContacts` import in one
  call. Every row or file left out is an issue with its file and line
  ([records envelope](../docs/storage/records-envelope.md#native-exports)).
