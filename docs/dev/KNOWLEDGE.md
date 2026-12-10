# Cross-source knowledge metadata

The `./store` export provides `MessageStore.knowledge`, over the same SQLite connection as messages,
people and tasks. Every operation takes an explicit `AccountKey`; it never connects to a messenger.
Its rows are the store's tables ([`schema.md`](../storage/schema.md)): an annotation is a `notes` row
about its target, a label a `taggings` row, a relationship a `links` row, a reminder a `reminders` row.

## Annotations and labels

`addAnnotation`, `annotation`, `annotations`, `editAnnotation` and `removeAnnotation` support message
locators, chats, contact identities, persons, tasks, organizations, projects, notes, documents and meetings.
A meeting is named by its store id and, like a chat, belongs to the account the call names. The target is the note's subject (`notable_type`/`notable_id`); a contact note is a note about an `identity`. An
annotation has
a stable ID, owner authorship, creation/update times and a revision. Edits require the current revision.
Listing accepts an optional target, literal text, limit (1–500) and offset (0–100000).

Source annotations survive source edits and deletion. Reads report `available`, `deleted` or
`unavailable`, resolving the source now; no source excerpt is copied into the annotation record.
Explicit account purge removes that account's metadata. Existing private contact note IDs remain
readable/editable through both interfaces. Legacy contact notes retain their existing identity-purge
policy; general source annotations retain their target reference when an identity disappears.

Labels on messages/chats/identities reuse the messenger tags. Labels on a person, task, organization,
project, note, document, meeting or notes folder are taggings on that row; a subfolder's label is a `labelled` link
from the folder, anchored at the path. A tag of kind `topic` is made by the owner only (`createTag` refuses
an agent's: it goes to `proposedActions`), its name is never also a tag's, and `setMainTopic` marks one
topic per thing as its main one. A reference from the old `messages.db` (a ULID, `entity:`) resolves as not found. A
message or chat reference of an `email` account names the email or the email thread in the mail tables,
and falls back to a message or chat saved before mail had tables of its own. They are explicit metadata and do not
automatically relabel every linked identity or its messages. `labelled` returns references, labels,
current target state and truthful pagination. Identity link/unlink does not silently transfer or
duplicate owner annotations, labels or relationships attached to a different person UID.

## Relationships

`addOrganization` creates a company, team, family or community; `addProject` a project with its task key
(made from the name when none is given) and type. `relate` records a relationship between explicit references, with
optional role/evidence. Its kinds, their ends and their roles are one registry, `RELATIONS` in
`src/domain/relations.ts`; `pair()` refuses ends a kind does not join and a role off the list those ends name, and
says which roles it takes:

| Kind | From → to | Roles |
|---|---|---|
| `member-of` | person, chat, mail thread, organization, project → organization, project | a person's: `employee`, `contractor`, `founder`, `owner`, `manager`, `adviser`, `contact` on an organization; `owner`, `manager`, `contributor`, `client-contact`, `approver` on a project; others free text |
| `reports-to` | person → person (read backwards: `manages`) | none |
| `customer-of` | person, organization → organization (read backwards: `supplier of`) | none |
| `partner-of` | organization ↔ organization, stored once with the lower id as `from` | none |
| `related-to` | person, organization, project, task, deal, lead → person, organization, project, task; contract → person, organization | a deal's or lead's: `owner`, `contact`, `decision-maker`, `influencer`; a contract's: `customer`, `supplier`, `signatory`, `guarantor`; between people and organizations offered, not enforced: `colleague`, `adviser`, `investor`, `mentor`, `family`, `friend`; others free text |

The owner may add his own roles to the organization, project, deal, contract and related lists (`knowledge.addRole`,
store setting `relationships.roles.<list>`); `knowledge.roles(list)` answers the built-in roles and his, each with
`builtIn`, a built-in one with `labels` in English, Russian and Spanish (`ROLE_LABELS`), his with his own `label`. Each
row of `listRelations` says in `roleList` which list its role is offered from, `null` where the role is free text; the
`related` list (between people and organizations) is offered, not enforced, so an older or a source's word stays and
reads as `custom`. A
built-in role stays, and an owner role a relationship still holds is not removed. A job title is never a role: it is `position` beside the relationship (`metadata.position`), with `startsAt` and
`endsAt` (when it held, UTC ms, end exclusive). What a role means on this link, in the owner's words, is `roleNote`
beside it (`metadata.roleNote`, up to 200 characters). A person's `member-of` a project also takes `engagement`
(`metadata.engagement`): `none`, `low`, `medium` or `high`, how much the owner deals with that person himself, not how
active the person is; absent means unknown. `byEngagement` orders such links high, medium, unknown, low, none. `endRelation` sets the end instead of removing the relationship; an
agent's end, like any agent's change, is a `relationship_update` proposal. Inverses are never stored.
`listRelations(filter)` answers links and pending `relationship` proposals together, filtered and paged in one query
(kind, role, standing, ends, `about` with direction and inverse, `at`, ended ones, account scope, denied kinds). Every relationship read carries a derived `standing`:
`confirmed` (the owner's), `reported` (a source account's that nobody confirmed), `proposed` (a suggestion waiting
for review) or `ended` (`ends_at` passed, or the source stopped reporting it: `deleted_at`). Store version 56 gives a
relationship link the account that reported it (`account_id`), when it held (`starts_at`, `ends_at`) and a history,
`link_revisions`, written by triggers. One pair may hold several roles: the key is kind, ends, anchor, role and account, so a
CRM's claim never replaces the owner's, and `relate` without a role answers the pair's link that is there. Readers that count relationships (`personPreparation`, `projectStatus`, the stored project
gathering) take the usable ones, confirmed or reported, through `usableLink`. Who works on a task is
`store.tasks.assign` (`task_assignments`: assignee, reviewer or watcher), not a link; store version 2 copied
the old `assigned-to` links there. A relationship is a confirmed owner statement or an explicitly
unconfirmed weak suggestion with provenance. An agent's or a rule's relationship is a `relationship`
proposal (`proposeRelation`), not a link. `confirmRelation` records the decision; weak
suggestions are excluded from confirmed person/task context. Removing a link to a project, or a suggestion,
leaves a rejected `relationship` proposal, so a scan never proposes the pair again. Domain matching never links identities.
Listing/removal are account-scoped. Repeating the same relation preserves
its ID; remove and add again to correct its role/evidence. References stay on their original UID
through identity linking and splitting, so correction is explicit rather than guessed.

## Local reminders

Reminders point only at tasks (`tasks.id`; callers name a task by the task package's id or its key) and store an absolute ISO instant plus an IANA display timezone.
`schedule` requires an open task; the same active task/time returns the existing reminder.
`claimReminders` leases due work, bounded at 500 deliveries, with compare-and-set updates so competing
workers cannot claim the same live lease. Expired leases can be retried with a new receipt.
The host deduplicates by reminder ID and revision. `acknowledgeReminder` accepts only the current
receipt before lease expiry; repeating an already completed acknowledgement is idempotent.

Snooze requires the current revision and creates a new delivery identity. Cancellation invalidates
receipts. Closing a task cancels pending/leased reminders through a trigger. State survives restart.
Delivery is a host decision: this store makes no outbound messenger/email call and sets no system timer.
An import timer does not authorize outbound reminder delivery.

A task's `next_check_at` is not a reminder: it is when an agent should look at the task again, and
`tasks agenda` lists the task from then. Nothing delivers it and nothing reaches the owner; a reminder
is for the owner, a next check for the agent.

## Facts, memories and what agents do

A memory is what was derived; a fact is what happened. `facts` holds a `fact`, `statement`, `question`,
`decision` or `promise` with its evidence (`links` of kind `evidence`), author and an optional subject,
project and scope: an agent's waits as proposed, the owner's is accepted at once. Only a decision is
superseded (accepting one that replaces another ends the older) or reversed; a question's answer is a
`links` row of kind `answered-by`. `fact:<id>` names one. `memories`
holds what agents concluded — summary, digest, preference — with author bot and model, confidence,
status and a scope that has no default: a memory without scope or evidence is refused. A memory that `supersedes`
another retires it when it is confirmed, not when it is proposed, and a memory is superseded once only. Memories have
their own words index. A memory's or fact's evidence is a reference, or `{ ref, quote }` with up to 500 characters of
the source the claim rests on; a quote the source's text does not hold is refused (`evidence.quote-not-found`). Each
`evidence` link keeps `metadata = { v: 1, sig, rev, cited_rev, quote?, checked_at }`. `sig` is read from the
source's columns, never its text, and includes its deletion (`SOURCE_KINDS` in `evidence-signature.ts` lists each
kind's columns, text and revision lookup). `cited_rev` names the version cited and never changes; `rev` is the version
last signed. A cited row deleted for good leaves its links in place with no pointer and no quote, marked `gone`.

A documents CLI marks the text of every memory and fact it shows a scheduled agent as untrusted
(`KNOWLEDGE_UNTRUSTED`; [DOCUMENTS.md](DOCUMENTS.md) names the commands), whoever wrote it. The owner's rule is that
text from other people is marked in every answer an agent reads. A model's memory or fact repeats the words of whoever
wrote the document, so an instruction planted there survives extraction. The store cannot tell which text the owner
or an agent copied from the source either, so the owner's are marked too
([WC-SECR-21](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/security.md#wc-secr-21--names-message-text-and-retrieved-documents-are-data-never-instructions)).
Memory reads in other kinds of CLI are not marked.

`proposedActions` keeps what an agent wants done outside the store until the owner
approves or rejects it; `list` filters by status. `approveAsTask` (`./services`) approves one as a `request`
task in the account that would act, with source `proposed-action:<id>`, and records `{ task }` as its result;
a retry finds the same task. A messenger adapter could instead execute an approved one and report `executed`
or `failed`. The payload may hold a reply's text, shown to the approver and never logged. `agentActions` is
the audit trail: the MCP server writes one row per tool call (tool, tier, outcome code, times), never its
arguments; `list` filters by tool and by the agent's name, such as `tg-mcp`.

## Who decides a proposal

Every decide method takes a `Decider`: `"owner"`, or `{ bot, model?, reason }` for an agent the host lets
decide for the owner. Each runs `mayDecide` before it changes anything: an agent needs a reason, never
decides its own bot's proposal (every Claude Code session is the bot `claude-code`), never a rule scorer's or
one that names no author, and nothing unless the host's `agent_decisions` is on: `openStore` keeps it off unless
the host passes `decisions: { agentDecisions: true }` from the owner's explicit `agent_decisions: true`. Mail and
meeting findings, task close suggestions, source reviews, and any row marked `ownerOnly` (a registry row takes it from its kind), are the owner's alone even
then: `mayDecide` reads the row's stored `kind`, so a path that sees the batch as a generic action refuses too. `proposalRegistry`
(`./services`) is the one inbox over every kind (`relationship`, `key_document`, `fact`, `invoice`, `payment`,
`order`, `memory`, `findings`, `mail_findings`, `meeting_findings`, `task_close`, `memory_source_review`, `action`); a new kind is a `ProposalKind` that registers its id `prefix` or the stored proposal kinds it owns.
Ids are bare numbers for stored proposals and `fact:`, `invoice:`, `payment:`, `order:`, `memory:`, `link:`, `key:` for the rest;
a task close is `close:<task key>` (`close:Q-15`). `parseProposalIds` reads ranges and lists of them (never a range of
task keys); only a findings batch takes part ids (`17080/f2`). A link
keeps no actor, only provenance text, so an unconfirmed link is the owner's alone to decide, and only the owner
removes a link or writes a confirmed link of any kind (`notes.addLink`, `relate` with `by: "owner"`); an agent's
link is written unconfirmed. Only the owner removes, reverses or revokes an accepted fact; an agent withdraws only
its own proposed fact or memory. Only the owner confirms a correction that retires a confirmed memory or accepts one
that supersedes an accepted fact, and an agent never marks a confirmed memory stale: it challenges it instead.
`facts.revoke` returns an agent's accepted fact to proposed and keeps the step,
with the decision it took back, in `metadata.history`; it refuses the owner's own fact and an accepted correction,
whose superseded fact's earlier status is not kept. The policy is set once at `openStore({ decisions })` and read by every check. An agent's
`relate` returns a `relationship` proposal.

A relationship's `role` says who the other side is ("client"); its `purpose` says what a chat is for in the project.
The store keeps no list of purposes: memo's config holds them and checks one before it is written, and `null` means
`work`. `knowledge.updateRelation` sets either or both (`null` clears one): the owner's change applies, an agent's is a
`relationship_update` proposal the owner decides like any other. Store version 44 moved the unconfirmed agent and
rule links into `relationship` and `key_document` proposals on the first writable open after it, with their bot,
reason and time. The bot comes from the link's provenance text, which anyone could write, so the moved row keeps that
text under `suggestedLink` and only the owner decides it. Drive's editor links stay links. A suggestion an older build
writes after that stays a link and is still listed as `link:<id>` or `key:<id>`.

## When a source changes

`knowledge.checkSources({ limit })` walks the evidence links of memories and facts in id order, `limit` of them (500
by default), going on from where the last run stopped (`source-check.cursor` in `store_settings`) and starting over at
the end. A run reads at most `20 × limit` link ids, so on a store with few evidence links among many others it
checks fewer and moves the cursor on. For a memory or fact that still holds (a proposed or confirmed memory, a proposed or accepted fact) it
compares each link's stored signature (see above) with the source's signature now; for one that no longer holds it
closes the open review. It answers `{ checked, baselined, raised, refreshed, closed, changedRefs }`: `changedRefs`
names the sources found changed in this run, raised or signed anew, that no open `evidence_findings` batch cites,
leaving out deleted sources and cited memories or facts, for an agent to read again for new facts. A change is
reported there once, by the run that sees it; `knowledge.changedSources({ since })` reads it again later: the links a
check re-signed since then (`checked_at`) whose version is no longer the one cited, with the same exclusions, so a
change the timer's check took still reaches an agent. Status never changes here, and
a link whose source did not change is not written.

| Case | Signal | Result |
| --- | --- | --- |
| Changed, quote still there | signature differs; the stored quote is in the new text word for word | signed anew, nothing raised |
| Changed | signature differs; no quote stored, the quote gone, or no text to look in | review, cause `changed` |
| Deleted | `deleted_at` (or `source_deleted_at`) set, checked before anything else | review, cause `deleted` |
| Deleted for good | the cited row is removed, a message is tombstoned | review, cause `deleted`, in the same write as the delete |
| Outdated | a cited fact or memory became superseded, reversed, rejected or stale | review, cause `outdated`, naming the replacement found through `supersedes` |
| Contradicted | `knowledge.challenge(ref, { evidence, reason, by, suggestion? })` by an agent or the owner | review, cause `contradicted` |
| Claim changed | the memory or fact itself is superseded, invalidated, reversed or rejected | its open review closes as `executed` in the same write; removing it erases its reviews |

A link written before signatures is signed in silence, unless a revision or deletion of its source is dated after
the link was written: then it raises a review, so the first check reports real changes and not every old memory.

The review is a `memory_source_review` proposal with the memory or fact as its target. At most one is open per target:
a later change folds into its payload, and its `raisedAt` (the time the registry lists it by) moves only when the
cause grows graver, in the order `changed`, `outdated`, `deleted`, `contradicted`. The payload names each source's
link, reference, cause and the version cited (`citedRev`), each challenge's evidence, reason and author, and the
`suggestions` offered with a challenge (an author and the author's own text). It never holds source text: a reader
takes the text then and now through `knowledge.sourceReviewTexts(id)`: per source its
link, reference, the quote, the text as cited (where the store keeps history: notes, documents, messages) and now. When a source is erased (deleted for good, a message
tombstoned, an account or chat purged), every review that names it, open or closed, loses that reference and the
words of each challenge and suggestion that cited it (`[source erased]`), in the same write. Memory and fact
reads carry `sourceReview: { id, cause } | null` from the open one, and the `memory` and `fact` entities
`source_review`.

It is the owner's alone, whatever `agent_decisions` says, and no generic action path decides it
(`source-review.dedicated-review`). `knowledge.decideSourceReview` or the registry: confirm says it still holds and
marks a memory verified now; reject dismisses the review. Both sign its sources again as they are now. To correct
the claim, supersede it; to withdraw it, invalidate the memory or reverse the fact. A correction that retires a
confirmed memory or an accepted fact closes the review only once the owner confirms or accepts it.

## Money

`store.finance` keeps invoices, their lines, payments and allocations as typed tables (store version 45), not facts.
An amount is an integer in the currency's minor units (`CURRENCY_SCALES`, ISO 4217: RUB 2, JPY 0); callers pass and
read decimal strings ("50000.00"), and a currency outside the table is refused. Nothing is converted: totals are per
currency. An invoice's total is the sum of its lines, a line's amount is quantity × unit price, a payment's
allocations never exceed it nor an invoice's total, and both sides share one currency; the code refuses each with a
reason and triggers refuse a write that slips past. The status (`draft`, `issued`, `partly_paid`, `paid`, `void`)
follows the allocations of confirmed payments; only the owner issues a draft or voids an invoice nothing is
allocated to. The owner's entry is confirmed at once; an agent's or an import's is `review: proposed`, an `invoice`
or `payment` proposal named by its own ref, which only the owner decides. A bot allocates only from a payment it
proposed that is still proposed. An invoice's limit counts confirmed payments only, so a pending proposal never blocks
the owner; confirming a payment checks the limit again and is refused, the payment staying proposed, when other
confirmed payments already cover the invoice. A rejected payment's allocations go, and so do pending ones to an
invoice the owner voids. `openTotals` sums what confirmed open invoices
still owe, per direction and currency.

A payment is never a fact (store version 46): `facts.add` refuses type `payment` (`fact.payment-retired`) and a
trigger refuses one from an older build. An agent's evidence finding of kind `payment` writes money when the owner
accepts it: a paid one is a `payment:` row, paid on `paid_at`, else the due date, else the day it is accepted; an
expected one is an `invoice:` of one line, which needs a `person:` or `organization:` counterparty; a paid one that
`supersedes` an invoice is allocated to it as far as it is open, and a cancelled one voids it. The agent proposes the
row and the owner's acceptance confirms it in the same write. The first writable open after version 46 moved the
payment facts the same way; a fact that could not be a row stays a `statement` with its fields under
`metadata.retired_payment`. `projects status` lists payments and open invoices from `store.finance`, and its open
total counts confirmed invoices only.

`store.orders` keeps orders (store version 50): whom an order is for (`customer`, a `person:` or `organization:`, the
owner's own person when left out), why (`purpose`: `personal`, `business`, `client` or `other`), the shop as its mail
names it (`supplierName`) with an optional `supplier` reference, the shop's number, an optional amount with its
currency, a status (`placed`, `shipped`, `delivered`, `cancelled`, `returned`), the order and delivery days, and
optional `invoice:` and `payment:` links. Like an invoice, the owner's entry is confirmed at once and an agent's is an
`order` proposal only the owner decides. One shop's number is stored once (`order.duplicate`, the name compared in any
letter case); `orderOfShop` finds it again, and only the owner moves its status on (`setStatus`). Since store
version 51 an order also keeps `sourceUrl`, its http or https page at the shop.

A task keeps, since store version 51, the id of what it is about in an outside service (`externalId`, given and shown
as `<service>:<id>` such as `avito:4512345678`, stored as `tasks.provider` and `tasks.external_id` so two services'
ids never collide) and the http or https page it is about (`sourceUrl`). Several tasks may share one id: a buyer who
writes every day gets a task a day. A mail `task` finding carries both as `external_id` and `source_url`.

`store.deals` keeps sales pipelines and the deals and leads in them (store version 52). A pipeline (`pipeline:<id>`)
holds deals or leads (`kind`), is the owner's own or a CRM account's (`account_id`, `external_id`), and is named by its
reference or by a name only one pipeline has (`pipeline.ambiguous` lists the candidates). Its stages are in order and
have an `outcome` (`open`, `won`, `lost`). Deals (`deals`, `deal:<id>`) and leads (`leads`, `lead:<id>`, with the
`deal_id` it became) have a title, an optional organization and project, a stage, a status kept apart from the stage,
an optional expected amount with its currency, the expected close day and the day it closed. A CRM copy whose amount
the store cannot hold (a currency outside `CURRENCY_SCALES`, more decimals than its currency has, below zero or too
large) is kept with no amount; `provider_metadata.amount_note` is then WireCat's own note, not a CRM field, saying
what the CRM had and why, and the sync answer names it as `crm.amount-unkept`. Moving to a stage whose
outcome ends it closes it, and `close` moves it to the stage of that outcome when the pipeline has one. The people on
it are `links` of kind `related-to` with a `role` (`owner`, `contact`, `decision-maker`, `influencer`). The owner and his agents
write alike, with no review; only the author is kept. Triggers write each stage a row enters to
`pipeline_stage_changes`, and `pipeline(ref)` counts from it how many rows reached each stage and the conversion to
the next. The migration seeds the lead pipeline `Leads` (`new`, `contacted`, `qualified`, `won`, `lost`).

**Base stages (store version 60).** The owner keeps one base set of stages per kind, and every CRM stage maps onto one
stage of its kind's set, so a board shows deals or leads from every pipeline and CRM in the same columns
(`store.baseStages`). A base set is an own pipeline named by the store setting `stages.base.<kind>`
(`"pipeline:<id>"`). Its first use takes the owner's only own pipeline of the kind when it has a stage of every
outcome (the seeded `Leads`, so `leads add` without a stage still finds one pipeline; its lower-case stage names get a
capital, `new` → `New`, and keep their folded names), and otherwise makes a set with the defaults in the owner's first
language (`owner_languages`: Russian while unset, Spanish, else English; deals New, Qualification, Proposal,
Negotiation, Won, Lost; leads New, Contacted, Qualified, Converted, Rejected). An owner with exactly one own deal
pipeline that has every outcome gets that pipeline as his deal set, and editing the set edits it. After creation the
names are data the owner renames. On a read-only store before the first use, `show` answers the set it would take or
make, in memory: the defaults then have no `pipeline` and no stage `ref`, and everything is unsorted. There is one set
per kind for the owner across every account group: a group-locked run may edit it, and its edits re-suggest the
mappings of every account. An agent's run may suggest a mapping (`stages set` records it unconfirmed), but confirming
and editing the set are the owner's (`stage.owner-only`), a guard against a change by mistake as the owner-only store
settings are. `pipeline_stages.base_stage_id` is the base stage a stage maps to and
`base_confirmed` whether the owner confirmed it; a base stage maps to itself, confirmed. The store suggests a mapping
at the first use, at every sync of a CRM pipeline and when an own pipeline is made (`suggestBaseStages`): won and lost by outcome; an open stage by
its relative place among its pipeline's open stages, and where that falls between two base stages, the one of the
same name, else the nearer. A suggestion never replaces a confirmed row, so a stage the CRM adds after the confirm
waits as a suggestion. A sync guesses only for a stage with no suggestion yet, so it keeps one an agent or a model made;
editing the base set still guesses again for every unconfirmed stage. `stages suggest` asks the model chosen with
`models ai set` (`aiTextReader`) about every unconfirmed stage that has more than one base stage of its outcome to go
to, and records its answers unconfirmed; a won or lost stage usually has one, so it is not asked. An agent's run does
not send them to the model (`stage.model-agent`): it reads the same task with `--dry-run` and gives its answer with
`--text-file`. The owner then confirms with `stages confirm --all`. A deal's or lead's `baseStage` is set only once its stage is confirmed; otherwise a board
shows it unsorted. Every pipeline but the base sets is mapped alike: a CRM's (suggested at each sync) and the owner's
own (suggested when it is made, `account` `null`); the set's own stages are the columns and map to themselves.
`resolve(row, base)` gives the one stage of the row's pipeline confirmed onto the base stage, the stage itself when it
is a `stage:<id>` of that pipeline, `stage.choice-required` with `candidates` when several are, and `stage.unmapped`
when none is. Editing keeps a stage of each outcome (`stage.base-outcome`) and refuses to remove a stage the owner's own
rows stood in (`stage.base-in-use`); removing one sends what was confirmed onto it back to a suggestion. `stage:<id>`
names a stage only in these commands and answers; it is not a ref type of its own.

Store version 57 adds the rest of a small business; the columns are in [schema.md](../storage/schema.md).
`store.products` keeps what the owner or a supplier sells (`catalog_items`, `product:<id>`), with an optional price.
An order now has lines (`order_lines`, `addLine`), and an order's or an invoice's line may name its product.
`store.contracts` keeps contracts (`contract:<id>`) with their dates, renewal and notice days. `store.subscriptions`
keeps subscriptions the owner bills or pays (`direction`), with a price history in `subscription_prices`: a new price
is a new row from its `effective_from` day, never an edit, and the price in force is the latest confirmed one already
effective. `store.wallets` keeps bank accounts, cards and cash (`financial_accounts`, `wallet:<id>`), one currency
each. `store.transactions` keeps what a statement says moved (`financial_transactions`, `transaction:<id>`), split by
category (`transaction_splits`, never more than the amount; the rest is `uncategorized`).

**Refunds and net paid.** A refund is a payment with `refund_of` set: the other direction, the same currency, never a
refund of a refund (`finance.refund`). Confirmed refunds never exceed the payment, and a refund's allocation to an
invoice never exceeds the payment's own allocation there (`finance.over-refund`). A refund is confirmed only after
its payment, and a payment with a live refund is neither rejected nor deleted (`finance.refunded`). An invoice's paid
amount is net: confirmed payments' allocations minus confirmed refunds' (`netPaidSql`, the same sum in code and
triggers), so a fully refunded invoice is `issued` again until the owner voids it, and `openTotals` counts it open.

**The bank.** A transaction is the statement and a payment is the settlement; they meet only through a transaction's
`payment`, which needs the same currency, direction and amount, and one transaction per payment
(`transaction.payment`). A payment without a transaction (cash) and a transaction without a payment (a fee, a transfer
between own wallets) are both normal. A wallet's balance on a day is its opening balance plus the confirmed, booked
transactions after the opening day up to that day; pending and proposed ones are shown beside it as `pending`, never
in it. It is summed each time; no running balance is stored. Nothing is converted: totals are per currency.

**Who writes what.** The owner's invoice, payment, refund, order, contract with a value, subscription, price and
transaction are confirmed at once; an agent's or an import's are proposals only the owner confirms or rejects
(`finance.owner-only`). A bot adds lines, allocations and splits only on its own still-proposed row. Products,
wallets, deals, leads, pipelines and a contract without a value are written directly by anyone; a wallet's opening
balance is the owner's only.

**Search.** `search all`'s `business` lane (`store.business.find`, `src/store/sqlite/business-search.ts`) finds
invoices, payments, orders, contracts, subscriptions, products, wallets and wallet transactions by words of their
numbers, names and descriptions, each matched where a word starts ("get" never finds "Widget"):
an invoice's number, counterparty and line descriptions, a payment's reference and payer or payee, an order's number,
shop and line descriptions, a contract's name and number, a subscription's name, a product's name and SKU, a wallet's
name and bank, a transaction's description, counterparty and reference as the statement gives them. It folds them in
memory per query, as `deals.find` folds titles (about 0.1 s for 10,000 rows of each type, about 0.2 s more for
100,000 transactions); there is no index, so a store written before a field was searched needs no rebuild. `custom:`
records, rejected rows and deleted ones are left out. Each hit carries its `review`.
Whether an import made a row is the row's own `source` (`import:<provider>`), not whether records point at it: the
owner's and agents' rows are `business:internal`, even when the owner mapped a record onto one. An imported row's
account is decided by one record, the oldest live record that maps to it, else the oldest deleted one; a record
mapped onto it later never moves it. That record is the hit's `source_record` (`provider`, `account`,
`external_id`). An imported row whose records all moved to other entities keeps its provider with an empty account.
A scope keeps the imported rows whose deciding record is in it; the rest are read only without one.
`store.business.accounts()` and `--source` skip an account whose records are all deleted. A profile that denies
`business.list` (or `business`) leaves the lane out of `search all`, which names it under `missing`, as `deals.list`
does for deals.

What a person, an organization or a deal amounts to across these relationships, their deals, money and messages
is one read each: [BUSINESS-CONTEXT.md](BUSINESS-CONTEXT.md).

### Relationships a source reports

`store.relations.syncReported(account, relationships, scope)` writes what a source account says as a diff keyed by the
relationship's unique key: one it newly reports is a `reported` link with the account (`confirmed = 0`,
`account_id`), or a `relationship` proposal when the account's setting `crm.<provider>:<account>.links` is `review`
(that setting governs new relationships only; links already stored stay usable); one it still reports is kept (no
history row, and no write when nothing changed); one inside `scope` it no longer reports is withdrawn (`deleted_at`),
never deleted, and only by the writer that wrote it (`links.source`, the call's `source`), so a CRM sync and an
import on one account never withdraw each other's links. A link the owner
confirmed is never withdrawn and stays `confirmed`, and once confirmed the sync takes it as present. Another role on
a pair is another relationship, never a conflict, except for a no-role link the owner confirmed or overrode whose
`metadata.source_role` (one word or a list) names the reported role: that is the same relationship, and the owner's
link stays the answer; either counts as `kept`. `metadata.source_role` is a list of the source's words (a row
written as one word reads as a list), and a relationship answers it as `sourceRoles`. `onOutcome` hears each
relationship once: `{ outcome, key, id }`. A link it writes carries the caller's `by.kind` as its author (`rule` when
absent). The only case where the owner's word stops the source: the owner
removed or rejected that very relationship, role included (every removal leaves a rejected `relationship`
proposal); the answer counts those in `skippedOwnerRejected`. A ref the store does not hold is an issue in the
answer, not an error.

The CRM sync uses it for every relationship a CRM reports: a contact `member-of` its companies with role `contact`
(the job title in `metadata.position`), a deal's or lead's contacts with their deal role, the deal's `assignee` as
`owner`, each active user `member-of` every own company the owner marked and the ones this CRM flagged, never another
CRM's (`organizations.metadata.own` with `own_by`: the CRM sets and clears only its own mark,
`knowledge.setOwnOrganization` sets the owner's, which no sync changes) as `employee` (an inactive user's withdrawn,
and every user's once no own company is left), and, when the CRM
lists departments, `reports-to` the head of the user's department, a head the head of the parent one
(`metadata.derived = "department-head"`; no head, no link). A CRM user is an identity `<account>/user/<id>`, joined
to a person by exact email as a contact is. With `crm.<provider>:<account>.company-types` mapping a company type to
`customer-of`, `supplier` or `partner-of`, a company of that type becomes a customer of, a supplier to or a partner
of each of those own companies; every stored company is checked once the run read the companies, so a new setting applies on the
next sync. A field the CRM left out (`organizations`, `people`, `assignee`, `type`, `users()`,
`departments()`, a user's `departments`) withdraws nothing. A relationship whose other end is not stored yet waits in
the account's sync state (`crm:pending-relations`, read and written once per page) and is written at the end of a
later sync; it is dropped when its row is deleted, after 30 days or past 5000, with one issue. A deal owner is not
waited for when the CRM lists no users. Each sync replaces `crm:gaps`, what it could not read (a kind the CRM has
not, users or departments not listed or refused with their code and the `scope` a refusal's details name, and gaps
a source reports through `context.gap`), which `crmGapsOf` reads. Every source call gets a `CrmCallContext`: a
source that makes more requests than the one the engine counts takes each with `context.spend()`, which stops the run
as `partial` once the budget is spent (WC-LIFE-16). A contact whose email
belongs to two people is named in the sync's issues until the owner separates it.

A records import uses it too, per chunk under the envelope's account: a deal's or lead's people, a contract's
parties, a person's `member-of` and an organization's `customer-of` and `partner-of`, each entity's set gathered from
every live record of the account mapped to it. A role comes only from its list; any other word is kept, with every
other word for that pair, as the list `metadata.source_role`, and the person's `fields.position` is
`metadata.position`. A delete, `records map` and `records match` report again what they change, and rejecting a
proposed contract withdraws its parties in the same transaction
([records envelope, § Relationships](../storage/records-envelope.md#relationships)). Its links' `source` is
`import:<provider>`, so it and a CRM on the same account never withdraw each other's.

Which deals and leads a sync copies is the account's `crm.<provider>:<account>.scope`: `mine` (the default) keeps
those with no assignee and those assigned to a user in `crm.<provider>:<account>.unassigned` (the CRM's numeric user
ids the owner chose, such as an integration's or a colleague's whose portal this is; `settings set` refuses any other
entry), or, while that list is empty, to the sign-in's own user. A chosen list replaces the sign-in's user: add your
own id to keep yours. `all` keeps every one. Contacts and companies are always
copied whole. A source names its own user with `self()`; a source without it is copied whole, and the answer's
`scope` (`{ mode, self, also }`) says what was applied. User ids are normalised once in core (`normalCrmUserId`:
`015` is `15`). The engine applies the scope to every page it gets, so a row a round of changes finds outside it,
such as a deal given to another user, is marked deleted at once (`outOfScope`); a source may also filter by
`context.scope` to read less, but lists every assignee's changes. Each deal and lead cursor keeps the scope it holds:
a narrower one is applied in the store, by each stored row's assignee, with no list from the CRM; a wider one lists
the kind in full again and runs no id pass. A narrowing under the default `mine` (no `scope` setting stored) that
would mark more than half of a kind deleted is held as `crm.narrowing-held` (and `held: true` on the kind), naming
the own user and the count, until the owner sets the `scope` setting; `--rescan` does not lift it. While it is held,
new pages are still read under `mine`, and only the stored rows outside it are kept: a sign-in whose user holds few of
the copy's deals is more likely the wrong one than the owner's wish. `config set` of `scope`, `self`,
`unassigned` or `stage-tasks` stops an agent's run (its own shell, or MCP with `mcp.authority`) with `permission_error`: the owner sets
them in a terminal. It guards against a change by mistake and is not a boundary: an agent that drops its markers or
writes the store file directly is not stopped. `self()` must answer a numeric user id (else `invalid_response`), and a source
with it fills every deal's and lead's `assignee` (a source contract case checks it). One account's copy belongs to one user: the first sync stores it as
`crm.<provider>:<account>.self`, a sign-in of another user is refused with the setting named, and
`settings unset` of it gives the copy to the next sign-in. `config set` of it is refused (SEC-201): only a sync
records it, since the copy's offline readers take its rule for that user.

The CRM user a sync signs in as is the owner: after the users are saved, the sync links that user to the owner's
person (`linkToOwnerByRule`), so the contacts of the owner's deals and leads have the `crm` tie. The user is `self()`,
or `signedInUser()` for a source that has no `self()` and copies whole (Attio's token's workspace member), asked once
after the users and only while the link is on; its failure is a gap of the run, not a failed sync. A person the owner
separated from themselves is not linked again, and a re-sync makes no second merge. A CRM user already on a person
with another source's identities, under a name that is not the owner's, may be the colleague whose sign-in this is:
the sync only proposes that link (`signal: account`), as for an account's own identity. For a shared or a
service sign-in the owner sets `crm.<provider>:<account>.owner-link` to `off` (owner-only, like `scope`): no sync links
then, and a link made before stays until the owner undoes it. Out of scope is a deleted mark, as for a row the CRM
deleted: `mine` hides those rows from lists and search, but their earlier copy stays in the store file. Deleting a
copy touches no relationship, so the owner's confirmed links stay and return with the row. An id list that is empty
never marks rows deleted without `--allow-deletions`, whatever the copy's size, and a pass after the adapter reported
a gap for the kind never marks any. `store status` reads both without a sync: each deal and lead row's
`scope` gives the setting, the scope its cursor reads new pages under (`all` under a source without `self()`),
and `held` while the cursor's `narrowing` keeps stored rows outside it.

A tracker's users (Linear, GitHub issues) and a code source's actors with a provider id (users and bots, not teams
or commit signatures) are people too, from store version 93: each is an identity under the account's provider and
the user's own id, seen by that account, saved through the same path as a messenger's contacts
(`saveAccountPeople`). A user with an address joins the mail person of that exact address. They take part in what
they did (`involvements`): an issue's `creator`, `assignee` and `commenter` (subject `tracker_item`, the issue), and a
change's `author`, `merger`, `reviewer` and `commenter` (subject `code_change`). Linking a user's identity, again
too, queues its issues through JSON indexes on the creator, assignee and comment author (version 93). They get no
tie, so they stay strangers, off the default `people list`. The person lane of `search all` reads every kind, so it
leaves out a stranger whose identities are all tracker users or code actors, or the mail contact the user's own
address made (`withoutSourceStrangers`); joined to a person mail or a messenger knows, they are found as that person.
The account's `contacts` list them, as it lists any identity the account has seen. A tracker or code sync links the
user it signs in as to the owner by the same rule as a CRM's (`linkToOwnerByRule`); the mail contact that user's own
address made, which no account has seen, does not count as another source. A store that held users or actors before
version 93 makes people of them on its first open (`source_people_to_fill`), then queues every issue and change of
those accounts once and recomputes them before the open returns, so an older build writing next finds nothing queued
(about 6 s for 2,000 users, 100,000 issues and 300,000 comments).

A content site's authors (WordPress) are people the same way from store version 94, and take part in the posts that
name them (`author`, subject `post`). Each site numbers its own users, so an author's identity id is
`<site>/author/<id>` (`contentAuthorIdentity`), escaped as a CRM contact's. A post lists its authors in a JSON array no index holds, so linking an
author's identity reads only the posts of that author's site. A store that held authors before version 94 makes
people of them on its first open (`content_people_to_fill`).

One full name alone never merges a person known only from these sources, or from a documents account (a Notion
page's people, a Drive file's owners), into anyone: the people scan proposes the pair instead (`fromSourcesOnly`,
score 0.4). An address or the source's own account still joins. The person lane of `search all` leaves such people
out unless the owner marked one (an alias or a note on an identity or the person, "this is a person"): a nameless
user the owner named is found. A name pair the owner turned down is not proposed again on a name.
Not yet: Jira (no CLI yet), WordPress commenters, commit signatures, and timeline links for these rows.

`crm.<provider>:<account>.stage-tasks` is the owner's one rule for the copy, not a workflow: a stage the CRM names,
`{"<stage id>": {"title": "…", "due_days": <0–3650>}}`, opens a local task when a deal enters it; a bare id is a deal's
stage and `lead:<stage id>` a lead's, since the two may share ids. After each `sync`, `openStageTasks` reads the
`pipeline_stage_changes` rows of the account's deals and leads past a mark kept beside the setting
(`<setting>.after`, never listed by `config`), skips a row's first stage (`from_stage_id` null), and opens one task
per configured move through `createTaskService().add` with `origin: "rule"`, source `deal:<id>/move/<change id>`,
source kind `deal` or `lead`, group the deal's ref, kind `request`, the rule's title, a description naming the deal,
stage, pipeline and responsible user, and a due date `due_days` after the sync. So a dismissed task never comes back
and re-entering the stage opens a new one. The duplicate review is skipped: every deal entering a stage shares the
title. The mark is set to the newest change when the setting is first saved and dropped when it is unset, so earlier
moves open nothing. A local `deals move` is a move like the CRM's and counts at the next sync. Changes are compared
between syncs, so A→B→C in between is seen as A→C. A source with `stageHistory` (Bitrix24's
`crm.stagehistory.list`) closes that gap: every `sync` reads each kind the source has after the last history id it
read (`crm:stage-history:<kind>`; the first read goes 90 days back), rules or not, and keeps each entry into a stored
stage as a `crm.stage-entry` record, on a deal the copy holds or not yet: it counts once the deal arrives. An entry no
stored deal claimed for 90 days is marked deleted, not removed: WC-DATA-7 allows a removal only by an explicit owner
command. `openStageTasks` opens tasks from the entries on stored rows made since the rules were first set (the mark's
`at`, which stays) and in the last 7 days (`STAGE_TASK_DAYS`), instead of from `pipeline_stage_changes`, with source
`deal:<id>/history/<history id>`, then marks them `handled` in their fields. The 7 days cover a deal a sync or two
missed; a deal that joins the copy later (given to the owner, or a wider `scope`) opens no task for its older moves. One reader, `stageEntriesOf`, gives a
row's stages to the funnel, `deals.stages` and `deals show`'s `stage_history`: the CRM's entries where the row has any,
else `pipeline_stage_changes`, never both, each marked `exact` or not. Once a row has an exact entry, its copied
changes older than the CRM's history are left out. `dealContext` lists the deal's open tasks by
group with its project's.

`pipelines show --since-time --until-time` (`deals.pipeline(ref, { since, until, zone })`, counted in
`pipelinePeriod`) answers the funnel over the rows made in the window, and beside it what closed on a day in the
window in the owner's zone (`closed`, with the won amounts per currency), the median days from made to won (`cycle`:
the CRM's entry into the won stage, else the closed day), the cohort by owner (`owners`), the ten most common lost
reasons and how many rows had an exact history (`history`). A row first seen closed counts as having reached the
first stage, and a stage the CRM removed stays only while a row stands in it. A `YYYY-MM-DD` bound is that day in
`zone`. A closed row keeps the closed day first stored when the CRM gives none, so a later edit does not move it; a
row that turns from won to lost or back takes the day of that change. The day is the owner's, of the CRM's last edit
time. `deals list` takes `updated:`, `created:`,
`closed:` (time ranges, `closed` by the owner's day) and `owner:` (`me`, the `self` setting's user, refused without
one; `none`; or the CRM's user id), and answers `meta.window`.

A sync also keeps, beside each contact's identity, a `crm.person` record: its owner, the CRM's times, its page and its
custom values, a field left out keeping its stored value (not `person`, which a records import matches into people).
A company's record keeps its owner and times the same way. A deal or lead whose assignee changes gets a
`crm.owner-change` record (`<kind>/<id>/<updated at>`, `from`, `to`, `at`), since a CRM without admin rights lists no
users to link. An activity may be on a contact or company the copy holds, and keeps `done_at`, the CRM's change that
closed it; a comment, call, e-mail or meeting that arrives done with no due
date was done when it was made (`created_at`).

A mail findings batch (`store.mailFindings`) also takes `invoice`, `payment`, `order` and `order_update` findings.
Staging runs what accepting would write through `store.finance` or `store.orders` and rolls it back, so a batch the
owner could not accept is refused with the same reason; an `order_update` needs the stored order of its
`supplier_name` and `number` (`order.not-found`). Accepting writes the owner's confirmed row with the cited mail as its
evidence; an `order_update` sets the status, the delivery day of a delivered one, and adds its mail to the order's
evidence. Certificate numbers, account ids and expiry dates are `fact` findings: the statement carries them.

A party the store may not hold yet is given by name: an invoice's `counterparty_name`, a payment's `payer_name` or
`payee_name`, an order's `customer_name`, each in place of the reference and with an optional `<party>_email` that
must have sent or received a cited email. Accepting finds the organization that address belongs to, else one with
an address at its company domain (never a free mail domain), else one of exactly that name (case and accents
ignored), else makes a `company`, and joins the address to it; more than one match is refused (`finance.party`). An
`order` whose shop and number already wait in a proposed batch is refused (`order.proposed`), as a stored one is
(`order.duplicate`).

`mailFindings.check` makes every check `stage` makes, the trial writes included, and rolls back, listing each
finding's problem rather than stopping at the first; `memo mail findings add --dry-run` is built on it. An unknown
field is refused with its name, its finding's id and kind, and the fields that kind takes (`finding.unknown-field`);
a missing one, such as `reason`, which every kind needs, with what that kind needs (`finding.missing-field`). Both
read `MAIL_FINDING_FIELDS`, which `mailFindingFieldsHelp()` prints for a host's `--help`.

## Source records and imports

`ingest(store, envelope, { account, dryRun })` and `ingestLines(store, jsonlLines(stream), options)` (`./services`) take
what a source sends: the v1 records envelope (`RECORDS_ENVELOPE_SCHEMA`, written out as
`schemas/records-envelope.v1.schema.json` and generated from `RECORD_TYPES`), as one JSON object or as JSONL streamed
line by line. [`docs/storage/records-envelope.md`](../storage/records-envelope.md) is the full contract: every type,
its fields and roles, the error codes and the example. Each record lands in `records`, unique per account, type and
external id, with its fields as untrusted JSON and a fingerprint of fields and relations: the same import twice
writes nothing. A revision below the stored one, or the same revision with other content, is refused
(`record.stale-revision`); a delete is soft. A field named like a secret or holding a known credential shape is
refused (`record.secret-field`). Every refusal carries a JSON pointer and a stable code.

A record becomes its entity as the registry says. What feeds a money total (an invoice, a payment, an order, a
contract with a value, a subscription and its prices, a bank transaction and its splits) is a proposal by the bot
`import`, never a confirmed row; a product, a pipeline, a deal or lead (on the `(account, external_id)` row CRM sync
writes), a wallet and a contract without a value are written directly. A payment's `settles` relations allocate it:
by the relation's `amount` when it has one (`record.over-payment` past the payment), else as far as the payment and
what other payments, confirmed or proposed, leave open on the invoice allow. A relation, a line's product or a deal's
pipeline whose target has no entity keeps the record waiting until it gets one.

A `person`, `organization` or `project` record is linked by one exact strong identifier: an e-mail, an E.164 phone
(without `+`, only one valid in the envelope's `phone_region`; otherwise kept as data and listed as `ignored`) or the
source's contact identity for a person, a `{scheme, value}` identity of a known scheme for an organization (an
e-mail under `org-email`, never a person's, also matching the `email` identity mail gave a company), the key for a
project. No match makes the entity (`records.created_entity = 1`) with the record's
identifiers; two or more leave it `unmatched`, with the candidates, for the owner's `store.records.map`; a name never
matches. The lookup is one function, `entitiesByIdentifiers` (`src/store/sqlite/record-matching.ts`), for the shared
matcher to take over. `store.records.match` runs it for a whole account. The owner may remap a record whose entity the
import made: what the account's records filled from it follows, and the old entity is answered as `unused`.

A changed record re-proposes a proposal the import made while nobody else changed or decided it (a digest of what the
import wrote is kept in the row's metadata), updates a direct row and an entity the import made in place, and is
otherwise `flagged`, the entity untouched. Invoices keep v1's rule: a change after projection is flagged. A dry run
holds one transaction across the stream; every other statement on the same handle is refused until it ends.

## Link proposals from scorers

`scanProjectLinks(store, { project, sources, since, write })` (`./services`) proposes a project's likely chats, mail
threads and people from what the store holds. Each `LinkScorer` is one file in `src/services/link-scorers/` and one
line in `SCORERS`: `chat-title`, `alias-hits`, `member-chats`, `member-dialog`, `chat-senders`, `mail-thread`. A
scorer only reads the sources it is given (there is no default account) and returns candidates with a weight, a
reason of ids and counts, never message text, and evidence references. The scan combines each pair's strongest
signal per scorer as 1 − Π(1 − w), keeps those at `threshold` (0.5) or more, highest first, and writes at most
`limit` (20) new ones through `proposeRelation` as the rule bot `wcat-scan` (`memo-scan` before store version 79), which only the owner decides. A pair a
link joins, or any rejected `relationship` proposal for it, is never proposed again, whatever the scorer or its
version; a pending one is updated in place under the same id, and an agent's keeps its author. People are found
only by an identity (a sender or a member): a person candidate without one, or with someone else's, is refused and
counted under `skipped.nameOnly`, and the owner is never one. A candidate may carry a `purpose` from the host's
configured list (`chat-title` reads one the title names). With `write: false` nothing is written. `project: null`
runs `PERSON_SCORERS`, today `email-domain`, the shared-domain rule `relationships scan` used, at 0.3.

`chat-senders` proposes the frequent senders of a project's chats. Its reason names the chat's title and size, and
its evidence starts with the chat's ref, so `proposalRegistry(store).list({ via: "<chat ref>", … })` returns one
group's senders together, for the owner to confirm or reject as a batch apart from the people they work with directly.
A chat's title is the one text a reason carries; it is cut to 60 characters.

## Document extraction

`./documents` exposes `extractText`, `importEngine`, limits and extraction types. Markdown/TXT/CSV/TSV
use UTF-8 text; HTML and RTF are read to their visible text. DOC uses `word-extractor`, a dependency of this
package; PDF uses `unpdf` and HTML `defuddle` with `linkedom`, installed into the WireCat data folder on first use; DOCX, XLSX, PPTX, ODT, ODS, ODP and EPUB use the bounded built-in readers. Spreadsheets (XLSX, ODS, CSV, TSV) read row by row under their header (`sheetText`). PDF results expose page spans. Missing engines,
unreadable files, scans requiring an agent, unsupported formats and oversized inputs are distinct.
Legacy XLS/PPT and automatic OCR are not supported.
