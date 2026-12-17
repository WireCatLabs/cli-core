### Fixed

- **The people pass works out at most 5,000 people per read.** After new kind rules or a large import, `serve`'s first
  upkeep worked out every person at once: on a synthetic store of 131,000 people that held 340 MB of heap and lifted
  `serve` from 139 MB to 506 MB of anonymous memory, a high mark a busy serve kept. It now reads them in chunks: the
  same store lifts it to 284 MB, and the pass takes about 11 s instead of 6 s. `storeKinds` takes the chunk size as
  an option ([cli-testing `performance/store/serve-memory`](https://github.com/WireCatLabs/cli-testing/tree/main/performance/store/serve-memory)).
