### Added

- **`records lookup` answers when each record last changed** (`updated_at`), next to when it was made.

### Fixed

- **A recording rule passes over an open deal nobody touched for three months.** An open deal the CRM last changed
  over 90 days before the call now counts as a closed deal, so a fresh open lead, or the contact, gets the note
  instead. Portals leave abandoned deals open, and one call's note went on such a deal over two fresh leads.
- **`activities create --subject` names every form by the CRM's id**: `deal:crm:<id>`, `lead:crm:<id>` (where the
  CRM has leads), `person:crm:<id>` and `organization:crm:<id>`.
