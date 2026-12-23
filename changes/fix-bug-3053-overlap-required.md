### Changed — may break callers

- `MeetingSource.overlapMs` is required. A source that left it out synced from its cursor, so with a provider that lists a
  meeting only once it has ended, a meeting that ran during a sync was in no later one. Set how long after its start a
  meeting can still appear, or `0` when the provider lists a meeting as it starts.
