### Fixed

- **A notice in a WireCat Desktop run is marked `suppressed`, not `sent`.** In a command Desktop ran
  (`WIRECAT_CALLER=desktop`), this computer's notice of a notification that also has a `desktop` route was marked
  sent though nothing was shown, so Desktop could not tell it had to show its own. It is now `suppressed`, which
  Desktop reads as "show it". A rule with only `os` still shows its notice in such a run.
- **Quiet hours hold the `desktop` route too.** It was marked sent at once, so Desktop's notice came during quiet
  hours. It is now held to their end like every other route (not with `bypass_quiet`), and the first command after
  they end, an agent's or a read-only one included, marks it sent. `notifications list` still lists it, so Desktop's
  bell shows it at once; only the notice waits.
