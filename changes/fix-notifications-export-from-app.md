### Fixed

- **`notificationsCommand` is exported**, so a CLI can mount `notifications` as 3.12.0 said. It was defined and then
  left out of the package's export list. A test now checks that every shared command reaches the package.
- **The notifications owner commands take `--from-app`,** as the other owner commands do: `mark-read`, `retry` and
  `rules create|update|delete`. WireCat Desktop passes it when the owner clicks. MCP tools never offer it, and it
  does not get past the read-only lock.
- **A failed notification says "could not be sent by email", not "reached no email channel".** "Channels" are the
  sites and social accounts you publish on. The `notification.failed` description in `system-events types` says
  "routes" the same way.
