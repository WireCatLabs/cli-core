### Added

- **`trackerIssueNamed` is exported.** A tracker CLI's own issue command (gthb's `issues context`) finds an issue the
  way `issues show` does: by its id, its key in any case, or a `tracker:` ref that `search all` printed for the issue
  or one of its comments.
