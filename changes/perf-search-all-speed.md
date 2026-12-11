### Fixed

- **`search all` no longer spends a second counting each organization's members.** The organizations lane read every
  person's link for each organization; on a store of 5,000 organizations and 66,000 links that took about 1 s of every
  `search all`, now about 10 ms. The count reads only the links of that organization.
- **Mail found by meaning maps a hit to its email without re-reading the whole thread for each email.** Cutting a
  thread flattened every earlier email again for each reply, so a long reply chain cost time that grew with the square
  of its length. The 200 longest threads of a real mailbox now cut in 0.7 s instead of 6.1 s, with the same pieces.
  Embedding new mail gets the same saving.
