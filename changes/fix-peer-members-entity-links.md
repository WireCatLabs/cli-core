### Added

- **`Chat.partnerId`: a private chat's other person, where the chat's id is not theirs.** MAX gives a private chat
  its own id, and Slack names it `D…` against the person's `U…`. Saving a private chat with `partnerId` records that
  person, and only them, as its member, so contacts, `chatsWith` and `search all`'s person lane find them. A save
  without it keeps the stored members, and a partner who is the owner (a dialog with oneself) is never recorded. A
  store gets the members at the next chat list of a CLI that sets the field.
- **A CRM manifest maps a company's `website`.** Its domain becomes the organization's `domain` identity, so the
  company merges with the organization mail found at that domain. A company's `url` stays the CRM's own page.

### Fixed

- **The owner is never their own contact.** Contacts left out only the identity whose id is the account's, and a
  Slack account's id (`T…:U…`) is not its person's (`U…`). An import that listed the owner among a private chat's
  members made the owner a contact, and `search all` took them for the person a question names. Contacts now also
  leave out whoever sends the account's outgoing messages and any identity on the owner's person.
- **A Telegram person the owner only wrote to is no longer a stranger.** A private chat that records no members ties
  the person whose id names it, as contacts already read it since 3.20.5.
- **A calendar event's participants are seen by the calendar's account**, as mail's correspondents are, so `from:`
  and the people of the account find them. Store version 92 records them for events already stored; removing a
  calendar takes the record away only where nothing else points at the person.
- **Mail a rule keeps as an envelope keeps its To and Cc**, so "the owner wrote to them" holds for it. Mail stored
  before keeps none: its listing is gone.
- **The tracker and content readers match a user to a person by address through the index.** Lower case on both
  sides read the whole address index: 103 ms for 10 users, 1 ms now. Stored addresses are already lower case.
