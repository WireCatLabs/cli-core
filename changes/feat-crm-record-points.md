### Added

- **A recording rule's `deliver: crm` writes on the call's own CRM record, or on one it chooses among the records
  under the client's number, never on a guess.** A meeting source may give `SourceMeeting.crmRecord`, the record the
  provider itself bound the call to (Bitrix24's `CRM_ENTITY_TYPE`), and the note goes there. Without it, core asks the
  CRM's CLI with the new shared command `records find --phone-file -` (`CrmSource.findByPhone`, mounted with
  `live: ["phone"]`), once a run for each number, the number on stdin. Among the records it answers, core picks the
  latest open lead made by an hour after the call, else the one contact. Otherwise the place is skipped as
  `ambiguous`, with the records found, or as `no CRM record`. A CRM CLI without the command still gets the client's
  one contact in WireCat's copy, and the run log says why. Each write names in `by` which rule chose its record.
- **`recordings rules test --crm <tool>/<profile>`** shows, for each recording, the record a note would go on in that
  CRM, and the rule's own CRM places show theirs too. It asks the CRM and writes nothing.

### Changed

- **A CRM note starts with the call it is about:** `Заметка по звонку 7 декабря, 14:05 МСК (<manager>), WireCat:`
  for a rule in Russian, `Note on the call of December 7, 14:05 MSK (<manager>), WireCat:` otherwise, in the call's
  own zone (the portal's for Bitrix24) or else this computer's, then a blank line and the note. The rule's name no
  longer ends the note.
