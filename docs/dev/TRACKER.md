# Trackers

`src/tracker/`, exported as `@wirecat/cli-core` and `/tracker/testing`. A tracker CLI (Linear first) writes its
sign-in and one adapter, a `TrackerSource`; the copy in the shared store, the sync, the commands and the contract kit
are shared, as for [CRMs](CRM.md) and [mail](MAIL.md). The tables are in the [schema](../storage/schema.md); this page
covers what runs over them.

## The domain

Eleven kinds, in the order a sync reads them: `team`, `user`, `state`, `label`, `project`, `field`, `milestone`,
`sprint`, `issue`, `item`, `comment` (`TRACKER_KINDS`, `src/domain/tracker.ts`). Each record carries the tracker's `externalId`, its `createdAt`,
`updatedAt` and `archivedAt` in epoch milliseconds, maybe `deleted`, and refers to other rows by their tracker ids: an
issue's `state`, `team`, `project`, `sprint`, `assignee`, `labels` and `parent`, a comment's `issue`. A state has one
of seven types (`STATE_TYPES`): `triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`, `duplicate`, so
"open work" reads the same whatever each team named its states. `duplicate` is closed as `canceled` is; it has a type
of its own because Linear (a Duplicate state) and GitHub (`state_reason: duplicate`) both name it, and folding it into
`canceled` would lose `type:duplicate`.

A sprint is a time-boxed run of a team's work: a Linear cycle, a Jira sprint. It has a `name`, a `number`, a `team`,
`startsAt`, `endsAt` and `completedAt`. Linear leaves most cycles unnamed; such a sprint is titled `Sprint <number>`.
Sprints have no chunks and are not searched: their names say little.

### Project fields and items

GitHub Projects keep their own columns beside an issue's fields, and one issue can sit in several projects. A `field`
is one such column of one project (`TrackerField`): its `name`, its `type` (`text`, `number`, `date`,
`single_select`, `iteration`, or `other` for a column the tracker fills itself, its own word kept in `trackerType`),
and for a single-select or iteration field its `options` (`id`, `name`, and an iteration's `startsOn` and `days`).
An `item` places an issue, a pull request or a draft in one project (`TrackerProjectItem`): its `title`, its
`contentType`, the copy's `issue` id when the copy holds the issue, its `key` and `url`, and `values`, one entry per
field it has a value in, by the field's id: the text, the number, the day, or the option's id. `values` given
replaces the stored ones whole, so a value cleared on the tracker leaves the copy. Both hang under their project
(`parent_id`), so `list(…, { parent: project })` reads one project's and `removeUnlisted(…, { scope: project })`
sweeps one project's after a full list of it. Neither has chunks nor is searched: an item's title is its issue's.
A manifest maps their plain fields; the options and the values are lists no rule maps, so an adapter or
`hooks.after` fills them. Linear has neither kind. `trackerItemView(item)` gives a CLI's own commands over them the
shape and the `untrusted` names the shared commands answer with.

### Deleted and trashed rows

A row the tracker still lists but calls deleted, as an issue in Linear's trash (`trashed: true`, with an `archivedAt`
too), is marked deleted in the copy when it is read so: a manifest maps `deleted` to that path. Archived alone is not
deleted. Linear moves no `updatedAt` when it trashes, restores or archives an issue (checked on 2026-11-24), so a read
of changes never sees the trash. The kind's `ids` call selects the same path, and `ids()` leaves a deleted row out, so
the daily id pass marks it deleted, as a row deleted outright. An issue marked deleted takes its comments with it
(Linear only archives them), and a comment read under a deleted issue stays deleted. A row the id pass lists again
after it was marked deleted is back, as an issue restored from the trash is, and an issue brings back the comments it
took; a comment stays deleted while its issue is. So a restore is seen at the next id pass, without `--rescan`.
Linear's audit log names a trashing (`issueDeleted`) but not a restore, and only to an admin key, so it is not read.
A source that names `deleted` names it on every read: a save keeps a field a read leaves out.

## The port

| Member | What the adapter does |
|---|---|
| `traits.kinds` | the kinds this tracker has, in `TRACKER_KINDS` order |
| `changes(kind, cursor, page?, context?)` | what changed since `cursor`, a page at a time; `cursor: null` lists everything. A tracker without a change feed reads by its modified time less an overlap and gives that time back as the last page's `cursor`. A dead cursor answers `{ reset: true }` |
| `ids(kind, page?, context?)` | every id the tracker holds of the kind, archived ones too, a page at a time |
| `self?(context?)` | the sign-in's own user id, which decides whose issues become the owner's tasks |
| `traits.scoped`, `scopes?(context?)` | a tracker read one container at a time (GitHub, a repository per team): the kinds read per container, and the containers the owner chose, as team ids. A call of a scoped kind reads only `context.scope` |

A tracker that takes writes has a `TrackerWriter` beside its source (`src/tracker/writer.ts`):

| Member | What the adapter does |
|---|---|
| `writes` | which of `create`, `update` and `comment` it takes (`TRACKER_WRITES`) |
| `createIssue(draft, options)` | a new issue from `TrackerIssueFields` with its `title`; answers the whole issue |
| `updateIssue(id, patch, options)` | changes the fields given, `null` clearing one, `labels` replacing the list; answers the whole issue |
| `comment(issue, body, options)` | a comment on the issue, by its tracker id; answers the comment |

Every field is the tracker's own id. `options` carries the write's `operationId` and the keys the owner was already
asked about (`confirmed`). None of them retries: a lost answer throws `outcome_unknown`. An answer with no record
(Linear's `success: false` without an error) is `invalid_response`, and the copy is not told the write was made; an
adapter whose write was made but could not be read back throws with `sent: true`.

Archived rows are listed, with `archivedAt`, and the copy keeps them marked. A row deleted outright is found only by
`ids()`. A source that pages inside one call asks `context.spend()` before each further request, and names what the
sign-in could not read with `context.gap()`.

## `syncTracker(source, store, account, options)`

For each kind: the changes since the kind's cursor, page by page, each page saved with the cursor after it
(`tracker:<kind>` in the account's sync state) in one transaction, so a page is saved with its cursor or not at all.
Then, once `passEvery` (a day) has passed since the last complete one, an id pass that marks deleted each stored row
the list lacks and that was not saved since the pass began; its marks, the end of the pass and the kind's `passAt` are
one transaction too. A pass that stops keeps the page it reached and the ids of each page read, one sync-state value a page
(`tracker:<kind>:pass:<n>`), so a page writes only its own ids. Each commit waits for the disk, so the
sync commits once a page of changes or ids, once to end a kind's id pass and once at the end of the run
([sync-writes](https://github.com/WireCatLabs/cli-testing/tree/main/performance/tracker/sync-writes)).

- **Containers.** A tracker whose source names `traits.scoped` and `scopes()` gets a round, a cursor
  (`tracker:<kind>@<team>`) and an id pass per scoped kind and container. A pass marks deleted only rows of its own
  container (a team itself, the states, labels, sprints and issues whose `team` it is, the comments of those issues),
  and only when it listed the container in full with no gap: a container the sign-in was refused in (gone, or out of
  the token's reach) keeps its rows and is named in `scopes.refused`. A container the owner took out of scope (`repos
  remove`) is not read and never swept; it is named in `scopes.removed`, and its rows stay, marked
  `out_of_scope_at` (store version 85): lists, search, `issuesByUrl` and meaning skip them, `get` and `issueByKey`
  still answer them with `outOfScopeAt`, and an owner's task from one of its issues closes. Each sync sets and clears
  the marks from the chosen containers, in the transaction that writes `tracker:scopes`, so a store an older build
  synced is put right too, and an issue written into a removed container (`issues create`) shows until the next
  sync marks it. A tracker-key mention links no marked issue: the marks relink the keys they change. When it is chosen again the marks clear, its tasks open again, and its cursors start over, so it is
  listed in full. A kind read across containers (GitHub's users) gets
  no id pass in such a tracker: it cannot tell a deleted row from one of a container taken out of scope. A tracker
  without `scopes` (Linear) syncs as before, under the same state names. `--allow-deletions <count>` lets that many
  through in each container's pass.
- **Budget.** The engine takes one request from `options.budget` before each call. A run that stops answers
  `state: "partial"` and `stopped`; the kinds it finished are skipped by the next run until every kind has had its
  round, so a budget smaller than the number of kinds still moves on.
- **Held passes.** A pass is held (`pass: "held"`, with the reason in `held`) and marks nothing when the list is empty
  while rows are stored, or when it would mark more than half of ten or more stored rows deleted: a tracker that lost
  rights lists none of what it can no longer see. Only `--allow-deletions <count>` (`allowDeletions`), an owner-only
  flag, lets up to that many through; `--rescan` does not. A pass after the sign-in reported a gap for the kind, in
  this run or an earlier run of the same pass, is held even then: what it could not read is not gone.
- **Failures.** A kind that fails is named in its result's `error` and the others still sync. A page that says there is
  more but gives no next page fails the kind.
- **The owner's tasks.** After the kinds, a sync whose tracker has `self` and issues brings the owner's tasks in line
  with the copy (`syncTrackerTasks`, below) and answers what it did in `tasks`. The user's id is read once and kept as
  `tracker:self` in the account's sync state and never read again, so a tracker CLI must key the account by the user
  it signs in as (its sign-in check names the user, as linear-cli's `viewer`), not by the workspace. Without `self`,
  or in a cancelled run, the answer has no `tasks`.
  When the budget is spent before the id is read, or the id or a task cannot be read or written, the tasks are left as
  they were and `tasks.skipped` says why; the copy is saved either way.
- **`rescan`.** Lists everything again and every id, dropping a round in progress. It keeps the held-pass guard. A
  rescan that stops goes on as one in the next run.
- **What the answer says.** `synced[].saved` and `progress.saved` count the rows that changed in the copy (new,
  different, deleted or back again), so a sync with nothing new answers 0; `store.tracker.save` answers the same.
  `deletions: { checked, due }` says when the id pass last ran for every kind (`null` before the first) and when it is
  next due: a sync between them finds no deletion. Each gap is in `gaps` with its message, and the CLI's answer names
  it in `meta.issues` as `tracker.kind-unread`, `meta.complete` false; the answer's own `complete`, which Desktop reads,
  stays as the sync made it, since a key that lacks a scope lacks it on every sync.

A save merges: a field the read left out keeps its stored value, so a partial selection never erases.

## `store.tracker`

`save`, `removeUnlisted`, `get`, `issuesByUrl` (below), `issueByKey` (`ENG-12`, any case, read from the index on `key_folded`, a `VIRTUAL`
column SQLite computes from the issue's `key`, so no write sets it; store version 84), `list` with issue filters (team, project, assignee
or none, sprint or none, state, state types through the state rows, label, archived), `find` over titles, descriptions
and comment bodies, `count`, and `people`: the tracker users whose e-mail an identity linked to a person has, joined
when read. Nothing is written to the people graph.

`find` matches words as a CRM's deals are matched (`src/search/word-match.ts`): a query word finds the same word, a
word it begins when it has four letters or more, or a word of the same stem by the default Snowball stemmers (Russian,
English, Spanish); a word of several parts (`ENG-12`) finds its parts in a row. `exact` keeps the words as written. The
word index `tracker_item_words` gives the candidates in one ranked read: rows holding the word, a word it begins, or a
word that begins with its stem (an English stem's final `i` left off, since Snowball turns `company` into `compani`;
the few English words Snowball stems irregularly, such as `skies` to `sky`, are not found by another form). The words
of each candidate decide. At most 2,000 candidates are read: rows holding all the words keep the index's order and the
reading stops once the page is full; with `anyWord` all of them are read and ranked by how many words they hold
first. When the index offered more, the answer has `capped: true`, and `hasMore` is set while the page found any.
Spelling is not corrected.

An issue's `links` are what the tracker keeps on it: pull requests, commits, documents (Linear's attachments), each
`{ url, title?, source?, metadata? }`. A list given replaces the stored one and an empty list clears it; a read that
leaves the field out keeps it. The title and the metadata are the provider's text, written by whoever named the
linked thing, so `issues show` and `issues list` name `links` in `untrusted`. No manifest rule maps it: an adapter
fills it, or a manifest's `hooks.after.issue`. `issuesByUrl(url, accounts?)` answers the live issues whose links or
text hold a URL (a pull request's: Q5 of the GitHub CLI plan), compared as a `url` mention stores it (tracking
parameters and the fragment dropped), from the `url` mentions their save wrote: `mentions (kind, value)` gives them,
so it reads no tracker row but the ones found. A store version is not needed for it. Rows saved before this build
have no such mentions until `mentions rebuild url` or their next change.

Issues and comments are mention sources (`tracker_item`, [MENTIONS.md](MENTIONS.md)) for `tracker-key` and `url`
only (an issue's text is its title, its description and its links' URLs, one a line): `save` finds them for the items whose title or text changed, in its transaction, and an issue saved with a new
key links the texts that named it before it was synced. A key in any stored text (`ENG-214` in a work chat) links to
its issue through `key_folded` when a tracker account of the text's scope holds its team; the sync reads every text
again once when a team key is new. An account's purge drops its items' mentions and unlinks the keys that named them.

Issues, projects and comments are searched by meaning too. Their chunks (`chunks.chunkable_type = 'tracker_item'`,
`chunkable_id` = `tracker_items.id`, `src/store/sqlite/tracker-chunks.ts`) are cut as a note's are: title and
description, or a comment's body after its issue's key and title (`ENG-12 Fix login`, a blank line, the body: a
comment's meaning is often only beside its issue), in pieces of `CHUNK_CHARS`, under the account's scope and id, dated
by the tracker's `updatedAt`. Only the embedded text has the issue; the word index and the hit keep the comment's own.
A comment of fewer than `SHORTEST_EMBEDDED_COMMENT` (16) characters, spaces and line breaks around it aside (`LGTM`,
`+1`, «Спасибо»), has no chunk: with its issue in front it was a near copy of the issue that filled the first results
in the [tracker-meaning study](https://github.com/WireCatLabs/cli-testing/tree/main/performance/search/tracker-meaning),
and its words still find it. Teams, users, states and labels have none. `save` rewrites an item's chunks only when its
title or text changed or it comes back, and an issue that is new, comes back, or changes its title or key cuts its
live comments again, in the same write; it drops the vectors no other chunk holds after the new chunks are in, so a
text another account shares keeps its vector. `removeUnlisted` drops the chunks of what it marks deleted (not on a dry
run); an account's purge drops them all. `refreshChunks`, run first by `embedTracker`, drops the chunks of items gone,
cuts every comment again once in a store whose `store_settings` key `tracker_chunks_cut` is not the current cut (a
store cut by 0.730–0.732, from the body alone; a store with no tracker chunks is marked cut at once), and cuts the
chunks of items saved before this existed, in short batches that stop at the deadline (`left`) and go on from there
the next time; `added` counts the items it wrote chunks for. `chunksToEmbed` cuts each chunk's text again and gives it
only when it hashes to the chunk's hash: a chunk an older build sharing the store cut another way is left out and its
item cut again, so no vector is made of other text than its hash names. `chunksToEmbed`, `chunksLeft`, `embedded` and
`nearest` serve `embedTracker` and `search all`: `nearest` reads only the accounts asked,
one at a time through the model's vector index (scan while it has none), keeps archived items and never deleted ones,
one hit per item by its best chunk.

## An issue as the owner's task

A task from an issue has `source` `tracker:issue/<externalId>`, `sourceKind` `tracker_issue`, kind `request`, and the
issue's key and title as its title (`ENG-12 Fix login`). The same issue never makes a second task.

- **Assigned to the owner.** `syncTrackerTasks(store, account, self)`, run by every sync, makes each live, unarchived
  issue assigned to `self` whose state type is open work (`triage`, `backlog`, `unstarted`, `started`) a task of origin
  `rule`. memo and Desktop list it with the other tasks; nothing is written to the tracker.
- **Picked by hand.** `trackerIssueTask(store, account, issue)` and `issues assign <issue>` make any issue the owner's
  task, whoever holds it (origin `owner`). An issue the sync already made a task of answers that task, opened again
  when closed. That task is the owner's pick from then on (`tracker:owner-picks` in sync state): the issue going to
  someone else no longer closes it.
- **The title is stored**, not resolved when read: lists, the board, search and filters read the task's stored title
  and its folded copy, as they do for a task found in a message. Each sync writes the issue's current key and title
  over it when they changed.
- **Closing.** A sync closes the task when its issue is completed (`done`), canceled, archived or deleted
  (`dismissed`), and a task of origin `rule` also when the issue is assigned to someone else or to no one. The reason
  says which, such as `the issue was completed in linear`. Tasks of any other `sourceKind` are never touched.
- **Reopening.** A task the sync closed, with one of those reasons, opens again when its issue's state is open work
  again (and, for origin `rule`, assigned to `self` again), in the status it had before; a state the copy does not
  hold yet reopens nothing. A task the owner closed stays closed, as a dismissed one does.
- **The owner's reopen.** Any status change of the owner after the sync's own close (its bot, `rule`; an agent's
  close is not the sync's) is the owner's call. It holds against the issue going to someone else or to no one for
  good. Against any other close it holds until a sync sees nothing closing the task (the issue open work and the
  owner's); the issue's next close then closes the task again. The sync keeps those ends in
  `tracker:owner-reopens-released`. To know them it reads the status events of every open task from an issue on
  each sync: one local query a task.
- **Limits.** The sync reads the tasks in the account's inbox: a task the owner moved into a project keeps its title
  and state. The issue's title wins over a title the owner gave the task.

## Commands

`addTrackerCommands(program, { app, open, writes?, documents? })` mounts `sync`, `issues list|show|search|assign`, and
`list` for `projects`, `sprints`, `teams`, `users` (each with its person), `states` and `labels`; with `writes`, the
writer's `TrackerWriter.writes`, also `issues create`, `update` and `comment` ([Writes](#writes)); with `documents`, a
`sync` that brings the documents too ([One sync with documents](#one-sync-with-documents)). Every `sync` then embeds
new issues, projects and comments (`embedTracker` in `src/services/tracker-meaning.ts`, no chunk cap, within the
deadline) with a model already downloaded, answered under `embeddings`. A run its budget stopped embeds nothing, and
chunks left make the answer incomplete with the same sync as its step. A missing model keeps the sync's report complete
and names the download in `missing` and `next`. Every text field from the tracker is named in the row's `untrusted`. Each list
narrows by its query, as `deals list` does: `issues list team:ENG label:Bug assignee:none type:started`, and
`archived:include` for archived rows too, and `sprint:<n>` or `sprint:none` for the issues of a sprint or of none.

`words` gives a tracker its own words for teams and sprints: GitHub's `{ team: { one: "repository", many: "repos" },
sprint: { one: "milestone", many: "milestones" } }` mounts `repos list` and `milestones list` and names them so in the
help and in its errors; the store's kinds and the `team:` and `sprint:` query fields stay. `list: false` mounts no list
for a word the CLI lists itself (gthb's own `repos list`). With no account kept (a token from the environment alone),
`tracker` is `null`. A CLI that is a tracker and mounts the shared
documents commands gives `documentLibrary` `tracker: true`, and its `status` then answers each sync round under
`tracker` in the WC-LIFE-14 shape (`trackerStatus`): `done` is the kind's rows not deleted, archived ones too (in the
container, for a scoped kind), `total` null, `state` `partial` while a round stopped before its last page, with `round` and `cursor_age_ms`.

- **Filters by name.** `team:`, `project:`, `assignee:`, `state:`, `label:` and `sprint:` take the tracker's id, or a
  name in any letter case, resolved in the copy as the writes resolve theirs (`trackerMatches` in
  `src/tracker/writes.ts`): a team by its key too, a user by e-mail, a sprint by its number or `Sprint <n>`; with
  `team:`, a state, label or sprint of that team (a label of no team too). A name no row has is refused with
  `tracker.reference` and the nearest names in `candidates` (each with its team), never answered with an empty list; a
  name several rows have matches each of them (every team's `In Progress`), except `team:`, which must be one.
- **An issue by what was printed.** `issues show`, `issues assign`, `issues update` and `issues comments create` take
  an issue's id, its key in any letter case (Linear's `ENG-12`, GitHub's `owner/repo#12`: whatever key the provider
  stores, matched whole, so no provider declares a shape), or the `tracker:<provider>/<account>/<kind>/<id>` ref that
  `search all` and `issues search` print (`trackerIssueNamed` in `src/tracker/tasks.ts`). A comment's ref names its
  issue. Another provider's ref is `ref.wrong-provider`, a project's or another kind's `ref.wrong-kind`, another
  account's `ref.wrong-account`, except for a provider with `globalItemIds`, whose folded hit may carry another
  sign-in's ref: the id is looked up in this profile's copy. `wcat show` summarises a `tracker:` ref from the store, and
  the seeded `linear` and `github` entries open it with `issues show` (`opens: { tracker: "issues show" }`).
- **`issues search`** ranks as the `tracker` lane of `search all` does (`searchTracker` in
  `src/services/search-all-tracker.ts`, over the same lane): the words joined into one query, so a shell-quoted
  argument is words in any order and only quote marks inside the query make a phrase; a question finds what holds some of its
  words; and by meaning too once `sync` built vectors. Each hit has `found_by`. Searched by words only, the
  answer says why in `missing` (`field: found_by`), with a `sync` step when the model is there but nothing is
  embedded, or a `models.download` step when the CLI has that command.

## One sync with documents

A tracker whose sign-in also reads documents (Linear's) mounts the shared documents commands beside these, and keeps
one `<cli> sync`, the command the owner and Desktop know. `documentLibrary(options)` answers the documents commands
without their `sync` (`status` stays) and that sync as a step; `addTrackerCommands({ documents: library.sync })` runs
it after the tracker's part ([DOCUMENTS.md](DOCUMENTS.md#shared-commands)):

```ts
const library = documentLibrary({ app, provider, words, source, ingestion, ... })
addTrackerCommands(holder, { app, open, documents: library.sync })
return [...library.commands, ...holder.commands]
```

- **The answer** is the tracker's report as `tracker_sync` has it, with the documents' answer under `documents`, as the
  shared documents `sync` gives it (entity `tracker_documents_sync`). `complete` and `meta.complete` are true only when
  both parts finished. Desktop reads the tracker's `synced` and `complete`, as for any tracker.
- **A part that fails** is named in its place (`documents: { error }`, or `error` and `synced: []` in place of the
  report) and in `meta.issues` with `source` `tracker` or `documents`, a failed document's included. The other part's
  answer still shows, as a partial answer that exits 0 (`meta.complete: false`), as a failed kind does; the shared
  documents-only `sync` exits non-zero there. When both fail, the tracker's error answers, its message naming the
  documents' failure too (an error envelope has no `meta`). A failed tracker part beside a skipped documents part
  answers with the tracker's error alone, as a tracker-only `sync` would. A cancel ends both.
- **One account.** The documents part is refused (`documents.other-account`) when its sign-in is another account of
  the provider than the one the tracker part synced, so the copy never splits into two accounts.
- **No folder chosen.** While no folder is chosen and the profile keeps no documents, the documents part is skipped,
  asking nothing and writing nothing: `documents: { skipped: "no folders chosen" }`, complete. A profile whose
  folders were all removed still syncs once more, so their documents leave the copy.
- **Flags.** `--rescan` lists both again; the documents' walk starts over at each one, so run it once and continue with
  a plain `sync`. `--max-pages` bounds each part's requests. It indexes the documents' pending text for meaning
  search, then, after both parts, the new issues, projects and comments, each within the run's deadline; a missing model
  leaves the tracker's report in place and complete, and `missing` names the download. `--limit`, the
  shared documents `sync`'s count of documents, is refused: it would bound one part only.
- **Going on.** One `tracker.sync` step, with `max_pages` and `timeout` as given, when either part stopped before its
  end or left passages without vectors; the documents' `sync.longer` step as they give it.
- **Runs.** The tracker's part is the run the answer's `meta.run_id` names (`sync`); the documents' part is a run of
  its own named `sync documents`, so `runs list command:sync` finds one run per sync.
- A CLI without `documents` keeps its `sync`, its answer and its permission key `sync` unchanged.

## Writes

`issues create --title <title>`, `issues update <issue>` and `issues comments create <issue> --text <text>` run
`createTrackerIssue`, `updateTrackerIssue` and `commentTrackerIssue` (`src/tracker/writes.ts`), over the
`TrackerWrites` the open profile's `TrackerRun.writes(command)` builds: the writer, the app and the profile's levels.

- **References from the copy.** `--team` takes a team's id, key or name; `--status <state>` a state of the issue's team,
  by id or name; `--label` (repeated, replacing the list) a label of the issue's team or of no team, by id or name;
  `--project` a project by id or name; `--assignee <user>` a user by id, name or e-mail; `--parent <id>` and `<issue>`
  an issue's key or id. The issue's team is the one named, else the copy's: an update that moves the issue looks in the
  new team. A name matches in any letter case and only when one row of the account's copy has it, every row read, not
  one page; two are refused with both as `candidates`, none with `tracker.reference` and the nearest names as
  `candidates`. A name the copy lacks is first looked for in one `changes` call from the kind's last sync cursor, and a
  single live row found there is saved to the copy and used: a label made after the last sync. One command asks once
  per kind. With no cursor, a reset, a page that says there is more, or a failed call (a refused sign-in fails the
  write), the refusal says the name is not in the copy and to run sync. A new issue without `--team` goes
  to the copy's only team; several teams are refused with the choices, and none says to sync (`tracker.team-required`).
  `--priority <n>` is the family's priority (`priorityOf` in `src/tasks/priority.ts`): low, medium, high, critical or
  none, a score from 0.0 to 1.0, or the old 0 urgent … 4 low; `urgent` is critical. It is written on the tracker's
  scale, `TRACKER_PRIORITY_LABELS`: critical 1, high 2, medium 3, low 4, none 0. An issue's answer has the tracker's
  `priority` and the family's `priority_label` beside it, which `--priority` takes back.
- **Clearing.** An empty value clears `--description`, `--assignee`, `--project` and `--parent`, and sets `--priority`
  to none; one empty `--label` clears the labels. A title and a status are never empty; an update with no field is
  refused.
- **Guard and journal.** Each write checks its command path, `issues.create`, `issues.update` or
  `issues.comments.create` (`TRACKER_WRITE_KEYS`), through the profile's guard (`profileWriteGuard`, shared with the CRM
  and content writes): a `deny` or `readonly` refuses, `ask` asks once at a terminal and needs `--yes` otherwise, and
  the setup ceiling caps every level. No built-in level tightens these three: as `deals.create`, they go ahead unless
  the profile says otherwise. The write's journal line carries the answer's `operation_id` (a manifest writer's
  `serviceApiWriter` adds its own line under `api.*`, as content's does); a lost answer is `outcome_unknown` with that
  id, and the owner syncs and looks before writing again, since a tracker does not recognise a repeat. `--dry-run`
  previews and sends nothing.
- **Someone else's issue.** An `--assignee` other than the sign-in's own user also checks `issues.assign-others`
  (`TRACKER_ASSIGN_OTHERS_KEY`), `deny` by default (`TRACKER_WRITE_DEFAULTS`) as `crm.assign-others` is; a profile
  lifts it with `issues.assign-others: allow` or `ask`. The own user is the `tracker:self` a sync keeps, asked of the
  source once when none is kept (`trackerSelfOf`); a tracker that cannot say treats every assignee as somebody else.
  A CLI adds `TRACKER_WRITE_EXTRA_KEYS` to `commandPermissions({ extra })` and `trackerAlsoChecks()` to its
  `alsoChecks`, so `--dry-run` names the key.
- **The answer is stored.** The tracker's answer is saved with `store.tracker.save`, as a sync saves a page, so
  `issues show` and the lists have it at once. A save that fails is `invalid_response` with `sent: true`: sync to store
  it, never write it again. The answer is the issue or comment as the read commands show it, its fields from the
  tracker named in `untrusted` (`issue.title`, `comment.body`). The owner's tasks follow the change at the next sync.

- **Due day, milestone and labels.** `--due` takes a day as the family reads one; empty clears it. `--milestone`, for a
  CLI that passes `milestones: true`, is looked for in the issue's project and gives an issue without one that project.
  `--add-label` and `--remove-label` (update only) keep the other labels and do not go with `--label`.
- **`--dry-run` resolves.** `plansPreview(command, planner)` (`src/cli/preview-plan.ts`) adds `plan` to a preview: the
  target, `changes` and `refused_by`. References are found as the write finds them, so a wrong one fails there too.
- **Raw `api` writes.** A CLI passes `references: trackerApiReferences(SOURCE, { api, open })` to `serviceApiCommand`:
  the ids in a raw write's body take names, an assignee checks `issues.assign-others` (WC-PERM-22), and an answer that
  selects the row's fields is saved to the copy. An answer of only the id is not: it would empty the row.

## `search all`

The `tracker` lane of `search all` (`RESOURCES_SEARCHED`) reads the copies of every account of a provider the registry
marks `tracker`, or those `--source` names, through `store.tracker.find`: issues, projects and comments by the words of
their title and text, and by meaning through `nearestTracker` when the query is words or
phrases (`OR` too, as notes take it) with no `title:`, not `exact`, and the model and some vectors are there. The two
lists are fused by reciprocal rank as notes' and messages' are, a question's hit voting once; a hit found both ways has
`foundBy` `["words", "meaning"]`, and its cosine places it among the other lanes'. `tracker: { by, meaningSkipped? }`
says how the lane was searched and, when by words only, why. A hit is an `issue` titled with its key (`ENG-12 Fix
login`), a `project` or an `issue_comment`, with ref `tracker:<provider>/<account>/<kind>/<id>`: two sign-ins see the
same issue under the same id. For a provider whose entry says `globalItemIds: true` (seeded for `linear`, whose ids
name one item in every workspace, and for `github`, whose node ids do the same), copies of one item (same provider, kind and id) that several accounts hold fold
into one hit, the best placed: its `account` and `ref` are that copy's, `accounts` names every account that holds it (that one
first), and it keeps the best cosine and every way any copy was found. The lane reads each list deep enough for the
folded page (the page times the accounts read, at most 500), and `accounts` in the answer still lists each account
read. A tracker whose ids are only unique within one site, as a CLI built from a config may be, keeps each account's
copy apart unless its entry says otherwise. Its title and excerpt are untrusted. A query naming a field an issue lacks (`from:`) skips
the lane with the reason. A tracker account that holds documents too (`linear`, `kinds: ["tracker", "documents"]`) is
read by this lane under its own key and by the notes lane as `notes:<id>`, each once, with or without `--source`. A
group naming `linear:<account>` holds its issues and its documents; one naming only `notes:<id>` holds the documents
alone. With no tracker account the lane is left out quietly, as events and meetings are. `linear` is seeded as a
tracker, since linear-cli registers no entry; `github` (gthb, alias `gthb`, `kinds: ["tracker", "documents"]`) is
seeded the same way before gthb ships. A CLI that gates lanes by list keys gates issues and comments by
`issues.list` and projects by `projects.list`.

## A tracker described as data

`trackerSourceFromManifest(manifest, { api, call, hooks? })` builds a `TrackerSource` from the generated API manifest
and a `TrackerManifest`, as `crmSourceFromManifest` does for a CRM. Each kind names a `list` call, a `changes` call
whose `variables` hold `"{since}"` (the cursor less `overlapMs`, ten minutes by default), an `ids` call that selects
only the id, and a `map` from our fields to paths in a row, in the CRM manifest's rule language. A selected object
the tracker answers `null` (`project: null`) is none, so the stored link is cleared.

Over GraphQL a call's `selection` replaces the operation's default one, so a tracker reads `state { id }` or
`labels { nodes { id } }`. `parseTrackerManifest` refuses a map path the selection leaves out, before any request:
a field missing from the request would read as "the tracker cleared it". The variables travel as the request body;
the selection rides on the request as `selection`, which the `api` group's GraphQL executor sends.

A map that reads `deleted` has its `ids` call select that path too, which `parseTrackerManifest` checks; Linear's
issues map `deleted: "trashed"` and read their ids with `nodes { id trashed }`. Linear's cycles are `sprint`, read
from `cycles` with `number name description startsAt endsAt completedAt team { id }`, and an issue's `sprint` is
`cycle.id`.

`self: { call, path }` names the signed-in user. `identified.<kind>: { pattern, call, path }` finds a row by an
identifier it does not carry (Linear's `P-ENG-12`), for a CLI that passes `identifiers: true`; `issues list` then may
ask the tracker. `hooks.after` corrects a record; `hooks.extend` adds methods.

`writes` maps each write to a mutation, in the shape the CRM manifest's writes use: `writes.issue.create` and
`.update`, `writes.comment.create`, each a call whose `variables` hold `"{values}"` (and an update's `"{id}"`), and
`fields`, our field to where it goes inside the values (`{ to: "stateId" }`). The tracker answers the written row at
the call's `items`, read by the kind's `map`. `parseTrackerManifest` refuses a write whose operation is a read or is
missing, a call without its slots, a field the kind does not write (`TRACKER_WRITE_FIELDS`), a create of an issue
without `title` or of a comment without `issue` and `body`, a comment update, a `"{since}"` in a write or an `"{id}"` in
a create, and a selection that leaves out a path
the map reads. Where `to` points inside the input type is checked by the fake, against the schema. Linear's:

```ts
const issueRow =
  "id createdAt updatedAt archivedAt identifier title description url priority dueDate completedAt canceledAt " +
  "state { id } team { id } project { id } assignee { id } creator { id } parent { id } labels { nodes { id } }"
writes: {
  issue: {
    create: {
      operation: "issueCreate",
      variables: { input: "{values}" },
      selection: `success issue { ${issueRow} }`,
      items: "issue",
    },
    update: {
      operation: "issueUpdate",
      variables: { id: "{id}", input: "{values}" },
      selection: `success issue { ${issueRow} }`,
      items: "issue",
    },
    fields: {
      title: { to: "title" }, description: { to: "description" }, team: { to: "teamId" }, state: { to: "stateId" },
      assignee: { to: "assigneeId" }, priority: { to: "priority" }, labels: { to: "labelIds" },
      project: { to: "projectId" }, parent: { to: "parentId" },
    },
  },
  comment: {
    create: {
      operation: "commentCreate",
      variables: { input: "{values}" },
      selection: "success comment { id createdAt updatedAt archivedAt body url issue { id } user { id } }",
      items: "comment",
    },
    fields: { issue: { to: "issueId" }, body: { to: "body" } },
  },
}
```

`trackerWriterFromManifest(manifest, { api, write, command })` builds the `TrackerWriter`. `write` is the CLI's
`serviceApiWriter`, the `api` group's own write path, bound to the command the owner ran: it checks the operation's
`api.*` key and the body against the schema too, so `api.issue-create: deny` stops `issues create` as well. The keys
the tracker's command asked about are passed on as confirmed, so the owner is asked once. A field the manifest does
not write is refused before anything is sent (`tracker.write-unsupported`). A value is sent as given; the owner's text
is never filled as a slot.

A `wirecat.config.ts` with `category: "tracker"` needs its `source`; `spec.kind: "graphql"` names an introspection
result.

## The contract kit

`trackerSourceContract(make)` checks an adapter: full lists in the domain's shape, every held row listed, a cursor read
again, `ids()` covering the full list, a dead cursor answering reset, a clock off by ten minutes either way, an archived
row still listed, a deleted row leaving `ids()`, a trashed row read as deleted and left out of `ids()`, a list cut after
its first page, a spent budget ending a call that pages inside, and `self()`, when the tracker has it, naming one of its
users. `fakeTrackerSource` and `exampleTrackerRows` are an in-memory tracker for tests.

A source built from a manifest runs the contract with no code for the service, as a CLI made from `wirecat.config.ts`
does in its generated test:

```ts
for (const { name, run } of trackerManifestContract(SOURCE, { api, definitions })) it(name, run)
```

- `trackerManifestFake(manifest, { api, definitions })` is cli-base's strict `graphqlFake` with a tracker behind it:
  three rows of each kind, sampled within every selection the kind's calls send. The values the map reads are written
  where it reads them: ids `issue-1`, a fixed seeded time, a state type from `STATE_TYPES`, an enum's own value. A
  field that points at another kind (`state.id`, `assignee.id`, `labels.nodes` with `each`) holds that kind's first
  row.
- It answers each call within its selection, two rows a page by the operation's cursor. A change read keeps the rows
  whose `updatedAt` is at or after the value at its `"{since}"` (after it, for `gt`), oldest first. An operation that
  takes `includeArchived` hides archived rows unless the call sets it.
- The only filter it applies is that since, and it must sit at `<the map's updatedAt path>.gte` or `.gt` inside
  `filter`. Every call is refused when the since sits elsewhere (`createdAt.gte`, `updatedAt.lt`), when a list or id
  call sends a `filter` (sync would mark the rows it leaves out deleted), and when a change call's `filter` holds
  anything beside the since. Any other variable the fake cannot interpret, such as users' `includeDisabled: true`,
  is trusted: it only picks which call of the manifest is answered, and the fake answers as if the tracker applied it.
- A call whose fixed variables match no call of the manifest, a cursor the fake never gave and an unreadable since are
  refused and listed in `fake.refusals`, beside `graphqlFake`'s own (an unknown variable, a field the type lacks).
  `touch`, `archive`, `trash` and `remove` change a row on the tracker's side. Building the fake fails for a kind with
  `changes` whose `updatedAt` the map does not read from a path.
- `trackerManifestFixture` adds the source over it, the ids it holds per kind (`held`), a dead cursor (`"not a time"`,
  which the source answers with `reset` itself, without a call: the case checks the source, never the fake or the
  tracker's own refusal of a stale cursor), and the faults on the issue kind, else the last kind with `changes`:
  `skewed` and `change`, `archive` when the map reads `archivedAt`, `trash` when it reads `deleted` too, and `remove`.
  `trackerManifestContract` runs `trackerSourceContract` over it and fails a case whose calls the fake refused, with the
  refusals as its message.
- With `writes`, it answers the mutations: a create adds a row, an update changes the row its `"{id}"` names, each
  answered within the call's selection at its `items`, and an update of an id it does not hold gets the tracker's own
  error. `graphqlFake` refuses variables that break the input schema (an unknown field, a missing required one such as
  Linear's `teamId`), and the fake also refuses a value no write rule names.
- It answers GraphQL operations paged by a cursor only. It answers `self` with the first user, the one every row that
  points at a user names, so a sync over it makes the owner's tasks from its open issues.

The write side has its own kit. `trackerWriteContract(make)` checks a `TrackerWriter`: its `writes`, a create
answering the whole issue in the fields it was given, a one-field update keeping the others, an update clearing the
assignee, project and labels, a comment answered with its body as written (slot-like text included), and a lost answer
being `outcome_unknown` after one request. `fakeTrackerSource` is a writer too (`sent`, `loseNextAnswer`). A writer
from a manifest runs it over the fake, failing a case whose calls the fake refused:

```ts
for (const { name, run } of trackerManifestWriteContract(SOURCE, { api, definitions })) it(name, run)
```
