### Added

- **An adapter's `chats` can say that its list leaves chats out** (`omits`, on `ChatsPage`), such as archived ones. Such
  a list marks no chat as left, so `store clear --left` does not delete their history.

### Fixed

- **`messages delete` of several messages that stops part way takes the deleted ones out of the local copy**, when the
  adapter names them in `details.deleted`. The command still fails with the messenger's reason.
