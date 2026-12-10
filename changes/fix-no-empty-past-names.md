### Fixed

- **A person's past names leave out the record with no name.** A chat's member or partner is saved by id before their
  profile arrives, and that first record has neither a name nor a username. `contacts show` listed it among the past
  names as an empty one; MAX shows it for every private chat's partner since 3.20.8. Such a record is no longer
  written, so a tracked chat's member history no longer shows a change from no name to the member's own either.
