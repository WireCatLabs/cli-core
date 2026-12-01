### Added

- **Store version 85: `tracker_items.out_of_scope_at`.** The rows of a container the owner took out of scope (gthb's
  `repos remove`) leave tracker lists, search, `issuesByUrl` and meaning, and the owner's tasks from its issues close;
  they are kept, not marked deleted, and come back when it is chosen again. `get` and `issueByKey` still answer them,
  with `outOfScopeAt`. Additive: `minCompatible` stays 79.
