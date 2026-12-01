### Fixed

- **`bin/release` no longer turns an addition into a minor from a stale checkout.** It took the version level from
  whatever cli-base `node_modules` held; a worktree still on cli-base 1.0.0, where "Added" was a minor, published
  3.7.0 and 3.8.0 with only additions and fixes. `scripts/next-version.mjs` now stops when the installed cli-base
  differs from the pin and asks for `pnpm install`. `bin/release --minor` raises the minor on purpose.
