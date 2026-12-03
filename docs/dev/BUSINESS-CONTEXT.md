# Business contexts: person, organization, deal

Three read-only answers that join what the store knows about one canonical entity — its relationships, deals,
projects, money and communications — so memo, Desktop and MCP read the same thing. Code: `src/services/`
(`person-business.ts`, `organization-context.ts`, `deal-context.ts`, shared pieces in `business-context.ts`,
`communications.ts`, `money-context.ts`). Schemas: the shared entities `person_context`, `organization_context`,
`deal_context` and `deal_context.brief` (`src/entities/business-context.ts`). Relationships and standing:
[KNOWLEDGE.md](KNOWLEDGE.md#relationships).

## What every answer shares

- **Standing on each relationship.** A related entity (`Related`) appears once with all its `roles`; each role is
  a `link:` ref (or, for a `relationship` proposal waiting for the owner, its `proposal` id with `standing:
  proposed`), the kind, the role, its `standing` (`confirmed`, `reported`, `ended`, `proposed`), and, when the
  link has them, the reporting `account`, the source's `position`, how it was `derived`, and its dates. The ones
  still usable sort first; ended ones stay listed after them. Read through `knowledge.relations`, so `standingOf`
  is the only rule.
- **Bounded sections.** `{ items, total, hasMore, next }`: the first `limit` (20 by default), `total` the real
  count. A read that fills the store's page (500) sets `hasMore`, and `money.complete` is `false` when a finance read
  did. `next` is the one memo command that lists exactly the rest — `invoices list counterparty:"organization:3"`,
  `tasks list project:ATLA` — and `null` when there is none (rows reached two ways, several projects, stages,
  communications). The `relationships list about:…` words are memo's PR 8 contract.
- **Read scope.** `accounts?: AccountKey[]`, the caller's `--source`/group already resolved. Left out, every
  account in the store is read; never one picked. The scope holds for every row a source account reported: a CRM's
  relationships, its deals and leads (a deal context of a copy outside it is `not_found`, `deal.out-of-scope`) and
  each account's messages, mail and events. A row no account reported — the owner's, an agent's, every invoice,
  payment and order, which have no source account — is always in it. `coverage.accounts` names each account read;
  `coverage.notRead` (`{ source, reason }`, as memo's) names each account outside the scope and each source the
  person or people have nothing to read by: no messenger identity, no mail address, no calendar in scope; and each gap a CRM
  account in scope recorded in its last sync (`crmGapsOf`), such as reporting lines with no department list. A gap is
  named, never filled.
- **Deny levels.** `deniedKinds` (`deal`, `lead`), as the profile's `deals.list` / `leads.list` levels say: no row,
  title, ref or count of a denied kind appears anywhere, a deal context of one is refused (`deal.denied`), and
  `coverage.notRead` says `{ source: "deals", reason: "denied" }`. Relationship sections read through
  `knowledge.listRelations`, which applies the scope and the deny in SQL.
- **A CRM copy's viewer rule.** `viewing`, one `CrmViewing` per CRM account from `crmViewerOf`
  ([CRM.md, "Offline reads of the copy"](CRM.md#offline-reads-of-the-copy)): a deal or lead the profile may not read is
  not listed or named (an organization's deals are read per limited copy with `deals.list`'s `viewer`, so a page is never short), a
  deal context of one is `not_found` (`deal.not-readable`), a lead's `deal` it may not read is `null`, and each rule's note is in
  `coverage.notRead` with the account as its source. Relationships pass the rule's viewers to `knowledge.listRelations`
  (`viewers`), which leaves those rows out in SQL; a caller listing relationships passes the same.
- **Communications.** One-to-one chats, mail with their address and calendar events they are invited to, in the
  accounts read; a group chat is not read, since what another member wrote there is not theirs. Each message, mail
  and event counts once however many of the people it involves. The owner is never one of the people read, even as a
  participant or a member: through him every chat of his would count. A recorded meeting or call counts through
  the people who took part in it (`personMeetings`), with its `meeting:` ref; one held for a calendar event already
  counted counts once ([MEETINGS.md, "Calls and the people they link to"](MEETINGS.md#calls-and-the-people-they-link-to)).

## Person — `canonicalPersonContext(store, "person:<uid>", options)`

Any canonical person: a CRM contact or user with no messenger, a name the owner added with no identity, someone
seen by several accounts. Every identity is read in every stored account of its provider that saw it, inside the
scope. Returns the sections of `personContext` (`shared`, `last`, `recent`, `mentions`, `events`, `meetings`, `limits`,
`hasMore`, `complete`, `notRead` for chats not held whole), `person` as the canonical record (`uid`, `name`,
`identities`), and:

- `business.organizations` (`member-of`, with each organization's categories), `reportsTo`, `directReports`
  (`reports-to` read backwards), `deals` (deals and leads they are on, with their deal roles), `projects`,
  `categories` (`client` when they are `customer-of` an own organization);
- `coverage`.

`personContext(store, asked, reference)`, the messenger-anchored answer tg, max and wa render, is unchanged.

## Organization — `organizationContext(store, "organization:<id>", options)`

`organization` (with `own`), `categories`, `people` (`member-of` it), `customers` (`customer-of` it), `suppliers`
(it is `customer-of` them: "supplier of"), `partners`, `projects` (its own by `projects.organization_id` and its
deals' projects, `via` saying which), `deals` (open deals and leads it is the client of), `money`, `communications`
(counts, through its people whose membership is usable), `history` (those people's messages, mail and meetings,
newest first, `limit` of them, a call with its fields), `tasks` (open tasks of its projects), `coverage`.

## Deal or lead — `dealContext(store, "deal:<id>" | "lead:<id>", options)`, `dealBrief(context)`

`deal` (the stored row: its status is the CRM's or the owner's), `stages` (each stage it entered, in order),
`organization` (with categories), `participants` (its `related-to` people with roles and standing), `owner` (the
participant whose usable role is `owner`), `project` (on a CRM copy too: `deals.setProject` writes the store's own
field, which the sync never touches), `money`, `window` (creation to the end of the day it closed,
or `now`), `communications` (what its participants said or met within the window, each `standing: "proposed"`: an
overlap of people, not a link; with `counts`), `tasks` (open tasks of its project), `coverage`. `dealBrief` is the
compact form for a model: names, role lists with one standing each, money totals, counts, the newest stages, gaps.

## Money

Invoices and payments as `store.finance` holds them; orders (organization only) where it is the customer or the
supplier. A rejected row is left out; a proposed one is listed with its `review` and never summed. `totals` sums
confirmed rows per status (payments: direction) and currency; nothing is converted. A payment is never inferred
from an invoice, nor a payment or a contract from a stage named "Won". In a deal, each row says how it was
reached, `linkedBy: ["project", "counterparty"]`, and appears once.

## Categories — `organizationCategories(store, scope)`, `knowledge.organizations(query, { category })`

Derived at read time from usable relationships, never stored (NEED-2377); `knowledge.organizations(query, {
category, accounts })` filters by one in SQL for `organizations list category:<c>`: `client` is `customer-of` an own
organization, `supplier` one an own organization is `customer-of`, `partner` `partner-of` one, `employer` one the
owner's person is `member-of` as `employee`, `contractor` or `founder`. Own organizations are
`organizations.metadata.own`: the owner's mark (`knowledge.setOwnOrganization`, `own_by: "owner"`), which a sync
never changes, else a CRM's own-company flag. Each organization carries `own` and `ownBy` (`owner`, `crm` or
`null`), and `own:true` in its query keeps the own ones.

## The owner's profile — `knowledge.ownerProfile()`

One read of who the owner is, for `wcat owner show`: the owner's `persons` row (every store has one, with or without
identities), the note the owner linked `about` it with role `profile` (`PROFILE_ROLE`; `notes.addNote({ role })` writes
the link, to the subject too, and a plain `about` link given a role takes it), the sources added by hand about it
(`notes.saveAddedSource({ subjects, role })`), the folders (a `folder:<id>` documents or import account the owner
linked `about` with role `profile`, with `settings.path`, its live documents and when one last changed), and every own
company by id with its `domain` identities, the owner's role and position from a usable `member-of` link, and the same
about text, files and folders. Only the owner's confirmed links count. Texts are whole; a caller cuts them.
`accounts.setOrganization(key, organization, scope?)` files an account under an organization and makes it `work`.

The owner's writes, for `wcat owner update` and `wcat owner companies`: `knowledge.renameOwner(name)` sets the owner's
row's name, which no sync changes (a merge or split may). `knowledge.addOwnCompany({ name, domains })` looks before it
makes: the organization holding one of the domains (a `domain` identity, or an `email` or `org-email` address at it or
at a subdomain), else the company of exactly that folded name, else a new `company` of scope `work`; more than one
match is `organization.ambiguous` with `candidates`. It then adds the domains and marks it own as `setOwnOrganization`
does. `knowledge.addOrganizationDomains(organization, domains)` adds `domain` identities (method `owner`). Both keep a
domain as mail groups it (the registrable part, lower case, punycode) and refuse free mail and sending platforms
(`organization.domain-free-mail`, by `companyDomainOf`) and a domain another organization holds
(`organization.domain-held`, naming it), before anything is written. `knowledge.removeOrganizationDomains(organization,
domains)` takes the owner's `domain` identities back, kept the same way; one the organization does not hold is skipped.
An address at the domain that a mail rule linked to it stays, so another organization is still refused it then.

## Testing

`acmeScenario(store)` in `@wirecat/cli-core/testing` builds plan §8's synthetic scenario through the CRM sync
and the store's own calls: Northstar Consulting (own, the CRM portal), Acme Ltd (its client), Alice and Bob
(Acme's CRM contacts), Emma (a portal user, Northstar's sales owner and the deal's), the deal "Acme renewal" with
project Atlas set by the owner on the CRM copy, a Telegram dialog with Alice, a mail from Bob, a Zoom call with the
three, an unpaid invoice and an open task. `crm.put` and `sync()` change it as the CRM would.

## One company across sources

NEED-2964 A, extended (2026-12-03), and WC-DATA-6 as the owner changed it: **a name alone never merges; a name plus an
indirect signal may.** `matchOrganizations` (`src/store/sqlite/organization-matcher.ts`) runs at the end of every CRM
sync (`syncCrm`) and of `wcat records import`.

- **Strong identifiers merge.** Live organizations that hold the same company domain (a `domain` identity, or the
  domain of an `email`/`org-email` identity), tax id or registration number become one. `companyDomainOf` refuses free
  mail, throwaway mail and sending platforms, so they never count. CRM sync writes a company's `website` and `emails`
  as such identities (`holdCompanyIdentifiers`); `url` is the CRM's own page (Bitrix24's is
  `…/crm/company/details/<id>/`) and is never read as a website.
- **A name plus a signal merges.** Same name means equal after `foldedOrganizationName`: case, accents, punctuation
  and a legal form at either end (Ltd, LLC, GmbH, ООО, …) fold away. Signals: a person tied to both (`member-of`, or a
  contact of a deal or lead of each) who is not the owner, not a deal's `owner` and not staff of an own company; or
  one E.164 phone on a source record of each.
- **Everything else is a proposal** (`organization_merge`, owner-only, in the review): a name alone, and any pair
  that two companies of one CRM account hold, which the CRM keeps apart on purpose. A same-name group of more than ten
  is a generic name and gets no proposals.
- **Never again:** a pair whose merge the owner undid or whose proposal he rejected (`apartPairs`).
- **Which stays:** an own company (the owner's mark before a CRM's), then the oldest.
- **The record** (`organization_merges`): method (`domain`, `tax-id`, `registration`, `name+person`, `name+phone`,
  `owner`), reason, evidence, author and the rows moved, found from the store's own foreign keys and
  `<pointer>_type = 'organization'` pairs. A row the kept organization already has (a person `member-of` both, an
  identity both hold) stays on the merged one. `records.entity_id` moves too, so the next sync keeps the merge.
  Erasing an organization deletes its merge records.
- **Undo** (`unmergeOrganization`) moves back the recorded rows still on the kept organization, brings the merged one
  back and takes back an own mark the merge brought. Rows written to the kept organization after the merge stay; a
  CRM sync moves its own links back on its next diff.
