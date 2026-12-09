### Fixed

- **`events prepare` lists an attendee's mail once.** Since 3.20.8 the calendar's account sees its attendees, and a
  mailbox and its calendar share a name (`owner@example.com`), so a person's mail identity named that account twice and
  the preparation read its mail twice. An identity's accounts are now only those of its own provider: a calendar or
  meeting account that saw an address no longer passes for a mailbox of the same name.
