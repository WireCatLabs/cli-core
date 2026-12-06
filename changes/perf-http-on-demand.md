### Fixed

- **A command that opens no server and fetches no page starts about 20 ms sooner.** cli-core imported `node:http`
  for its local server, its sign-in listener and its page fetcher, and Node builds that module's import by loading
  undici, its HTTP client: 20 to 30 ms in every command, `--help` included, in gthb's profile. They now import it
  when they run ([#3734](https://github.com/WireCatLabs/cli-core/issues/3734)). A command that calls a service still
  loads undici through `fetch`, as before.
