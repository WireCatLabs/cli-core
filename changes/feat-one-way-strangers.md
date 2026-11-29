### Changed — may break callers

- **Someone who writes to you in a private chat you never answered is a stranger now**, as the owner ruled on
  2026-11-29. The people list treats Telegram, WhatsApp and MAX private chats the way it already treats mail: a
  private chat ties a person only once you wrote there, a deleted message too. Until then they leave the `person`
  kind for `stranger` (`no-tie`), and come back with your first reply. A reply in any messenger, mail you wrote them,
  a meeting, a CRM deal, the address book, a small group, a task, or a mark you set yourself keeps them a person. A
  private chat with no message from them yet, as a messenger's chat list or a contact gives, still ties them. Bots
  stay apart as before. Store version 80 adds triggers that rework a person's kind when their private chat gets
  your first message or loses your last one, and when you set or remove an alias or a private note; it is additive,
  `minCompatible` stays 79. Every stored kind is worked out again once on the first list after the upgrade.
- **A new tie, `marked`: what you set on a contact yourself.** Your alias for them, a private note about them, or
  "this is a person" (`people.moveToPerson`) keeps them out of strangers. It does not overrule a bot. A caller that
  covers every value of `PERSON_TIES` or of a person's `ties` gets one more.
