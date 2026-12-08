### Changed — may break callers

- **`readonly` now stops only a change of the source, and the MCP read tool runs everything else.** What changes only
  the owner's computer counts as a read for a `readonly` level and for an MCP server's `<cli>_read`: a download into a
  folder (`messages download`), an export, a transcription or embeddings even by a cloud model, the derived data
  (`attachments extract`, `conversations rebuild|embed|links`, `mentions rebuild`) and local metadata (contact notes,
  aliases and links, tags, tasks, saved searches, chat tracking, `mentions confirm|reject`). So tg's
  `messages download` under `permissions.messages readonly` runs over MCP as it runs in a terminal. So do
  `chats rules set|unset` (the bot's too): a group's moderation rules change no chat, and `chats moderate` acts on them
  only under its own permission (owner, 2026-12-08); an agent still needs `mcp.authority`, and `<PREFIX>_READ_ONLY` still
  refuses them. Still refused: a write on the service, any other authority change, a command that destroys or replaces
  local data (new marker `destroysLocalData`: `store reset|clear|import|migrate|decrypt`, `store copies delete`), and a call to another
  service that is not marked `processesElsewhere`. `deny`, the read-only lock (`<PREFIX>_READ_ONLY`), agent path guards and
  `mcp serve --permission` work as before. `commands info` shows the key a CLI declares in `permission`, not only a
  messenger's. Owner's decision of 2026-12-08, replacing the rulings of 2026-10-27 and 2026-11-14.
- **A local change answers through `<cli>_read`, lean like every read.** Tags, tasks, notes, `attachments update`,
  `conversations links add`, `chats rules set|unset` and the other local writes now run through the read tool, whose answers leave out empty
  and null fields (`tasks release` no longer shows `claimed_by: null`). A skill or agent that called them through
  `<cli>_write` is refused there and told to use `<cli>_read`. `syncAfterInstallCases`'s `refusedUnderReadOnly` must
  now name a change of the source.

### Added

- **`changesSource`, `changesSourceAt` and `staysLocalAt`** say whether a command changes the source, as `readonly`
  and the MCP read tool judge it. **`destroysLocalData`** marks a local write that deletes or replaces the owner's
  data, and **`processesElsewhere`** a call to another service that only processes what it is sent.
  `BaseEnvironment.permissionKeyOf` gives the key a command path is judged by.
