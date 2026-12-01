### Fixed

- **A tracker read one repository at a time no longer marks a removed repository's issues deleted.** A source can now
  name the kinds it reads per container (`traits.scoped`) and the containers chosen (`scopes()`); the sync then keeps a
  cursor and an id pass per kind and container. A pass marks deleted only rows of the container it listed in full with
  no refusal: a repository taken out of scope or refused by the token keeps its rows, and the answer names them in
  `scopes.removed` and `scopes.refused`. Linear syncs as before. A removed repository's rows still show in reads and
  search until the next store version hides them.
- **An id pass no longer rewrites every id read so far on each page.** Each page's ids are kept under their own name,
  so a pass over 100,000 issues writes each id once.
