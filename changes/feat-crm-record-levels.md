### Changed — experimental

- **A recording rule's `deliver: crm` chooses the call's record in one fixed order, and skips only when there is
  none.** The candidates are the call's own binding and the records under the client's number. The first level with
  any wins: open deal, open lead (made by an hour after the call), contact, closed deal, closed lead. Inside a level
  the binding wins, else the newest. The `ambiguous` skip is gone: a number with only closed leads now gets the note
  on the newest of them. The run log names the chosen record's `level` and the `others` with theirs, so the owner or
  an agent can send the note elsewhere; `rules test --account` shows the same.
- `CrmCandidate.status` is `open` or `closed` (was also `junk` and `converted`), and `records lookup` answers so. A
  CRM CLI that still says `junk` or `converted` is read as `closed`.
- **`records lookup --target <ref>`** also answers for one record, such as the one a call is bound to, so its status
  is known when the number does not find it (`CrmSource.findByPhone`'s optional third argument). Core passes a bound
  call's record; a CRM CLI without `--target`, or a failed lookup, leaves the binding as the call's record.
