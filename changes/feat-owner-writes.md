### Added

- **The owner's own writes for `wcat owner`.** `knowledge.renameOwner(name)` names the owner's row.
  `knowledge.addOwnCompany({ name, domains })` marks the owner's company as his own, finding it first by a domain it
  holds (a `domain` identity or an address at it), then by its exact name, and makes a `work` company only when none
  matches; two matches are refused with `organization.ambiguous` and the candidates.
  `knowledge.addOrganizationDomains(organization, domains)` gives an organization its website domains. Free mail and a
  domain another organization holds are refused (`organization.domain-free-mail`, `organization.domain-held`), and
  nothing is written then. See [the owner's profile](../docs/dev/BUSINESS-CONTEXT.md#the-owners-profile--knowledgeownerprofile).
