### Added

- **An agent's read of messages, chats and other records over MCP leaves out the fields that have no value.** For a
  command that answers a record entity (a message, a chat, a contact, a hit, a note or document, a deal, a person, a
  task, a meeting, an event, an attachment), inside each record with a `ref`, nested ones too, a `null`, an empty list
  or object, and the `false` of a flag whose absence already says `false` (`sender_is_me`, `starred`, `bulk`,
  `new_sender`, `deleted`…) are left out. A flag that can be unknown keeps its `false` (`read`, `flagged`, `outgoing`,
  `is_bot`, `muted`, `archived`); `0` and `""` stay, and so do `provider` and `account`. A report, a check or a count
  (`doctor`, `contacts check`, `stats chats retention`, `tasks agenda`) and an empty result list keep every field, so
  `profiles: []`, `registries: []`, `rows: []` and `tasks: []` still answer. 20 short messages of one chat went from
  6,837 to 5,187 characters. `page`, `next` and `meta` stay whole, and the answer still matches the envelope `_read`
  declares. A write keeps its whole receipt (a `null` there says what was cleared), and `--json`, `--full` and
  `--json=a,b` on the command line answer as before, so WireCat Desktop and scripts see no change.
- **`@wirecat/cli-core/mcp` exports `answered`, `DEFAULT_OUTPUT_BYTES` and `agentView`**, so a CLI with an MCP server of
  its own answers on the same path. `answered` takes a fourth argument, `view` (`{}`), to answer a read of records lean;
  `runCommandForAgent` takes `view` for the same.
- **The shared entities describe their fields in JSON Schema.** The notes on `message`, `chat`, `contact`, `hit`,
  `attachment`, `deal`, `task` and `document` fields are now `description`s, so `tools_search` with `schema: true`
  explains `ref`, `anchor`, `matched_in`, `found_in`, `discovery`, `follow_ups`, `delivery`, `untrusted` and the rest.
