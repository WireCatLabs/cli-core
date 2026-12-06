### Fixed

- **Removing an account with its data undoes the merges its names caused.** `account remove --delete-data` (and a
  store purge) used to keep every identity of the account whose person stayed, so an import with wrong names, such as
  a Slack export that gave colleagues the owner's name, kept its wrong merges after the corrected export was imported
  again. Now a link only ingest or a rule made stays only on the owner, or as the last identity of a person something
  else points at, and a person's own search chunk no longer keeps the person. Links the owner or an agent made stay
  as before. To fix a bad import: `account remove --delete-data`, then import again
  ([ACCOUNT-REMOVAL.md](docs/dev/ACCOUNT-REMOVAL.md#what-the-command-does)).
