### Security

- **`--from-app` is hidden from help, `commands --json`, the generated pages and the skill.** It is WireCat Desktop's
  word that the owner clicked, and an agent that reads about it could pass it in a terminal. It still works in a
  terminal, and MCP tools never take it: every owner-only setting (`models ai`, `models speech`, `models chats`,
  `models local-only`, `models picture-reading`, `notifications`, `recordings`) now uses the one hidden option, and a
  test checks that no MCP tool, unavailable ones included, has a `from_app` input. The owner decided that an agent in
  a terminal runs with the owner's rights by the owner's choice, and that MCP is the boundary.
