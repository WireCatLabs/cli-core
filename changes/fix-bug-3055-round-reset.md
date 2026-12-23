### Fixed

- `sync` no longer loses a full list that its source asked for once. When an error stopped the first page of that list,
  the next runs went on with changes only: `gthb repos add <repo> --pull-requests all` then never read the older pull
  requests. The request is now kept until the list is read.
- `sync` of a tracker says how many rows it left out, as `left_out` on the kind's line. Linear lists comments on
  projects and documents beside those on issues, and the copy keeps only the latter.
