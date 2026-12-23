### Fixed

- **`messages sync` no longer records history as held when saving it failed.** When another program held the store for
  more than 5 seconds, or the write failed for another reason, the page was lost with one warning, the answer said
  `complete`, and no later sync asked for it again. `store gaps repair` could close a gap it had not filled in the same
  way. A page and the stretch it covers are now saved together, and a failed save ends the command with an error; with
  `--all` that chat is counted as failed and the others go on. Run the sync again to continue. A stretch an older
  version recorded without its messages stays recorded as held.
- **`bot messages sync` treats a page as read now, as `messages sync` does**: a message the messenger still returns after
  the local copy marked it deleted is back, and an old copy does not replace a newer edit.
