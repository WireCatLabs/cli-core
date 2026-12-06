### Fixed

- **The tokenizer cache no longer rebuilds when the same install runs under another path.** The cache beside a model's
  files was keyed on the tokenizer engine's folder, so a sandbox mount, a moved data folder or a host step and a
  sandboxed run each missed the other's key, rebuilt the tokenizer and rewrote the file. The key now holds the
  engine's version. A model folder that cannot be written to still loads, with no cache and no error, and a failed
  write leaves no temporary file behind.
