### Fixed

- **A recording rule that writes to Notion, Attio or HubSpot runs the tool with the profile in the rule.** Core took
  the tools' environment prefixes from a list of its own (`NOTION`, `ATTIO`, `HUBSPOT`), while the tools read
  `WCNOTION_PROFILE`, `WCATTIO_PROFILE` and `WCHUBSPOT_PROFILE`. So a shell that set one of them could send the note
  to that profile instead. Delivery and transcription at the source now take the prefix from `WIRECAT_TOOLS`, the one
  list of WireCat tools, and drop the profile variable under the tool's old prefix too (`legacyEnvPrefix`), for the
  CLIs that move to a `WC` prefix.

### Added

- **beeline in `WIRECAT_TOOLS`.** "Works with" and the first run now name it beside pbx.
