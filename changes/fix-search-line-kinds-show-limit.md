### Fixed

- **A `search all` hit for a call, an event or a tracker item names its person, and a call says it is a call.** A
  phone call came back as kind `event`, often titled only by a phone number, and no event, issue or comment said who
  it was from, so an agent could not name the source. A call is now kind `call` with its other side in `sender_name`;
  an event names its organizer (from the invitation, or the organizer a records import linked), with `sender_is_me`
  when that is the owner; an issue names its assignee, else its creator; a comment its author. `sender_name` of an
  event, call, issue or comment is marked untrusted, as a message's is.
