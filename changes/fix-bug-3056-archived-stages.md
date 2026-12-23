### Added

- **A CRM manifest can name the field that marks a stage archived**, `pipelines.<kind>.stages.archived`, and
  `CrmStage` has `archived`.

### Fixed

- **`deals close` no longer moves a deal to an archived won or lost stage** in a CRM whose manifest names that field.
