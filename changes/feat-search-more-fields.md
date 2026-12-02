### Added

- **`search all` finds a deal or a lead by the values of its CRM fields and the reason it was lost.** A word only
  in a custom field (a text, a number, a list option, one option of a multi-select) or in `closed_reason` now finds
  it; a field's label never does, since every deal carries it. The hit's `matched` names the new part `field`.
- **`search all` finds invoices by their line descriptions and wallet transactions by their description,
  counterparty and reference**, in the `business` lane. A transaction hit has kind `transaction` and ref
  `transaction:<id>`. Order lines were already searched. These lanes read the rows at query time and keep no index,
  so stores written by an older version are found in full with no rebuild; a store with 100,000 transactions
  spends about 0.2 s more per search.

### Security

- **A profile that may not read CRM activities no longer finds deals by their words.** `searchAll` with
  `crmActivities: false` already skipped the search by meaning; it now passes `activities: false` to
  `store.deals.find`, which leaves the activities' text out of the words matched.

### Changed — may break callers

- **`BusinessKind` and the `search all` hit kinds include `transaction`, and `DealPart` includes `field`.** A caller
  that switches over every kind or part needs a branch for the new one.
