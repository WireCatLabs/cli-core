### Added

- **WordPress authors are people, and their posts are on their timelines.** A post's authors now have involvements
  (`contacts events`, role `author`). An author with an e-mail address joins the person who already has that address.
  Like tracker users, they stay strangers off the default `people list` and out of `search all`'s person lane.
  An author's identity is `<site>/author/<id>`, since each site numbers its own users. `content.people` finds an
  author's person by the author's own identity first, then by e-mail. Store version 94 (no lockout: an older build
  reads and writes it, but a post an older build syncs loses its author rows until `store reindex`, so update
  wordpress-cli with this release). A store that already holds authors makes people of them on its first open.

### Fixed

- **One full name no longer merges a tracker user, a code actor, a WordPress author or a documents account's person
  into a contact.** The people scan now only proposes such a pair (`people review`), since these sources list
  people you may never have met. An e-mail address or the source's own account still joins them. Two contacts with
  one name still merge. Merges 3.20.11 already made stay; `people unmerge` undoes one.
- `search all` again finds a tracker user you marked (an alias, a note): a nameless user you gave an alias was left
  out of the person lane.
