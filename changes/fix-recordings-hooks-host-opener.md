### Fixed

- **`recordingsAgentHooks(app, env, most, open)` takes the host's store opener.** Without it the hooks opened the
  store the generic way, without the host's client name and rules, which differs when an old store is upgraded or
  the file is missing. A host passes its own opener, read-only where the file exists.
