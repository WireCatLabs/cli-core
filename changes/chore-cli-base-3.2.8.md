### Security

- **cli-base 3.2.8, with cross-spawn 7.1.1** (GHSA-w3gc-668g-rf8f, high). cli-base 3.2.7 pinned cross-spawn 7.1.0, so
  `npm audit` failed and the release gate stopped every cli-core release. The peer range is now `^3.2.8`.
