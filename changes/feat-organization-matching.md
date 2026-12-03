### Added

- **One company across CRMs, imports and mail is one organization (NEED-2964).** A CRM company's website domain
  (the new `CrmOrganization.website`, never `url`, which is the CRM's own page) and its e-mail addresses and their
  domain become the organization's identifiers. At the end of a CRM sync, `knowledge.matchOrganizations()` merges
  organizations that hold the same website or company e-mail domain, tax id or registration number, and a same-name
  pair that shares a person (not the owner, a deal's owner or own staff) or a phone. A name alone, or two companies of
  one CRM account, is an `organization_merge` proposal in the review instead. Free mail and sending platforms never
  count as a company domain.
- **Every organization merge is recorded and can be undone.** `organization_merges` (store version 86, additive)
  keeps the method, the reason in words, the evidence and the rows each merge moved.
  `knowledge.mergeOrganizations(keep, other, by)` is the owner's merge; `knowledge.unmergeOrganization(merged, by)`
  puts back exactly the moved rows and marks the pair apart, so no rule merges or proposes it again; a newer merge of
  the kept organization is undone first. `knowledge.organizationMerges(ref)` lists them. An own company merged into
  another makes it own, and the undo takes that back.
- **Search by company.** The `people` lane of `search all` finds people by their company's name and their position,
  and shows both; the `organizations` lane finds a company by its domain or tax id and shows its people and open
  deals. `knowledge.organizationIndex()` and `knowledge.organizationMembers()` are the reads behind them.
- **`organizationContext` deal lines carry `baseStage`**, the owner's base stage, for a board of a company's deals.

See [business contexts](../docs/dev/BUSINESS-CONTEXT.md#one-company-across-sources).
