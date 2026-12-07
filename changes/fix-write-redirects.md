### Fixed

- **A write never follows a redirect.** A 3xx to a write through the `api` group, `serviceApiWriter`,
  `serviceApiSend` or a GraphQL mutation is now an error, and nothing is sent where it points. A 301, 307 or 308 names
  the new address (without its query) with `sent: false`; a 302 or 303, which may point at what the service made, is
  `outcome_unknown`. Before, a PATCH answered with a redirect went again, body and sign-in
  included, to wherever it pointed: GitHub answers a transferred issue with 301, so a write could land in a repository
  the owner never chose. A read still follows a redirect on the same host.
  ([REFERENCE.md](../docs/REFERENCE.md), [cli-core#3798](https://github.com/WireCatLabs/cli-core/issues/3798))

### Added

- **`writeRedirectCases` in `@wirecat/cli-core/testing`.** Each CLI runs it over its own write path to prove a write
  is sent once and never where a redirect points.
