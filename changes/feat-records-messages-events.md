### Added

- **A records import takes messages and events of any kind, not only SMS and calls.** A `message` is of kind `sms`,
  `chat`, `email`, `linkedin`, `whatsapp`, `facebook` or `other`. It names its conversation (`thread`), its `sender`
  and its `recipients` (person records), and may carry a `subject`. It lands as a chat of the import's account: a
  dialog, or a group once more than one other person is in it. The sender is the author identity, so
  `search messages` and the person's context read it as that person's message. An `event` of kind `meeting`,
  `calendar` or `other` lands in the account's calendar named by `fields.calendar` (`imported` when left out). It
  links to its `attendees` and its `organizer`, so `events list person:` lists it. `phone` is required only for an SMS
  or a call. Import-only providers stay the rule: a message under `telegram` is still refused.
- **A person record is matched by `profile_url` and `handle` too.** A profile page is read without `www.`, a tracking
  query key, the fragment or a trailing `/` and kept as a `profile-url` identity, so another account's record with the same page
  links to the same person. A handle is a user name at the source, matched within its own account. A name never
  matches.
- **Messages and events have tables and templates** (`recordTemplate("message", "csv")`), and a person sheet takes an
  `organization` column as a shortcut for `member-of`.
- **A vCard keeps `NOTE` and reads `TITLE` as the person's position.** Under an import-only provider (`import`,
  `phone`), the note is also a document about the person, so `search all` finds its words.
