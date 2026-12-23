### Fixed

- **A comment or task a manifest CRM made is no longer reported as failed when a read after it fails.** The CLI's own
  `create` and `complete` functions may ask the service more once the write is answered. An error there now has
  `sent: true` and `retryable: false`, and the send journal records the write as `sent`.
