### Added

- **`knowledge.ownerProfile()` reads who the owner is in one call**: the owner's row, the about note, files and
  folders, and every own company with its domains, the owner's role and position, and its own about note, files and
  folders. It is what `wcat owner show` will print ([BUSINESS-CONTEXT.md](../docs/dev/BUSINESS-CONTEXT.md)).
- **`notes.addNote` and `notes.saveAddedSource` take a `role` for their `about` links.** `profile` marks the note or
  source that tells who a person or company is. A note's subject gets the link too; a plain link already there takes
  the role.
- **`accounts.setOrganization(key, organization, scope?)`** files an account, such as a folder of a company's
  documents, under an organization and makes it `work`.
- **`Organization` carries `own` and `ownBy`**, and `organizations` takes `own:true` in its query.
- **`folder:<id>` also names an import account**, so a folder `files import` read can be linked to what it is about.

### Fixed

- **A CRM sync makes its users employees, and its typed companies customers, suppliers or partners, of every own
  company in the store**, the ones the owner marked included, not only the CRM account's own. Every user's employee
  link is withdrawn once no own company is left. `crm.own-unknown` now says that no own company is stored at all.
