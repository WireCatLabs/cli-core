### Added

- **`activities create --subject deal:crm:<id>` and `lead:crm:<id>` reach a deal or lead by the CRM's id**, as
  `person:crm:<id>` already did for a contact, so a comment goes on a record the local copy does not keep (a `mine`
  sync leaves most of them out). The CLI's writer checks that the CRM has the record. A record the copy keeps answers
  with its copy's reference, as before.

### Fixed

- **A deal or lead the copy does not hold names the `crm:` form.** `activities create --subject lead:<n>` with a
  missing `lead:<n>` now says that a lead by the CRM's id is `lead:crm:<id>`, and the store calls a missing deal or
  lead "the record", not "the deal". `lead:<n>` is still the copy's reference only: the copy's numbers and the CRM's ids
  differ, so a fallback to the CRM's id would put a comment on another lead.
