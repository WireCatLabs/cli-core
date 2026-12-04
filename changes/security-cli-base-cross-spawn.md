### Security

- **cli-core asks for cli-base `^3.2.8`, which pins cross-spawn 7.1.1** (GHSA-w3gc-668g-rf8f, high: command injection
  on Windows when the command is not a plain program name or path). cli-base 3.2.7 pinned cross-spawn 7.1.0, so a
  CLI that installed cli-core with it failed `npm audit`. A package manager now warns about an older cli-base.
