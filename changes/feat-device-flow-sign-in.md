### Added

- **A sign-in where the person enters a code on the provider's page (RFC 8628 device flow).** `devicePreset({ id,
  name, client, deviceUrl, tokenUrl, scopes, rotating })` with `oauthSessionCommand({ …, signIn: "device" })` gives
  a CLI `session start | status | end | list` for GitHub Apps, the Microsoft identity platform or Google's
  limited-input devices, with a public client id and no secret. At a terminal it shows the code first, then the
  page, and opens the page on Enter (`--no-browser` only prints it). Under `--json` it sends `open_url`, then
  `pairing_code` with a new optional `url`, so a WireCat Desktop that does not read `url` still shows the code with
  `where`. It polls at the provider's interval and 5 s slower after each `slow_down`, and stops when the code or
  the run's deadline ends. The person's refusal is `oauth.declined`, an expired code `oauth.timeout`, and an app
  with device sign-in off or a wrong client id `sign-in.client-rejected`. The access token, the refresh token, both
  ends and the client id go into the profile's one keyring entry; `session status` adds `refresh_expires_at`.
  Neither code reaches an answer, an error or a run record.
- **`oauthKeeper({ app, providerId, profile, preset, env, keyring })`** is the keeper `session start` signs in
  with, for a CLI's own requests: it refreshes before expiry under the entry's lock, and with a preset whose refresh
  token rotates, a run with moved folders refuses to refresh (`oauth.moved-rotating`) instead of leaving the
  owner's sign-in with a dead token.
- **`fakeDeviceFlow()` in `@wirecat/cli-core/testing`:** a device-flow server as a `fetch`, GitHub's flavour by
  default (errors answered with 200): pending, `slow_down`, approval, expiry, refusal, device sign-in off, and
  refresh tokens that work once.

### Fixed

- **A token answer with an OAuth `error` and HTTP 200 is a refused sign-in (`oauth.expired`), not an unreadable
  answer (`oauth.invalid-response`).** GitHub refuses a used or revoked refresh token that way. A provider's
  `refresh_token_expires_in` is kept as the entry's `refreshExpiresAt`.
