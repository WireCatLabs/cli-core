### Fixed

- **`commands --serve` no longer migrates the store in its idle work.** The idle work opened the store writable, and a
  store behind this build was migrated in that open, in one synchronous call on the thread that answers requests. After
  the upgrade to version 82 every request, Desktop's Ctrl+K among them, waited for the whole index build, or up to 5 s
  more when a sync held the store's write lock. The idle work now leaves a store behind this build to `store migrate`
  or a sync, and the server's searches read it as it is (#3519).
