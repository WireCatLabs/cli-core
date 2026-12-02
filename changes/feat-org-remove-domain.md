### Added

- **`knowledge.removeOrganizationDomains(organization, domains)` takes website domains back from an organization**,
  next to `addOrganizationDomains`. A domain is kept as `addOrganizationDomains` keeps it (the registrable part, lower
  case, punycode); one the organization does not hold is skipped, and an unknown organization is
  `organization.not-found`. Answers the domains it keeps. Addresses at the domain that mail linked to the organization
  stay, so the domain still points to it. See [business context](../docs/dev/BUSINESS-CONTEXT.md).
