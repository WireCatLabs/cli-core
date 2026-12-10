### Added

- **A CRM sync links the user it signs in as to the owner.** The contacts of the owner's own deals and leads now have
  the `crm` tie and stop being strangers. The user is the source's `self()`, or the new optional `signedInUser()` for a
  source that copies whole, such as Attio's token's workspace member; if that call fails, the sync copies on and says
  no user was linked. A person the owner separated from themselves is not linked again, and a re-sync makes no second
  merge. A CRM user already on a person with other identities, under a name that is not the owner's, is only proposed.
  For a shared or a service sign-in, `config set crm.<provider>:<account>.owner-link off` (owner-only) turns the link
  off; a link made before stays until the owner undoes it.
