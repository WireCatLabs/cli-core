### Fixed

- **A `search all` hit names who it is from, and a call says it is a call.** A phone call came back as kind `event`,
  often titled only by its number, and no event, issue, comment or note said who it was from, so an agent could not
  name the source. A call is now kind `call` with its other side in `sender_name`; an event names its organizer (from
  the invitation, or the organizer a records import linked), with `sender_is_me` when that is the owner; an issue
  names its assignee, else its creator; a comment its author; a note or document the `author:` of its front matter
  (also `author` on a `search notes` hit); a mail the owner sent gives `recipients`. These names are marked untrusted,
  as a message's sender is.
- **A short record is its own excerpt.** A message, mail, note, event or tracker hit up to 1,200 characters
  (`WHOLE_HIT_CHARS`) comes whole, its first line too, instead of a 240-character excerpt, so an agent cites it
  without opening it.

### Added

- **`RowShape.chars`: a compact row keeps more of its text than the default 400.** For an answer that already sized
  its text, such as a search hit's short record given whole; `--full` still keeps all.
