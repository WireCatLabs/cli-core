### Fixed

- **Removing an account with its data undoes the merges its names caused.** `account remove --delete-data` (and a
  store purge) used to keep every identity of the account whose person stayed, so an import with wrong names, such as
  a Slack export that gave colleagues the owner's name, kept its wrong merges after the corrected export was imported
  again. Now a merge by a name, an address or an account goes with the account. An identity the owner or an agent
  linked stays as before, and so does the one identity of a person something else points at. A person's own search
  chunk no longer keeps the person. To fix a bad import: `account remove --delete-data`, then import again
  ([ACCOUNT-REMOVAL.md](../docs/dev/ACCOUNT-REMOVAL.md#what-the-command-does)).
