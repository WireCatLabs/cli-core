### Added

- **A lead without a contact is a client of its own, so a call from its number finds it.** `CrmItem.contactPhones`
  carries a lead's own phones. A lead that names no contact and has a phone becomes an identity
  `<account>/lead/<id>`, named by `contactName`, on a person related to the lead with role `contact`. The people
  scan treats two leads on one number as one client asking again, not as a company's line, so a caller's mobile joins
  all of them (scan rules 10: the next scan reads everything once). A landline still joins no one. A lead the CRM
  deleted, or that left the copy's users, gives up its phones. Before, a client who only ever left leads stayed a
  bare number on every call.

### Fixed

- **Two people joined into one keep a name.** The person that stays is the older one, often a caller known only by
  number; it now takes the other person's name when it has none (never the owner's). Before, a CRM contact joined to
  its caller lost its name on the call and in `people` lists.
