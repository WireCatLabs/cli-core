### Added

- **`linkedin` is a built-in provider, kept like an import.** A LinkedIn CLI can write `envelopeOfLinkedin`'s people,
  messages (kind `linkedin`) and documents under `linkedin:<member id>`, and they show where an `import:` account's do:
  the people list, `search all`, `--source` lists and account groups. LinkedIn has no live chat engine, so its
  accounts are import-only (`imported`): a records import may write messages there, and no sync coverage is asked of
  them. Its label is "LinkedIn".
- **`manifestVerify` takes `headers`, the same function the `api` group gets.** `session start` and
  `session status --check` then send what the service needs beside the sign-in, such as LinkedIn's `Linkedin-Version`,
  without which LinkedIn answers 426.
