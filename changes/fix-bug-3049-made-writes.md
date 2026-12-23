### Changed — may break callers

- **`EventStore` has a new method, `moveEntry`**: an entry leaves one calendar and is saved on another in one transaction.
  A store of your own must add it; `eventStoreContract` has a case for it.
- **An event the provider made and the local store did not save now fails with `invalid_response`**, as the other writers
  do, and not with the store's own code (`provider_unavailable` for a locked store). `details.reason` is still the store's.

### Fixed

- **A write that was made is no longer reported as one to try again.** When a step after a CRM, calendar, content or
  tracker write failed (saving it, or a lookup such as whose client a new contact is), the error could be a plain store
  or network error, some marked `retryable`, and repeating the command wrote it a second time. Every such error now says
  what was made, with `sent: true`, `retryable: false` and the `operation_id`.
- **An event moved to another calendar is never missing from both in the local store** when saving the move fails.
- **An `events import` that stops part way is journaled as `sent`, with its error code**, not as `failed`, once it
  made at least one event. An event that was imported and not saved is in `details.imported` and named in `details.unsaved`, no
  longer in `details.failed`.
