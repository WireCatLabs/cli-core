### Fixed

- **cli-core asks for the cli-base it needs: `^3.2.5`.** It said any cli-base 2.x or 3.x would do, but 3.12.0 imports
  `skillProblem`, which only cli-base 3.2.5 has, so a CLI that moved cli-core alone failed to start. A package manager
  now warns about an older cli-base when the CLI installs cli-core.
