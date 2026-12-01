### Fixed

- **Code sync works on Node 22.16 again.** On Node before 22.23, every code sync failed with `column index out of
  range`: the code store bound numbered `?N` parameters, which that Node's SQLite cannot bind from a list. The code
  store now uses plain `?`, and the minimum-Node CI job runs a code sync.
