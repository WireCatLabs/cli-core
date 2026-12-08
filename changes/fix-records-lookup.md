### Fixed

- **The shared CRM command that lists the records under a phone number is `records lookup --file -`**, not
  `records by-phone --phone-file -` (3.17.5): "by-phone" is not a verb and `--phone-file` not a flag of the command
  vocabulary, so a CRM CLI that mounted it failed its command lint. No CLI on npm shipped the old name. A recording
  rule asks `records lookup`, and a CRM CLI without it still gets the one-contact fallback.
