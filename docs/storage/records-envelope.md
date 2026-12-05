# The records envelope

How a source (an ERP, a CRM export, a bank statement, a sheet) sends its records to the store. The envelope is JSON
Schema 2020-12, published as [`schemas/records-envelope.v1.schema.json`](../../schemas/records-envelope.v1.schema.json)
and generated from the type registry `RECORD_TYPES` (`src/domain/record-types.ts`) by `pnpm schema:envelope`; a
test holds the file to the registry, and another holds the store's field check to a standard validator's verdicts.
`schema_version` stays `1`: every
v1 file is still valid, and behaves as before except that a person, organization or project record is now matched or
made (§ Matching).

## Shape

```json
{
  "schema_version": 1,
  "source": { "provider": "example-erp", "account": "demo", "batch_id": "2026-11-07" },
  "options": { "lines": "products" },
  "records": [
    { "key": "org", "type": "organization", "external_id": "C-1", "operation": "upsert", "revision": 1,
      "fields": { "name": "ООО Пример" }, "relations": [] }
  ]
}
```

- `source.account` must be the account the caller names (`envelope.account-mismatch`). A provider and account pair is
  created on first use; an envelope that names a CRM's own provider and account writes that CRM's deals.
- A record is `key` (unique in the envelope; the receipt cites it), `type`, `external_id`, `operation` (`upsert` or
  `delete`), `fields` (an upsert needs them, at most 64 KiB; a `document`'s 1 MiB), `revision`, `relations` (at most 100). A key a type
  types may also be `null`, as v1 read a missing value, unless the type requires it.
- `options.lines`: `text` (the default) keeps an invoice line's `product` as data, as v1 did; `products` reads it as the
  product record's external id. Order lines always read it. `product_ref` (`product:4`) names a store product on any
  line.
- `options.phone_region`: the country (`es`, `RU`) a person's phone written without `+` is read in (§ Matching);
  without it such a number is never an identifier. A vCard import passes its region here too.
- A byte-order mark before the first line is skipped. `envelopeOfText(text)` reads a file's text as JSON or JSONL.
- **JSONL** is the same model: the first non-empty line holds `schema_version`, `source` and `options`, each further
  non-empty line one record. A line that is not JSON is refused at its index. A JSON object with `records` is a whole
  envelope, not a header.

## Types

Every type below is an entity type and a ref prefix, except that a message's ref is its locator (`msg:`). Anything else a source has is `custom:<name>`: kept as a record
with its fields and relations, never projected. `task` is refused (`record.type`): tasks have their own source rules.

| Type | Becomes | A changed record | Roles (`*` several, `as` a relationship) | Nested in `fields` |
| --- | --- | --- | --- | --- |
| `person` | matched or made | name and identifiers, on one the import made; else flagged | `member-of` (as) | — |
| `organization` | matched or made | the same; the name only if nobody renamed it | `customer-of`, `partner-of` (as) | — |
| `project` | matched by key or made | the same | `organization` | — |
| `product` | written | in place | `supplier` | — |
| `pipeline` | written | in place | — | `stages` |
| `deal`, `lead` | written, on CRM sync's row | in place | `organization`, `person`* (as), `project`; a lead `deal` | — |
| `contract` | proposed with a value, else written | re-proposed while the import's untouched proposal, else flagged | `project`, `deal`, `party`* (as), `document`* | — |
| `order` | proposed | re-proposed, else flagged | `customer`, `supplier`, `project`, `contract`, `deal`, `invoice`, `payment` | `lines` |
| `invoice` | proposed | flagged (v1's rule) | `issuer`, `counterparty`, `project`, `contract`, `subscription` | `lines` |
| `payment` | proposed | its settles taken again while proposed and only the import allocated it, else flagged | `payer`, `payee`, `project`, `settles`* (amount), `refund_of`, `subscription` | — |
| `subscription` | proposed | re-proposed (a new price is added), else flagged | `supplier`, `customer`, `product`, `contract`, `project` | `prices` |
| `wallet` | written; the opening balance stays in the record | in place | `holder` | — |
| `transaction` | proposed | re-proposed (splits replaced), else flagged | `wallet` (required), `counterparty`, `payment`, `project` | `splits` |
| `message` | written, a message of the account's chat (§ Messages and events) | in place, as an edit | `sender`, `recipients`*, an SMS's `counterpart` | — |
| `event` | written, an entry of the account's calendar (§ Messages and events) | in place | `attendees`*, `organizer`, a call's `counterpart` | — |
| `document` | written, a document of the account | in place; changed text is its next revision | `about`* | — |

Each type's known `fields` keys are typed in the schema (`$defs/fields-<type>`); any other key is kept as sent. An
import never writes confirmed money: what feeds a total is a proposal of the bot `import` that only the owner decides.
A contract without a value, a product, a pipeline, a deal, a lead and a wallet feed no total and are written directly.

**Re-proposing never overwrites the owner.** The import keeps a digest of what it last wrote of a proposal it may
re-propose (its row and its lines, prices or splits). The owner may edit a proposal without deciding it; once the
digest no longer matches, a change from the source is only `flagged`. That holds for any other writer too, such as
another CLI's process: the safe side, at the cost of flagging an edit nobody meant to keep. A payment takes its
settles again only while every allocation on it is the import's own.

## Relations

- `{ "role": "counterparty", "type": "organization", "external_id": "C-1" }` names another record of the same
  account; `{ "role": "counterparty", "ref": "organization:12" }` names a store entity. Records never resolve across
  accounts; refs and identifiers reach the store's entities, which are global.
- A role the type lists is held to its targets (`record.invalid`), and one it takes once is refused twice
  (`record.relation-ambiguous`). v1's roles (`issuer`, `counterparty`, `project`, `payer`, `payee`, `settles`) keep v1's
  rules: their target type is not checked, and `fields.<role>` may hold a store ref instead.
- `as` is the part a relationship target plays (`decision-maker`, `customer`), kept in `record_relations.as_role`. One
  `as` per role and target. A deal's or lead's `person`, a person's `member-of`, an organization's `customer-of` and
  `partner-of` and a contract's `party` are relationships the import reports (§ Relationships); a contract's
  `document` is kept in the record only.
- A role word the type does not list is the source's own: kept, resolved record to record, never projected.
- `amount` only on `settles`: the payment's share of that invoice.
- A relation, a line's `product` or a deal's `pipeline` whose target has no entity yet keeps the record **waiting**; it
  is projected when the target gets one, in this run or a later one. The receipt names the missing roles, a field's as
  `fields.pipeline` or `fields.lines.product`, and points at the field when only fields are missing. A deal stands in a
  pipeline CRM sync wrote without waiting.

## Relationships

Each chunk reports the relationships of the entities its records stand for through `store.relations.syncReported`,
under the envelope's account (`links.account_id`, `links.source = 'import:<provider>'`, proposals by the bot `import`), one call per
entity type: the entities are the call's `scope.from` and the type's relationship kinds its `scope.kinds`. A call
carries every relationship of the entities it lists, gathered from every live record of the account mapped to the
entity, so a second record of the same person never withdraws what the first reports.

| Role | Link | Its role list |
| --- | --- | --- |
| deal's or lead's `person` | `related-to` deal → person | the deal roles |
| contract's `party` | `related-to` contract → person or organization | `customer`, `supplier`, `signatory`, `guarantor` (`contract`) |
| person's `member-of` | `member-of` person → organization | the organization roles |
| organization's `customer-of`, `partner-of` | organization → organization | none |

- `as` is the link's role only when its list holds it, the owner's own roles of that list included. Any other word is
  kept on a link without a role, in `metadata.source_role`, a list of every word the account's records used for
  that pair (both sides of a partnership too); `record_relations.as_role` keeps each record's word. A word a list
  does not hold is also a `notices` entry (`relationship.role-unlisted`), never an error, and once the owner adds it
  to the list the next import writes the link with that role and withdraws the one without. On a relationship with
  no list, `as` is always only `source_role`.
- A person's `fields.position` (text, up to 200 characters) is the job title on each of its `member-of` links,
  `metadata.position`; a title never becomes a role, and `employee` is never inferred from one. Known limit: one
  position per person, written to every one of their `member-of` links; when two records of the account stand for
  the same person, the most recently changed one's position is the one written.
- A relationship whose target has no entity yet is left out until it gets one, in this run or a later one, or by
  `records match` or `records map`; the records that point at it are reported again then. A partnership one side
  reports is kept when the other side is imported again.
- A record that changes reports its new set: a new role on a pair is a new link, the one no longer sent is withdrawn
  (`deleted_at`). A deleted record's entity is reported with what its account's other live records still say, often
  nothing, and a record whose target was deleted no longer reports the link to it.
- The owner's word wins: a link he confirmed is never withdrawn, and one he removed or
  rejected, role included, is never written again (`skippedOwnerRejected`). An entity he rejected, such as a proposed
  contract, or one that is deleted reports nothing: rejecting a contract withdraws its parties at once, and a
  re-import does not bring them back. With `crm.<provider>:<account>.links` set to `review` a new link is a
  `relationship` proposal.
- Each writer withdraws only its own links: a call withdraws the account's links whose `source` is its own, so a
  CRM's links (`crm`) are never withdrawn by an import, even one sent under the CRM's own provider and account, and
  the CRM's sync never withdraws the import's (`import:<provider>`). When both report the exact same relationship on one account they
  share one link: only the writer that made it withdraws it, and the other's next report restores it.
- `relationships` in the receipt counts each link once per run, however many chunks report it, and each issue or
  notice is listed once. An issue about a record of an earlier batch, reported again because what it points at
  changed, has the pointer `""` and names the record (`record: {type, externalId}`).
- A dry run reports the same counts and writes none.

## Matching person, organization, project

Every file, v1 files included. A name alone never matches.

| Type | Strong identifiers |
| --- | --- |
| person | `fields.email` (one or a list), trimmed and lower-cased as every writer of an e-mail identity keeps them; `fields.phone` (one or a list), read to E.164 (below) and compared with `phone` identities and with the number a contact keeps (`identities.phone`, with or without `+`; a number kept in another spelling does not match); `fields.profile_url` (one or a list), read as `https://` and the host without `www.` and the path, both lower case, with no fragment, tracking query key (`utm_*`, `trk`, `fbclid`, …) or trailing `/` and the other query keys sorted (a bare site is no identifier), kept as a `profile-url` identity, so another account's record or a later import with the same page links to the same person; `fields.handle` (one or a list), a user name at the source without `@`, lower case, kept as `<account>/handle/<name>` under the source's provider, so it matches within its own account only; and the source's own contact identity `<account>/contact/<external id>` under its provider, the one CRM sync writes, a `/` or `%` in the account or id escaped |
| organization | `fields.identifiers`: a list of `{scheme, value}` with scheme `email`, `domain`, `tax-id:<cc>` or `registration:<cc>`, stored as identities of the organization under the scheme, an e-mail under `org-email`, so a company's address is never a person's identity. An e-mail also matches the `email` identity mail findings or mentions gave a company. Any other item is kept as data |
| project | `fields.key` |

- The identifiers point at no entity: the import **makes** one, marked `createdEntity`, and gives it the record's
  identifiers. A value that does not read as an e-mail, a phone or an http(s) address with a host is no identifier and
  stays in the fields, as v1 kept it. A free-mail domain is refused as an organization's domain (`record.identifier`).
- They point at exactly one: the record **links** to it, and nothing is added to that entity.
- They point at two or more: the record **waits**, listed under `unmatched` with the `candidates`. The owner says
  which one it is with `store.records.map`; an agent only reports it. Its `reason` is `record.ambiguous`.
- **A phone** written with `+` or `00` is international. Without them it is an identifier only when the envelope names
  `options.phone_region` and the number is valid there. The store's `phone_countries` setting
  ([Numbers from other countries](../mentions.md#numbers-from-other-countries)) never decides it: with `ru`, the US
  number `4155550100` reads as a Russian one. Otherwise the number stays in the fields, never matches, and the
  receipt lists it under `ignored` (`record.phone-region`).
- A person record changed later that names another person's e-mail or phone gives its entity nothing and is
  `flagged`, with `reason: "record.ambiguous"` and that person among the `candidates`.
- `record.separated` instead of `record.ambiguous`: the one person the identifiers match is one the owner separated
  from an identity the record brings, so linking would join two people he told apart.
- Phone counts as e-mail does, by the owner's choice; the Memory workstream's own linker treats a phone-only match as a
  proposal.
- A record an earlier version left waiting is matched or made on the next import that sends it, unchanged or not, or
  for a whole account by `store.records.match({ provider, account })`.

**Owner remapping.** `store.records.map(key, ref, "owner")` on a record whose entity the import made moves it, and
every record of the account linked to that entity, to `ref`; repoints what their records filled from them (the columns
their roles name), the identities the import gave it and the relationships the account reported from it, and of the
records that point at it; and answers the old entity as `unused` when
nothing points at it any more. Its `proposed` and `errors` are those of the records that waited on it. The owner deletes or merges it; the
store deletes nothing. A record linked by an identifier or mapped before refuses a remap (`record.mapped`), and only
the owner maps (`record.map-owner-only`).

**Reading records back.** `store.records.list({ provider, account, … })` narrows one account's records by `type`,
`entity` (a ref: the records mapped to it), `batch` (the `batch_id` that last wrote it), `deleted` (`true` only deleted,
`false` only live, left out both), and `waiting`, `unmatched` or `flagged`. `store.records.incoming(target)` lists the
relations of live records pointing at a record (a key) or at an entity (`{ entity: ref }`): those naming it by `ref`,
from any account, and those resolved to a record mapped to it. Relations a record's fields make are left out of both.

## Deletes and revisions

`operation: "delete"` is soft: the record is marked, its entity stays, and a proposed or confirmed entity is reported
`flagged`. Once a revision is stored every later version sends one; a lower one, or the same one with other content,
is `record.stale-revision`. The same fields and relations in any order give the same fingerprint, and a relation
without `ref`, `as` or `amount` keeps the fingerprint v1 stored, so an old file re-imports as `unchanged`.

### A complete import

One source can build one record from several of its parts. LinkedIn makes a person from a row of `Connections.csv`,
from a message's sender or recipient, and from an invitation. So a record remembers the parts that listed it, in
`records.units`, beside its fields: a new part changes neither its fingerprint nor its `updated_at`. Only
`ingestLinkedin` names parts today. Its parts are the archive's file names. A snapshot's `CONNECTIONS`, `INBOX`,
`PROFILE` and `INVITATIONS` domains are read as the archive's files of the same rows (`linkedinSnapshotFiles`), so an
archive and a snapshot name those parts alike. Any other domain is `<DOMAIN>.csv`, a name the archive does not use,
and each such table is a document that only its own file lists.

A caller whose files are one whole archive or snapshot, each file read to its end, passes `complete: { since }` to
`ingestLinkedin`. The import reads which parts it got whole. After the last chunk, a record loses each part it got
that no longer lists it. A record left with no part is deleted as a sent `delete` is, its key in the receipt
`unlisted:<type>:<external_id>`. So:

- **A part not in the files deletes nothing.** Its records keep it, and go only once a later import gets that part
  and it no longer lists them.
- **A record two parts listed stays while one of them still lists it.**
- **A record no part ever named stays**: one another import wrote, and one stored before version 90 that no import
  listed since.
- **A record the import took but could not write stays**: one it refused, and one a caller listed without parts.
- **A deleted record stays deleted** until a part lists it again: then it is live again, with that part.
- **A part cut short deletes what it lost**, within the guard below. The caller gives only whole files: `lnkd` gives
  a snapshot only after it read it to LinkedIn's end with steady paging.
- **A domain with no rows makes no file**, so its records stay until it has rows again.

`since` is when the caller began to read the source, in milliseconds, not when the import began: a record another
import created or changed after it is newer than the list, and stays. One that import found unchanged is not marked
as seen, so it does not count as newer.

The receipt's `sweep` holds `deleted`, also counted in `deleted`, and one entry for each part the import got: its
records stored before (`stored`), those it listed now (`listed`), those it no longer lists (`unlisted`, also those
another part keeps) and those deleted (`deleted`). A part is **held**, losing nothing, and its `held` says why, when
it no longer lists some records and:

- a row of it could not be read, as a message whose date is in no form the converter knows,
- it listed nothing,
- or more than half of its ten or more stored records would go.

`allowDeletions`, the caller's `sync --allow-deletions <count>`, lets a held part through when its `unlisted` is no
more than the count. It is checked for each part on its own. A row that never makes a record, as a draft or an
invitation sent to an address, holds nothing. A dry run reports the sweep and writes nothing.

## Streaming

```ts
import { ingest, ingestLines, jsonlLines } from "@wirecat/cli-core"

const receipt = await ingestLines(store, jsonlLines(process.stdin), { account: "demo", onIssue: (e) => log(e) })
```

- `ingest(store, envelope, options)` takes a parsed JSON envelope; `ingestLines` reads JSONL line by line, writes
  every 1000 records (`chunk`) in one transaction, holding only the chunk being written (peak memory over large
  files is not measured yet). Duplicate keys and
  `(type, external_id)` are checked in a `TEMP` table, and the receipt's lists are read from the store at the end.
- The receipt's counts are exact; each list keeps its first 1000 entries and sets `truncated`. `onIssue` (on `ingest`
  too) gets every refusal as it happens. It must not use the store: it runs inside the run's transaction, and during a
  dry run its statements are refused (`store.dry-run`) rather than rolled back unseen.
- A real run commits per chunk: a failure midway leaves earlier chunks written, and running it again is idempotent.
- **A dry run is one transaction, rolled back at the end**, so its receipt is true for references between chunks. It
  holds the store's write lock for the whole run, so tg, max and wcat wait meanwhile, and the WAL file grows by the
  batch's size until the next checkpoint. Any other read or write through the same store handle while it runs is
  refused (`store.dry-run`, code `conflict`), through the hand-written SQL and Drizzle alike; a store method throws the
  refusal itself, not Drizzle's query error around it. It would otherwise land inside the dry run and be rolled back.

## Receipt

`{ dryRun, source, created, updated, unchanged, deleted, refused, proposed, waiting, flagged, unmatched, ignored,
errors, truncated }`. `proposed` lists the proposals made or changed; `waiting[{key, pointer, missing}]`,
`flagged[{key, pointer, entity, reason?, candidates?}]`, `unmatched[{key, pointer, reason, candidates}]`,
`ignored[{key, pointer, reason}]`; `relationships{added, kept, restored, withdrawn, proposed, skippedOwnerRejected}`,
the links of § Relationships; `notices[{pointer, code, message, key}]`, taken but not as sent; `errors[{pointer, code,
message, key, record?}]`, the pointer an RFC 6901 JSON pointer into the envelope.

## Error codes

| Code | When |
| --- | --- |
| `envelope.invalid`, `envelope.schema-version`, `envelope.account-mismatch` | the envelope itself; no record is taken |
| `record.invalid` | the record's shape, a field against its type's schema, a role's target, `as` on a role that is no relationship |
| `record.type` | a type that is none of the above and not `custom:<name>` |
| `record.duplicate-key`, `record.duplicate` | a key or a `(type, external_id)` seen earlier in the run |
| `record.too-large`, `record.secret-field` | fields over 64 KiB; a secret-named key or a credential-shaped value |
| `record.relation-ambiguous` | two targets for a role that takes one |
| `record.identifier` | a free-mail domain given as an organization's `domain` |
| `record.ambiguous`, `record.separated` | reported in `unmatched` (and `flagged`), not refusals: § Matching |
| `record.phone-region` | reported in `ignored`, not a refusal: a phone without `+` and no `options.phone_region` |
| `record.entity` | the store refused the entity or proposal the record stands for, with no code of its own |
| `store.dry-run` | another read or write of the store handle while a dry run holds it |
| `record.stale-revision`, `record.not-found` | revisions; a delete of a record never imported |
| `record.over-payment` | settles amounts past the payment |
| `record.reference-not-found` | a `ref` the store lacks; a deal's stage its pipeline lacks |
| `record.map-owner-only`, `record.map-type`, `record.mapped` | `store.records.map` |
| `relationship.invalid`, `relationship.reference-unknown` | in `errors`, not refusals: ends the registry does not join, or a `ref` the store lacks; the pointer is the record's `relations`, or `""` with `record` named when it was not in this envelope |
| `relationship.role-unlisted` | in `notices`: an `as` its role list does not hold, kept as `metadata.source_role` |
| the store's own codes | `finance.*`, `order.*`, `contract.*`, `subscription.*`, `wallet.*`, `transaction.*`, `product.*`, `money.*` when an entity is refused |

## The example

[`schemas/examples/records-business.jsonl`](../../schemas/examples/records-business.jsonl) (exported as
`@wirecat/cli-core/schemas/examples/records-business.jsonl`) is one synthetic customer end to end: an organization
by tax id, a person by e-mail and member of it, a pipeline, a deal with the person as decision-maker, a service, a
contract with a value, a sale order with one line of that service, an invoice and the payment that settles it, and a
`custom:quote` about the deal. Imported, it makes the organization and the person, writes the pipeline, deal and
product, proposes the contract, order, invoice and payment, allocates the payment, and keeps the quote as a record
whose `quoted-for` resolves to the deal's record. Run twice, every record is `unchanged`
(`src/store/records-example.test.ts`).

## Spreadsheets

A sheet holds one type. `recordColumns(type)` lists its columns and `recordTemplate(type, "csv")` writes the header
row to fill; `envelopeOfCsv(text, { type, source })` reads the filled sheet as an envelope, and `placeOf(pointer)`
turns a receipt's pointer into the sheet's line and column.

- **Columns.** `external_id`, then the type's fields that hold one value, then one per role, then one per key of each
  list of items (`lines.description`, `lines.amount`). A column the type lacks is refused, naming it.
- **Roles.** A role with one target type takes the target's external id (`wallet` = `W-1`); a role with several takes
  `<type>:<external id>` (`counterparty` = `organization:C-1`). A role that takes many splits on `|`.
- **People by identifier.** A message's `sender`, `recipients` and `counterpart` and an event's `attendees`,
  `organizer` and `counterpart` may name a person by an identifier instead of a person record: `email:<address>` or a
  bare address (`Name <address>` gives the name), `phone:<number>` or a bare number starting with `+` or `00`,
  `url:<page>` or a bare `http(s)://` page, `handle:<name>` (this account's user name). The sheet then holds a person
  record keyed by the normalised identifier (`email:zorvia@acme-test.org`, `phone:+34600000001`,
  `url:https://linkedin.com/in/zorvia-quell`, `handle:zorvia`) whose fields are that identifier (and the name), put before the
  records, so it is matched or made as § Matching says: one person with that identifier links, none makes one,
  several leave it unmatched with the candidates. Never by name: the name is only kept. The same identifier again, in
  this sheet or a later one, is the same record, so a re-import is `unchanged`, and a later `people.csv` row with that
  e-mail links to the same person. A national number is read only behind `phone:` with `options.phone_region`; a bare
  one stays a record key. A plain word stays a record key, as does a value that a person row of the same import has as
  its external id, and a person row keyed `email:…` wins over the one the cell would make. A prefixed value that is no
  identifier (`email:nobody`) is refused at its cell. A JSON envelope's relations are not read this way: it sends its
  person records, as an `.ics` import does. Limit: a cell's person record replaces the fields of an earlier import's
  record of the same external id (its identifiers stay, as they are only ever added), and an earlier import's person
  keyed by a bare address with no `email` field is not found by that address: the cell makes another person.
- **Lists.** A row that repeats an earlier row's `external_id` adds one item to the record's list, as an invoice
  exported a line a row does; its other cells may stay empty.
- **What Excel writes.** The separator is read from the header (`;`, `,` or a tab); a byte-order mark is skipped;
  `10 000,50` is read as `10000.50` and `09.11.2026` as `2026-11-09`; a currency is upper-cased. Anything else is left
  for the envelope's own checks.
- **Lists in a cell.** A person's `email` and `phone` take one value or several split on `|`
  (`marta@acme-test.org|mq@acme-test.org`); one value stays a value, so a sheet read before keeps its fingerprints.
- **JSON rows.** `envelopeOfJsonRows(text, { type, source })` reads a `.json` file holding an array of objects, each a
  row keyed by the template's column names, as that type's sheet: a list (`["a@acme-test.org", "b@acme-test.org"]`)
  is a cell's `|`-split values, a number or `true` its text. An object with `records` is an envelope and stays one;
  `isJsonRows(text)` tells the two apart. In JSON rows a place's `line` is the row's place in the array, from 1.
- **A folder is one import.** `envelopeOfFolder(files, { source })` takes every `{ name, text }` of a folder and gives
  one envelope of one account, so one `ingest` writes it in one run and a dry run checks every file in one
  transaction: a relation from `deals.csv` to `people.csv` resolves, never waits. Each file's type comes from its name
  (`tableTypeOfFile`): the type or its plural (`deals.csv`, `invoice.csv`), and `people`, `persons`, `contacts` for a
  person, `companies`, `organizations`, `orgs` for an organization, `meetings` and `events` for an event, `notes` for
  a document. A `.csv` is a sheet, a `.json` JSON rows. A name that names no table, another extension or a file that
  cannot be read refuses the whole folder before anything is written, each refusal naming its file; a hidden
  file (`.DS_Store`) is skipped. Organizations are
  read first, then people, then projects, then the rest in the order given. The same folder again is all `unchanged`.
- **Places.** `placeOf(pointer)` gives the line from 1 (the header is 1) and the column; a folder's also gives the
  `file`, so a refusal reads `people.csv:14 email: …`.
- Every type has a table. A `message`, an `event` and a `document` (`metadata` excepted) are import-only: their
  template's provider is `import`. A message's and an event's JSON template is one kind's record (an `email`, a
  `meeting`) with the person records it names, so it imports as it is.
- **Shortcuts.** A person sheet's `organization` column is its `member-of`: the organization record's external id.

## Documents: text search finds

A `document` record carries text from any source: a call's transcript, a CRM note, a file of a notes folder. Its
fields are `text` (required, may be empty), `title` (the external id when left out), `created_at`, `updated_at`, `url`
and `metadata` (any object, kept on the record only: `records.get` returns it). It relates `about` people,
organizations, deals and call events, by external id or by their store ref (`event:12`, `person:4`).

- **Import-only.** Taken only under an import-only provider, as an SMS or a call is: a messenger's or Drive's account
  belongs to its sync (`record.provider-not-imported`). A folder of notes, a CRM's export or a script's records go to
  the seeded `import` (`--account import:crm-notes`), a phone system's transcripts beside its calls
  (`--account phone:office-pbx`).
- **Keyed by its external id**, not by its content: the account's `documents` row of that external id. The same
  record again is `unchanged`; changed text is the same document's next revision (the text before kept, as a
  folder file's is); a changed title or address alone changes them in place. Its content takes no part in any match by
  content: a folder file or a hand-added source with the same text stays another document.
- **`delete`** empties its text and marks it deleted, as a removed folder file is; sent again, it is live again.
- **`updated_at`** is the time `date:` reads, `created_at` the source's own; without them, the time of the import.
- **`about`** links are the import's (`source: import`, confirmed), written again from the record each time; the
  owner's own links stay. A document waits, as any record does, until what it is about has its entity.
- **Mentions.** A phone number, an e-mail or a link in its text is queued for mentions as any document's is.
- **Search.** An import-only provider's accounts hold `documents` beside their own kinds, and stay listed under their
  own name: notes search, `search all` and meaning search read them, and `--source phone:office-pbx` reads only that
  account's documents (and, in `search all`, its SMS and calls). A hit names `phone:office-pbx` and kind `document`.

## Messages and events

A `message` or an `event` is a copy of what a messenger, a mail box or a calendar holds, so it is taken only under an
import-only provider (`import`, `phone`, `linkedin`; § Phone data). Its kind says what it is: a message is `sms` (§ Phone data),
`chat`, `email`, `linkedin`, `whatsapp`, `facebook` or `other`; an event is `call` (§ Phone data), `meeting`,
`calendar` or `other`. A field only one kind needs is refused on that kind alone (`record.invalid`): an SMS's and a
call's `phone`, a call's `direction`, any other message's `thread`, any other event's `title`.

```csv
external_id,kind,direction,thread,subject,body,sent_at,sender,recipients
m-1,linkedin,in,conv-42,Harbour project,Could we review the drawings?,2026-11-20T09:00:00Z,p-mira,p-tomas
```

```csv
external_id,kind,title,started_at,duration,location,calendar,attendees,organizer
ev-1,meeting,Quay design review,2026-11-27T10:00:00+01:00,3600,Harbour office,work,p-lena|p-ravi,p-lena
```

```csv
external_id,kind,direction,thread,subject,body,sent_at,sender,recipients
m-2,email,in,t-7,Quay drawings,See you Friday,2026-11-20T09:00:00Z,Zorvia Quell <zorvia@acme-test.org>,https://linkedin.com/in/brannoc-hale|email:ilse@acme-test.org
```

**People by their person records, never by name.** `sender` (one), `recipients` (many) and an event's `attendees`
(many) and `organizer` (one) name person records of the account by external id, or a store person by ref
(`person:12`). The person record carries the identifiers (`email`, `phone`, `handle`, `profile_url`) and is matched or
made as § Matching says; a message or an event whose person has no entity yet **waits**. In a sheet a cell may name
the person by an identifier instead (`zorvia@acme-test.org`, `url:…`, `phone:+…`; § Spreadsheets, people by
identifier): the sheet then carries that person record itself, so a `messages.csv` of addresses needs no
`people.csv`. As § Matching says, a record's identifiers are added only to a person the import made: a person row
matched by its e-mail does not give that person its `handle` or `profile_url`; a person the import made with no name
takes the first name a later matched record gives. A role of another kind (a chat's `counterpart`, an
SMS's `sender`, a meeting's `counterpart`, a call's `attendees`) is refused (`record.invalid`), never dropped.

**Messages → chats.** One chat per `thread` in the account, membership `imported`, the title `fields.name`, else its
members' names, else the thread. Each person a message names is the person record's own contact identity
(`<account>/contact/<external id>` under the provider, `<account>/person/<id>` for a store ref), linked to the person
(`method: import`, so an owner's remap moves it) and seen by the account. Its members are every sender and recipient
the thread's messages named, and they only grow: a recipient a changed or deleted message no longer names stays a
member. It is a `group` once more than one person is in it, a `dialog` before. The owner is no recipient: a source
whose export lists the owner among the recipients leaves them out, or the owner becomes a member of their own chat. `direction: in`
gives the message its sender as author; `out` is the owner's (`outgoing`, no sender), so an outgoing message's
`sender` is never a member. `subject` is the text's first line, so search finds its words. Written through the
messenger path as an SMS is (`messages.source` `import:<provider>`), so `search messages`, `search all` and the person's
context read it as that person's message. A change of `thread` is refused (`record.moved`); a deleted record's message
is a tombstone.

**Events → calendar entries.** One calendar per `fields.calendar` in the account (`imported` when left out), made on
its first event, never synced. The entry's title is `title`, its time `started_at` to `ended_at`, or plus `duration`
seconds; `all_day` reads the dates of `started_at` and `ended_at` (the end the first day after, as calendars write it;
the next day when left out). `location`, `description` and `url` are the entry's. `rrule` stays in the record: the
event is not repeated. `status` `tentative` or `cancelled` is the entry's and the event's; a cancelled event is kept,
shown by `events list` with its status and found by search with its text led by "Cancelled.", as a cancelled calendar
event is. Events
with the same `recurrence_of` in one calendar are one event series, so search shows the series once; an event with
`recurrence_of` and `original_start` is the same event as another calendar's copy of that occurrence. Each attendee and the organizer get a `related-to` link from the event (role `attendee`,
`organizer`; one who is both is the organizer), read by `events list person:` and by the person's context. A change of
calendar, or of a call into a meeting, is refused (`record.moved`); a deleted record's entry is cancelled.

## Native exports

A service's own export file, read as an envelope with no column mapping. Each reader is a pure function in
`src/domain/imports/` (the `.ics` reader beside the calendar's own in `src/calendar/`) that takes text or the files of a
folder or zip (`ExportFile`: `{ name, text }` or `{ name, bytes }`; a `.zip` is opened with `fflate`, only its text
files inflated, and one that cannot be read is an issue) and gives `{ envelope, issues }`. Nothing is dropped quietly:
every row or file left out or read otherwise than it says is an `ImportIssue` (`{ file, line?, message }`, the line from
1). `detectExport(files)` names the kind by file names and shape only (`linkedin`, `google-contacts`, `vcard`, `ics`,
`whatsapp`, `calls`, `statement`), never by sending content anywhere; `undefined` when none fits. `ingestLinkedin`,
`ingestGoogleContacts`, `ingestIcs`, `ingestWhatsapp`, `ingestCallLog` and `ingestStatements` convert and import in
one call, their receipt with the reader's issues under `export`.
All are meant for an import account (`--account import:linkedin`, or `linkedin:<member urn>` for a LinkedIn CLI's
snapshot): messages and documents are taken only under an import-only provider.

### LinkedIn archive

The "Download your data" archive, as the zip or its files. Columns are matched by their header name, case-insensitively,
so a missing or added column is no error.

| File | Becomes |
| --- | --- |
| `Connections.csv` | a `person` per row: `external_id` and `profile_url` the profile page as `profileUrlOf` reads it, `name`, `email`, `position`, `organization` (the company) and `connected_on` (`01 Dec 2026` read as `2026-12-01`) when present; an `organization` per company name (`org:<folded name>`, as a vCard's), the person `member-of` it with the title as its position |
| `messages.csv` | a `message` of kind `linkedin` per row: `thread` the `CONVERSATION ID`, `name` its title, `subject`, `body` (`CONTENT`), `sent_at` (`DATE`, UTC), `folder`, `attachments`; `sender` and `recipients` the person of each profile page, made from the page and the name when the connections lack it |
| `Invitations.csv` | an invitation with a message is a `message` of kind `linkedin`, subject `Invitation`, thread `invitation:<the other's page>`; `Sent At` (`11/28/26, 4:05 PM`) is read as UTC |
| any other `.csv` (`Profile.csv`, `Positions.csv`, …) | a `document`, external id `file:<path beside Connections.csv>` (the archive's top folder left out, so a later export is the same document), titled with the path, its text the file as written, so search reads it |

- **Both forms of `Connections.csv`.** The header is found wherever it is, after the `Notes:` preamble or without one.
  The form LinkedIn writes from 2026-12-20 (`First Name,Last Name,URL,Connected On`, no address, company or title)
  gives people with their name, page and day only, and an issue says so. Known limit: importing it into the account
  an older export filled updates those people without their company, so their `member-of` links are withdrawn (an
  address they gave stays their identity); import it into another account to keep them.
- **The owner.** The pages of the invitations the owner sent or received. Without one, the page that sends messages
  under `Profile.csv`'s name, never a connection's page (a namesake connection is somebody else), and only when
  exactly one page does. A message from the owner is `direction: out` with no sender; the owner is never a recipient
  and gets no person record, so they are no member of their own chats. When no owner is found, every message is `in`
  and an issue says so.
- **Stable ids.** A message's `external_id` is a hash of its conversation, time, sender, subject and text, with the
  place among exact repeats; `FOLDER` takes no part, so a message archived between two exports stays the same record.
  An invitation's is a hash of both pages, the time and the text. The same archive again is all `unchanged`.
- **Issues.** A connection repeated (the first row kept) or without a profile page (kept, matched by address only), a
  message without a conversation, with a date that is no time or marked a draft (left out), a sender without a page
  (the message kept without a sender, the name in `fields.from`), a recipient that is no page, an invitation without a
  message (no record), a title, subject or text over the field's limit (cut), a table larger than a document takes
  (1 MiB of JSON: cut at a line), files that are not tables (one issue per folder, such as `Rich Media`: not read).
- **Lost.** Attachments are named, not copied. A company is a name only: each account gets its own organization for
  it. The title is the `member-of` link's position, never its role (`as`), unlike a vCard's. Reactions, endorsements
  and the other tables are text, not records.

### Google Contacts CSV

The "Google CSV" export of contacts.google.com, the current header (`First Name`, `Organization Name`,
`E-mail 1 - Value`) and the older one (`Name`, `Given Name`, `Organization 1 - Name`) alike.
`envelopeOfGoogleContacts(text, { provider, account, batchId, region, file })` reads it as `envelopeOfVcard` reads a
card; `file` names the file in the issues.

- One `person` per row: `Name`, else the first, middle and last names, else the nickname. Every `E-mail N - Value` and
  `Phone N - Value`, each cell split on ` ::: `; a phone read to E.164, a national number only with `region`
  (else kept in `phone_unread` and reported).
- Each organization name is an `organization` (`org:<folded name>`) the person is `member-of`; the first title is the
  `position` (the link's position, not its `as`). `Notes` is kept in `fields.note` (cut at 32 KiB, with an issue) and,
  under an import-only provider, whole as a `document` about the person, so search finds its words, as a vCard `NOTE`
  is. Addresses (`Address N - Formatted`), websites, labels (`Labels`, `Group Membership`, without Google's own
  `* myContacts`) and the birthday are kept in the fields.
- `external_id` is a hash of the name, the numbers as typed (digits only, so `region` does not change it) and the
  addresses: the export has no id, so a contact whose number changes is a new record. A row the same as an earlier
  one, and a row with no name, number or address, are issues.
- **Lost.** Name prefix and suffix, phonetic names, department, relations, events, instant messengers, custom fields,
  the photo and every title after the first.
- People are found by name in a people search; by address or number through their identities
  (`people.personOf({ provider: "email", id })`): a people search matches names, not addresses.

### iCalendar `.ics`

`envelopeOfIcs(input, { provider, account, batchId, now? })`. A file per calendar, as Google Takeout's calendar zip
holds them, or one file. It reads the VEVENTs through the calendar commands' own reader (`readIcs`).

- One `event` of kind `calendar` per VEVENT. `external_id` is the `UID`. A repeating event is one event per
  occurrence, expanded as a feed's series is (`expandSeries`): `<UID>/<the slot's original start, ISO>`, with
  `recurrence_of`, `original_start` and `rrule`. A changed occurrence (`RECURRENCE-ID`) takes the place of its slot. A
  series with no end runs to a year past `now` (the import) or past the file's latest event, whichever is later. A UID
  longer than 512 characters is hashed.
- `SUMMARY` → `title` (`(no title)` when there is none), `DTSTART` and `DTEND` or `DURATION` → `started_at` and
  `ended_at`, `VALUE=DATE` → `all_day` with the end date exclusive, as calendars write it. `LOCATION`, `DESCRIPTION` and
  `URL` as they are, folded lines joined and `\,` `\;` `\n` undone. `X-WR-CALNAME` → `calendar` (one calendar per name
  in the account; `imported` without it).
- **Zones.** A `TZID` is read as an IANA zone, a Windows name (`W. Europe Standard Time`), the `X-LIC-LOCATION` of the
  file's `VTIMEZONE`, an IANA name the TZID ends with (`/vendor.org/20261101_1/Europe/Lisbon`), or a whole-hour fixed
  offset when that `VTIMEZONE` has no daylight time. The zone is kept in `time_zone`. A `VTIMEZONE`'s rules are never
  evaluated: an event whose zone none of these names is left out, as an issue (Outlook's "Customized Time Zone" is one).
  A time with no zone (floating) is marked `floating: true` and read in the calendar's `X-WR-TIMEZONE`, else as UTC with
  an issue.
- **Cancelled.** `STATUS:CANCELLED` on an event, on a series (every occurrence) or on a changed occurrence, and an
  `EXDATE` slot, give `status: cancelled`: the event is kept, so "was it cancelled?" has an answer. `TENTATIVE` gives
  `status: tentative`.
- A rule the expander does not take (`FREQ=HOURLY`, `EXRULE`, two `RRULE`s) is an issue, and the series stays one
  event with `rrule`, the value only; with `RDATE` or `EXDATE` the lines are also kept in `recurrence`.
- `ORGANIZER` and each `ATTENDEE` with an e-mail address (`mailto:` or bare) → one `person` per address in the file
  (`external_id` `email:<address>`, `CN` as the name), matched by the e-mail as § Matching says, and the event's
  `organizer` and `attendees`. One without an e-mail address (a room, `urn:`) is an issue. The first 99 attendees are
  kept.
- **Lost:** a store that imported a repeating event with an earlier version keeps that series' one record beside the new
  occurrences; delete it to drop it. Reminders (`VALARM`), attendees' answers, `TRANSP` and attachments are not kept. A VTODO,
  VJOURNAL or other component, and an event the file cuts off, are issues. An event whose UID another file already gave
  is left out as an issue: two calendars of one Takeout share an event the owner was invited to, and an event never
  moves calendar (`record.moved`).

### WhatsApp chat export

`envelopeOfWhatsapp(input, { provider, account, batchId, me?, dateOrder?, timeZone?, region? })`, also returning the
`timeZone` it read the times in. Input is WhatsApp's "Export chat" `.txt` (`WhatsApp Chat with Lena.txt`) or the zip
that holds `_chat.txt` and the media. Files that are not `.txt` are not read, counted in one issue.

- **Lines.** iOS `[20/11/2026, 9:01:00 PM] Name: text` and Android `20/11/26, 21:01 - Name: text`, with `/`, `.` or `-`
  between the date's parts, two- or four-digit years (a four-digit year first is year, month, day), 24-hour or 12-hour
  times (a narrow no-break space before `AM`/`PM` too), and the direction marks WhatsApp puts at the start of a line or
  around a number. A line that does not start a message continues the one before.
- **Day or month first** is read from the file: a first number above 12 means day first, a second above 12 month first.
  A file that cannot tell is refused, with an issue naming `dateOrder: "dmy" | "mdy"`; a `dateOrder` the file
  contradicts, or a file with both, is refused too. Never guessed.
- **Time zone.** The export names none: times are read in `timeZone` (the machine's when left out), which the result
  states. A time a clock change skips or repeats is read at the zone's first offset, as an issue.
- One `thread` per file: `whatsapp:` and a hash of the file's own name, without its folder (for `_chat.txt`, the zip or
  folder that holds it), and its first message's time as written, so it can never meet an SMS dialog keyed by a number.
  The chat's name, when the file's name holds it (`WhatsApp Chat with Lena`, `WhatsApp Chat - Harbour crew`), is each
  message's `name`.
- One `person` per sender, keyed by the name as written (`whatsapp:<name>`) within the account, with the name as its
  `handle` (matched within the account only). A sender written as a number (`+34 612 34 56 78`) also gets that `phone`,
  read with `region` when it has no `+`, as § Matching says.
- `message` of kind `whatsapp`. The sender named `me` writes `out` messages (no sender); without `me` every message is
  `in`, the owner's too, and an issue says so. `recipients` are the other senders of the file, the owner never among
  them, at most 99. `external_id` is a hash of the thread, the time as written, the sender, the index among identical
  messages of that minute, and the text: the same file again is `unchanged`, and read in another zone keeps its ids,
  updated in place, never duplicated.
- A message keeps its text as written; `<Media omitted>` and `image omitted` set `media_omitted`, `<attached: x.jpg>`
  and `x.jpg (file attached)` set `attachment` to the file's name. A text longer than 20 000 characters is cut, as an
  issue.
- **Lost:** notices without a sender (the encryption notice in every export, someone joined or changed the subject) are
  issues, not messages. iOS writes its notices with a sender and a left-to-right mark first: such a line with no link
  and no file is read as a notice, so a real message written that way is lost with it; an Android notice with `: ` in it
  reads as a message from the words before it. Reactions, replies' quotes, edits and deletions are not in the export. A
  `.txt` holds no message ids, so a later export with an edited message is a new message beside the old one.

### Call log

`envelopeOfCallLog(input, { provider, account, batchId, dateOrder?, timeZone?, region? })`, also returning the
`timeZone` a CSV's times were read in. Input is SMS Backup & Restore's calls backup (`calls-<date>.xml`, a `<calls>`
root of `<call …/>` elements,
[the app's field list](https://www.synctech.com.au/sms-backup-restore/fields-in-xml-backup-files/)), a call log CSV
as backup apps write it (`Name,Number,Date,Time,Duration,Type`; a number, a date, a duration and a type column, by
any of their usual names), several of them, or a zip.

- One `event` of kind `call` per call: `direction`, `phone` as written (read to E.164 with `region` as § Matching
  says), `name` (SMS Backup & Restore's `(Unknown)` left out), `started_at`, `duration` in seconds (`h:mm:ss` read
  too; 0 for a missed call). `external_id` is `call:<the number's digits>:<start in ms>`, so an overlapping backup is
  `unchanged`.
- **Call types.** Android's ([`CallLog.Calls.TYPE`](https://developer.android.com/reference/android/provider/CallLog.Calls#TYPE)):
  1 in, 2 out, 3 missed; 4 voicemail, 5 rejected, 6 blocked and 7 answered on another device are `missed` with that
  word in `description`. A CSV's `Incoming`, `Outgoing`, `Missed`, `Rejected`, `Blocked`, `Voicemail` read the same.
  Another type is an issue, the call left out.
- **Times.** The XML's `date` is milliseconds since 1970, no zone needed. A CSV's date and time are read in `timeZone`
  (the machine's when left out); its day and month order from the dates of every CSV of the input, else `dateOrder`,
  else the CSV is refused, as WhatsApp's are.
- **Lost.** A call from a hidden number (`-1`, `-2`, `-3` or empty): the store keeps a call by its number, so it is
  counted in one issue per file. The SIM, post-dial digits and presentation are not kept. An `<smses>` backup is named
  as such and not read.

### Bank and card statements

`envelopeOfStatements(input, { provider, account, batchId, currency?, dateOrder? })`. Input is OFX (1.x SGML and 2.x
XML, [the OFX specification](https://www.ofx.net/downloads.html); Quicken's QFX and QuickBooks' QBO are OFX 1.x), a
CSV statement, several of them, or a zip. Transactions are money: each is a proposal for the owner's review
(`review: proposal`), as a `transaction` sheet's are.

- **OFX.** A `wallet` per `STMTRS` (`bank`; `card` for `ACCTTYPE` `CREDITLINE`) and `CCSTMTRS` (`card`):
  `external_id` a hash of `BANKID`, the account type and the last four characters of `ACCTID` (never of the whole
  number: a card number's hash is guessed back from its known parts), `currency` its `CURDEF`, `institution` the
  `FI`'s `ORG`, `number_hint` those four characters. A `transaction` per `STMTTRN`:
  `external_id` the wallet's and the `FITID` (a FITID the statement gives twice numbered `#2`, as an issue),
  `direction` from `TRNAMT`'s sign and `amount` without it (`-.89` read too), `booked_date`
  the `DTPOSTED` day as the bank wrote it (its time and zone not read, so the day never moves), `date` the `DTUSER`
  day when given, `counterparty_name` `NAME` (or `PAYEE`'s), `description` `NAME / MEMO`, `reference` `REFNUM`, else
  `CHECKNUM`, else `SRVRTID`. A line in another `CURRENCY` is converted with its `CURRATE`, the original amount kept in
  the description. A line repeated by an overlapping download is one record.
- **CSV.** A date, a description and an amount column (or paid out and paid in columns), by their usual English and
  Spanish names, separated by `,`, `;` or tabs, after any preamble. One `wallet` per import account (`external_id`
  `statement`, named after the account): a CSV names no account, so two accounts go into two import accounts.
  Amounts read `1,450.00`, `1.450,00`, `-12.50`, `(12.50)`, `12.50 DR`; the decimal mark is read from the file, and
  one that uses both is refused. A paid out column is money out whatever its sign. The currency comes from a currency
  column, else `currency`, else the file is refused; a line in another currency than the file's first is left out, as
  an issue. A date cell with a time (`2026-11-30 10:15:03`) gives its day. A line whose status is `declined`,
  `reverted`, `failed`, `cancelled` or `rejected` moved no money and is left out; `pending` is kept as pending. Day
  and month order as the call log's. `external_id` is a hash of the day, direction, amount, currency,
  description, counterparty and reference, with the place among identical lines of the file, so two equal coffees
  of one day stay two and the same file again is `unchanged`.
- **Lost.** Balances, the bank's transaction type (`SO`, `DEB`), categories. A CSV line with no amount, both paid out
  and paid in, or no date is an issue. A CSV with no counterparty column gives none: it is never guessed from the
  description. A statement whose account is already in the input in another currency is not read, as an issue.
- **Known limits.** Files are read as UTF-8: an OFX 1.x file in `CHARSET:1252` or a CSV saved in Latin-1 keeps
  `�` for its accented letters. A card CSV that writes charges as positive amounts reads them as money in. A
  currency with no minor unit (JPY) converted from another gets two decimals.

## Phone data: SMS, calls, contacts

A phone export is one envelope (JSON or JSONL) of one source account: `message` records of kind `sms`, `event`
records of kind `call`, and `person` records from the address book or from the numbers the export saw.
`envelopeOfVcard` turns a `.vcf` file into such an envelope. Both types are written directly (`review: direct`):
they carry no money.

**One account per phone.** The records, the SMS and the calls of an import all stay in the account it names
(`--account phone:pixel`), so an account group (WC-ACCT-13) lists the phone once and reaches all of it. A search lane
reads the accounts whose provider **holds** its kind, and a provider may hold several (`kinds`): the seeded `phone`
holds `messages` and `events`, and `documents` as every import-only provider does. A call's calendar entry has `event_type: call`, so `events list event_type:call` lists
calls among the calendars' events. No column is added.

**Only an import-only provider takes them.** A messenger's or a calendar's account belongs to its sync, so a
`message` or `event` record under any provider whose entry is not marked `imported` is refused
(`record.provider-not-imported`) before anything is written: the seeded `phone`, `import` and `linkedin` (a full snapshot, no live engine) are marked, `telegram`, a calendar
provider or an unregistered `sheet` are not. A built-in's flag is its own; another provider takes it only from the
first entry of its name, and a later entry can neither strip nor add it. An SMS is never written into a chat of the account whose membership is not `imported` (`record.chat`),
and its counterpart's identity is under the import's own provider.

```json
{ "key": "sms-1", "type": "message", "external_id": "sms-1",
  "fields": { "kind": "sms", "direction": "in", "phone": "+447700900111", "name": "Иван Петров",
              "body": "Буду в 10", "sent_at": "2026-11-01T09:12:00+01:00", "read": true },
  "relations": [{ "role": "counterpart", "type": "person", "external_id": "+447700900111" }] }
{ "key": "call-1", "type": "event", "external_id": "call-1",
  "fields": { "kind": "call", "direction": "missed", "phone": "+447700900111", "started_at": "2026-11-01T10:00:00Z",
              "duration": 0 },
  "relations": [{ "role": "counterpart", "type": "person", "external_id": "+447700900111" }] }
```

**SMS → chats and messages.**

- One chat per thread in the account: `fields.thread` (the phone's thread id) when sent, else the counterpart's
  number read to E.164 as a person record's phone is (with `+`, or in `options.phone_region`; as written otherwise:
  a short code, a sender name such as `ExampleBank`). Kind `dialog`, membership `imported`, the title `fields.name` or the number.
- `direction`: `in` is the counterpart's message, `out` the owner's (`outgoing`, no sender). The counterpart is an
  identity of the account's provider whose id is the number, kept as the identity's `phone` too, a member of the chat and
  seen by the account, so the person's context and `search messages` read it as a messenger contact.
- `body` is the text, `sent_at` (ISO 8601 with an offset) the time. `read` (an incoming message the owner opened) is
  kept in the message's metadata: the store has no per-message read state for incoming messages.
- The message is written through the messenger path (`upsertMessage`), so its words and meaning are indexed as a
  messenger's; `messages.source` is `import:<provider>`. A changed record edits the text, as an edit does. A change
  that moves it to another thread (a new `thread` or number) is refused (`record.moved`): delete the record and send
  it again under a new `external_id`.
- A deleted record's SMS is a tombstone, as a messenger's deleted message is; a deleted call's entry is cancelled and
  its event marked deleted, so neither is found any more. A deleted record sent again is live again: its SMS and its
  call come back.
- An import-only account says nothing of a search's coverage: no fetch could add to what its import wrote.
- MMS attachments are out of scope: a record's other fields are kept in the record only.

**Calls → events.** One calendar `calls` in the account, made on the first call. No sync reads it, and
`events list` does not report an import-only account as incomplete. Each call is a calendar
entry (`event_type: call`, `transparency: transparent`, so it never counts as busy or overlapping) and the event it
makes: start `started_at`, end start plus `duration` seconds, title `fields.name` or the number, description
`incoming call`, `outgoing call` or `missed call`. Direction, duration and number are in the entry's metadata.

**The counterpart.** `counterpart` names the person record of the number (one, optional). That record is matched
or made as § Matching says: one exact phone links, none makes a person, two or more leave the person `unmatched`
with its candidates, and the SMS or call **waits** until the owner maps it. Never by name. Once the person is known,
the SMS identity is linked to that person (`method: import`, so an owner's remap moves it), and a call gets a link
`related-to` (role `counterpart`) from the event to the person, read by `events list person:` and by the person's
context. A record without `counterpart` keeps only the number. A source sends one person record per number, keyed
by the number or its contact id; a vCard contact with the same number links to the same person.

**vCard → envelope.** `envelopeOfVcard(text, { provider, account, batchId, region })` in `src/domain/vcard.ts`,
exported from the package, gives `{ envelope, issues }`. `isVcard(text)` tells a `.vcf` from a JSON or JSONL file,
and `ingestVcard(store, text, { account, provider, batchId, region })` (`@wirecat/cli-core`) converts and
imports it in one call, its receipt with the converter's `vcard` issues beside the import's.

- vCard 2.1, 3.0 and 4.0: folded lines, quoted-printable (with 2.1's soft breaks) decoded in its `CHARSET`
  (UTF-8, windows-1251, KOI8-R), `\,` `\;` `\n` escapes, `item1.` groups. The converter takes text: a file whose
  plain values are in another charset than UTF-8 is decoded by the caller first.
- One `person` record per card: `FN`, else `N` as given then family name; `TEL` read to E.164, `EMAIL`.
- A number with `+` or `00` is read as is. A national number is read only with `region` (a country of
  `phone_countries`), which the envelope also carries as `options.phone_region`; without it, it stays in
  `fields.phone_unread`, is no identifier, and is reported in `issues`.
- `ORG` is one `organization` record per name in the file (`external_id` `org:<folded name>`), and the person is
  `member-of` it; `TITLE` is the person's `fields.position` (and kept in `fields.title`), and is the relation's `as`
  when it reads as a word (`cto`).
  Each account gets its own organization for an `ORG` name: a name never matches across accounts or entities.
- `NOTE` is kept in `fields.note`. Under an import-only provider (`import`, `phone`, `linkedin`) it is also a `document` about the
  person (`external_id` `note:<card id>`, titled with the name), so notes search and `search all` find its words.
  Known limit: a card that loses its `NOTE` leaves that document as it was.
- The file goes into a phone's account (`phone:pixel`) or an import's (`import:contacts`) alike.
- `external_id` is the card's `UID` (hashed when it is longer than 512 characters), else a hash of its name, numbers
  and addresses: a card without UID whose numbers change is a new record. `REV` is not a `revision`: a source that never sends one could not change it later.
- `PHOTO`, `LOGO`, `SOUND`, `KEY` are skipped.
- Nothing is dropped quietly: a card cut by another `BEGIN:VCARD` or by the end of the file, an unknown `CHARSET`
  (read as UTF-8), a card with no name, number or address (left out) and a repeated `UID` are each in `issues`. A
  quoted-printable soft break never joins a card's `BEGIN` or `END`.
