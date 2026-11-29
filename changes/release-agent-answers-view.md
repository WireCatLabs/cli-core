### Added

- **An agent's read over MCP leaves out the fields of a message, chat or other record that have no value.** Inside a
  record with a `ref`, nested ones too, a `null`, an empty list or object, and the `false` of a flag whose absence
  already says `false` (`sender_is_me`, `starred`, `bulk`, `new_sender`, `deleted`…) are left out. A flag that can be
  unknown keeps its `false` (`read`, `flagged`, `outgoing`, `is_bot`, `muted`, `archived`); `0` and `""` stay. A report,
  a check or a count (`doctor`, `contacts check`) and an empty result list keep every field, so `profiles: []` and
  `registries: []` still answer. On the messenger server, a record from the server's own account also drops its
  `provider` and `account`, which the `ref` names. 20 short messages of one chat went from 6,837 to 4,547 characters.
  `page`, `next` and `meta` stay whole, and the answer still matches the envelope `_read` declares. A write keeps its
  whole receipt (a `null` there says what was cleared), and `--json`, `--full` and `--json=a,b` on the command line
  answer as before, so WireCat Desktop and scripts see no change.
- **`@wirecat/cli-core/mcp` exports `answered`, `DEFAULT_OUTPUT_BYTES` and `agentView`**, so a CLI with an MCP server of
  its own answers on the same path. `answered` takes a fourth argument, `view`, to answer a read lean;
  `runCommandForAgent` takes `view` for the same.
- **The shared entities describe their fields in JSON Schema.** The notes on `message`, `chat`, `contact`, `hit`,
  `attachment`, `deal`, `task` and `document` fields are now `description`s, so `tools_search` with `schema: true`
  explains `ref`, `anchor`, `matched_in`, `found_in`, `discovery`, `follow_ups`, `delivery`, `untrusted` and the rest.
