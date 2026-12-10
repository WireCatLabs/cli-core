### Added

- **A CRM sync links the user it signs in as to the owner.** The contacts of the owner's own deals and leads now have
  the `crm` tie and stop being strangers. The user is the source's `self()`, or the new optional `signedInUser()` for a
  source that copies whole, such as Attio's token's workspace member. A person the owner separated from themselves is
  not linked again, and a re-sync makes no second merge. For a shared or a service sign-in, the owner-only setting
  `crm.<provider>:<account>.owner-link off` turns the link off; a link made before stays until the owner undoes it.
