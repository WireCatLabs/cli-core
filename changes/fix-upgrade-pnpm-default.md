### Fixed

- **`<cli> upgrade` uses pnpm when it cannot tell which package manager installed the tool.** It used to stop with
  "cannot tell how … was installed". A tool installed with npm or pnpm still upgrades with that one. The first-run
  offer to install the other WireCat tools now names `pnpm add -g` first, with npm as the alternative.
