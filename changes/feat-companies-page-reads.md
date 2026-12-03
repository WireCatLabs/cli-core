### Added

- **`organizations()` pages with `limit` and `offset`; `deals.list` takes `person`** for the deals a person is on;
  `organizationIndex` takes the refs to read and names each organization's `sources`, the source accounts whose
  records it joins. `scopeOf` is exported beside `organizationCategories`, so a caller can read every row's categories.
