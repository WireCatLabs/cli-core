### Added

- **`knowledge.ownerProfile()` reads who the owner is in one call**: the owner's row, the about note, files and
  folders, and every own company with its domains, the owner's role and position, and its own about note, files and
  folders. It is what `wcat owner show` will print ([BUSINESS-CONTEXT.md](../docs/dev/BUSINESS-CONTEXT.md)).
- **`notes.addNote` and `notes.saveAddedSource` take a `role` for their `about` links.** `profile` marks the note or
  source that tells who a person or company is. A note's subject gets the link too; a plain link already there takes
  the role.
- **`accounts.setOrganization(key, organization, scope?)`** files an account, such as a folder of a company's
  documents, under an organization and makes it `work`.
- **`folder:<id>` also names an import account**, so a folder `files import` read can be linked to what it is about.

### Fixed

- **A CRM sync makes its users employees, and its typed companies customers, suppliers or partners, of every own
  company the owner marked**, beside the ones the CRM itself flags; another CRM's own company stays that CRM's. Every
  user's employee link is withdrawn once no such company is left.

### Changed — experimental

- **`Organization` carries `own` and `ownBy`** (`owner`, `crm` or `null`), and the `organization` entity `own` and
  `own_by`; `organizations` takes `own:true` in its query. A fake that builds an `Organization` adds both.
