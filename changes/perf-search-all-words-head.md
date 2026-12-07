### Fixed

- **`search all` is faster on long lists.** It counted the asked words close together in every hit of every source;
  it now counts them only in the first 30, the only hits whose order it rearranges.
