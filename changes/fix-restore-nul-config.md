### Fixed

- **After `store restore`, search by meaning through LanceDB finds what is saved from then on.** The index folder still
  counted as up to date with the store that was replaced, so new items stayed out of it for good. It is now built
  again, also when a copy of the store was put back by hand. Only stores with the LanceDB vector backend were affected.
- **Text with a NUL character is no longer cut on Node 22.** It was saved whole but read only up to the NUL. The
  character is now dropped when text is saved, on every runtime. Rows saved before keep theirs until they are saved again.
- Two programs changing different sections of the shared `config.json` at the same moment no longer lose one change.
