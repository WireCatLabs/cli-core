### Added

- **Project fields and items in the tracker copy.** Two tracker kinds for GitHub Projects and trackers like it:
  `field`, a column a project keeps for each item (`TrackerField`: its type, and the options of a single-select or
  iteration field), and `item`, an issue, pull request or draft placed in a project with its field values
  (`TrackerProjectItem`, values by field id). Both hang under their project, so `store.tracker.list(…, { parent })`
  reads one project's and `removeUnlisted(…, { scope })` sweeps one project's. They are not searched or embedded.
  `trackerItemView` gives a CLI's own commands the shape and `untrusted` names the tracker commands answer with.
