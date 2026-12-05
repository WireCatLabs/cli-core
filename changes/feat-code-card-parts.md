### Added

- **A change card can carry its parts.** A code source that reads a change's files, revisions, reviews and comments
  in the same request as its card (GitHub's GraphQL) puts them in `CodeChange.parts`. `store.code.save` stores them
  as the change's queued read would, in the same transaction as the card, so a page of cards needs no request per
  change, and a run stopped after the cards leaves nothing to read one by one. A part left out is read through
  `part` as before ([code](../docs/dev/CODE.md#the-port)).
- **`traits.revisionFiles: "outside-changes"`** reads a revision's file list only when no stored change lists it or
  merged as it: the change's files already say what its revisions touched. The default stays `"all"`.
- **A long `sync` in text says how far it got.** After ten seconds, and then every ten seconds, it prints
  `sync: <n> saved so far, still reading` on stderr. Under `--json` nothing changes, and a short sync stays silent.
