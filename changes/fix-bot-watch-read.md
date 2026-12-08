### Fixed

- **`bot watch` runs again on a bot profile at `readonly`.** Since the terminal checks the profile's levels before
  every command, as MCP does, `bot watch` was refused there: it was marked a write to the messenger, though taking
  updates changes nothing anyone sees. It is now a fetch, as its own description says.
