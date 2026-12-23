### Fixed

- **A `meetings sync` that stopped at its deadline gives a valid answer.** The checked answer of a sync had no `stopped`
  and `remaining`, and that of `meetings embeddings` no `stopped`, so a tool that checks its answer failed with
  `invalid_response` after it had saved the meetings. The schema now fails to compile when the sync's report has a
  field it lacks.
- **Syncs that stop at their deadline get through a busy stretch.** With a source that looks back before its cursor (Google
  Meet, calls, Zoom), a run that stopped set the cursor to the first meeting it had not reached, and the next one began
  the look-back before that and stopped at the same meetings again. It now goes on from that meeting.
