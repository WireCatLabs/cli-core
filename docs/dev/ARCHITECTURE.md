# Architecture

What the package is made of and where the seams are: the map of what exists. Open work is in
[the backlog](BACKLOG.md).

## The one rule

**Nothing here knows a messenger.** A CLI's adapter translates its provider's objects into the
domain types, and `biome.json` refuses any import of `@mtcute/*`, `ws` or an adapter directory
under `src/`. What only one provider has travels in `providerMetadata`.

## Responsibility and dependency boundaries

Follow the shared
[modularity standard](https://github.com/WireCatLabs/cli-base/blob/main/docs/dev/MODULARITY.md).
cli-base owns framework primitives; cli-core owns provider-neutral domain behavior and use cases;
provider applications own vendor translation and account/resource binding.

| Module | Responsibility |
|---|---|
| Domain modules such as `src/meetings/` and `src/tasks/` | Models, references, validation and capability ports; no transport runtime or SQL implementation |
| `src/persistence/native/` | Native recording partial storage and publication recovery over meeting ports and ordinary-file helpers; hosts choose layout, codecs and limits ([partials](NATIVE-RECORDING-PARTIALS.md), [publication](NATIVE-RECORDING-PUBLICATION.md)) |
| `src/files/` | Ordinary-file validation and native writer leases behind narrow ownership contracts; hosts supply archive layout ([guide](FILE-LEASES.md)) |
| `src/services/` | Use-case orchestration over injected narrow ports; no provider SDK or concrete store imports |
| `src/store/sqlite/` and store drivers | Persistence adapters, SQL and transaction boundaries |
| `src/cli/`, `src/mcp/`, domain `/cli` and `/mcp` entries | Transport parsing and result presentation; call shared policy rather than copying it |
| Provider application's composition root | Choose account, bind store and provider ports, enforce lifetime and close-before-output |

Persistence adapters are part of Core; vendor adapters are not. Keep this distinction when adding
meeting providers. A service may depend on an exported store contract without importing its SQLite
implementation. New CLI/MCP capabilities share validation, account-bound reader contracts and answer
mapping. Split substantive orchestration, transport parsing and formatting into coherent modules;
do not grow an existing handler into a second service layer. These boundaries are review rules;
existing import restrictions and type checks enforce only the subset configured in the repository.

## CLI design references

The command interface follows a shared [adoption profile](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/commands.md#wc-cmd-28--use-the-external-command-line-references-as-a-baseline-and-keep-the-projects-choices-where-they-differ):
[POSIX utility conventions](https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap12.html)
for utility syntax, [GNU CLI conventions](https://www.gnu.org/prep/standards/html_node/Command_002dLine-Interfaces)
for common options, and [CLIG](https://clig.dev/) for modern CLI design. The standard records our
additional agent contract and deliberate differences. These references do not choose a particular
resource hierarchy; `stats` is a project decision.

The shared program shell owns parsing and error routing; the renderer owns machine output;
command discovery describes the tree; services own use cases and write guards enforce permissions.
CLI and MCP are two adapters over those services. The [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
governs the latter; [Agent Skills](https://agentskills.io/specification) describes the portable
agent guidance format. Agent-oriented design references and their applicability are linked from
the standard, so a reader need not treat a project example as a formal standard.

The [compliance audit](CLI-COMPLIANCE.md) distinguishes source evidence, isolated observations,
intentional deviations and work still needed. This architecture page does not certify complete
conformance or imply that planned command paths are already implemented.

## Modules

The optional [bounded context reader](CONTEXT-EVIDENCE.md) reads explicitly selected local
messages, mail and imported documents without index/model work. It is a shared SDK foundation;
meeting preparation includes communications only through explicit host-captured selections.
The project-candidate SDK separately matches bounded host-supplied evidence against existing project
names, keys and aliases; it neither reads other meetings nor confirms membership.
[Project evidence gathering](PROJECT-GATHERING.md) plans bounded reads of those context readers across
alias, keyword and person lanes and returns cited evidence with a resume checkpoint; it writes nothing.

The package has seven entry points: `.`, `./start`, `./mcp`, `./documents`, `./mail`, `./testing` and `./preload`;
`src/entries/` says which area goes into which. `pnpm build` ends with `scripts/bundle-dist.ts`, which bundles them
into `dist/bundle/`: what `./start` loads is one chunk, the rest of what `.` loads another, and a CLI's `--help` reads
about four files of cli-core. The other entries and every lazy `import()` stay chunks of their own.

| Area | Entry point | Directory | What it holds |
|---|---|---|---|
| core | `.` | `src/domain/`, `src/render/`, `src/resolve.ts`, `src/terminal/` | the domain model (`models.ts`, types only), message locators, message rendering, name resolution that refuses rather than guesses, the secret prompt, the terminal QR code |
| documents | `./documents` | `src/documents/`, `src/services/documents/`, `src/fetch/` | Provider-neutral file contracts, scoped ingestion/sync, document knowledge and evidence-backed extraction, and the one-page fetch for a link the owner adds; existing readers remain available — see [Document workflows](DOCUMENTS.md) and [Reading one page](#reading-one-page) |
| store | `.` | `src/store/` | the SQLite seam and the shared message store |
| sends | `.` | `src/sends/` | the send guard: the permission levels, the read-only lock, the recipient list, the hourly limit, the journal (never the text), the send id |
| speech | `.` | `src/speech/` | the pinned catalogue, shared model directories, verified installer, installed-only bounded PCM recognizer, per-channel decoding (ffmpeg included), timed local pieces, OpenAI transcription and `cloudSpeech` for a host that opts a profile in; import alone loads no engine, and the voice engines install on first use ([Engines](#engines-installed-on-first-use)) |
| charts | `.` | `src/charts/` | neutral chart data and a replaceable renderer interface; SVG rendering loads the bundled ECharts only on demand; a separate PNG encoder uses resvg, installed on first use, and bundled fonts |
| models | `.` | `src/models/` | purpose-specific text generation with typed image inputs, OpenAI-compatible and Anthropic adapters, strict options, injected key/consent resolvers; no configured provider means no call |
| services | `.` | `src/services/` | the use cases, once each, that commands and MCP tools call — see [Services](#services) |
| background | `.` | `src/background/` | what any background process needs and no messenger: the lock per app and profile, whether a PID is alive and ours, the machine seam tests replace, systemd and launchd units — `serve` and `server` are built on it, each CLI's server stays its own (NEED-492 C) |
| cli | `.`, `./mcp` | `src/cli/`, `src/mcp/` | the command skeleton, the shared commands and the MCP server |
| start | `./start` | `src/cli/entry.ts` | `startCli` without the barrel: its own small chunk of the bundle, checked by `check:dist`; a bare `--version` never loads the program |
| sqlite-runtime | `./start` | `src/sqlite-runtime.ts` | `ensureSqlite`, the first thing `tg` and `max` run: restarts the command with the bundled SQLite when the system's lacks FTS5 — see [The store](#the-store) |
| parity | `.` | `src/parity/` | the command manifest, page and wording checks behind `cli-core-parity`, which compares `tg` and `max` |
| testing | `./testing` | `src/kit/` | the adapter kit: a fake adapter, the contract cases and their seed — see [the adapter guide](ADAPTERS.md). `src/testing/` is this repository's own test setup and is not published |
| tasks | `.` (and `./testing`) | `src/tasks/` | open tasks: model, `TaskStore` port and service — see [Open tasks](#open-tasks) |
| meetings | `.` (and `./testing`) | `src/meetings/` | events and meetings, the provider and store ports, pull, import, commands and MCP reads — see [Meetings](MEETINGS.md) and [provider integration](MEETING-PROVIDERS.md) |
| calendar | `.` (and `./testing`) | `src/calendar/` | the calendar provider port, the sync engine over `EventStore`, the shared commands and MCP reads; the store types stay in `src/meetings/`, which depends on nothing else but the query simplifier `src/search/service-query.ts` and, in its commands, the past-time grammar `src/services/moment.ts` — see [Calendars](CALENDARS.md) |
| constants | `.` | `src/constants/` | the packaged constants (`constants`, `constantsSchema`), the app a sign-in uses (`googleApp`, `microsoftApp`, `oauthApp`) and `doctor`'s report of it (`oauthClientReport`) — see [Constants](CONSTANTS.md) |
| mail | `./mail` (and `./testing`) | `src/mail/` | the mail source port, the sync engine over `store.mail` (resume points, rules, deletions, attachment text), sender scoring and the contract kit — see [Mail](MAIL.md) |
| crm | `.` (and `./testing`) | `src/crm/` | the CRM port, the sync engine, the guarded writes, the live `people`, `organizations` and `users` commands, the `files` commands, the adapter helpers and the contract kit — see [CRM](CRM.md) |
| tracker | `.` (and `./testing`) | `src/tracker/` | issue trackers: the `TrackerSource` port, the sync engine over `store.tracker` (changes by cursor, deletions by an id pass), the issue → owner task link, the shared commands and the contract kit — see [Trackers](TRACKER.md) |
| content | `.` (and `./testing`) | `src/content/` | content sites: the `ContentSource` and `ContentWriter` ports, the sync engine over `store.content`, posts commands with publishing behind `posts.publish`, the manifest source and writer, and the contract kits — see [Content](CONTENT.md) |
| google | `.` | `src/google/` | what every Google API client shares: `googleError` turns a refusal into a `CliError` by Google's reasons, and `googlePages` reads every `pageToken` page, refusing a repeated token |
| sftp | `.` | `src/sftp/` | a read-only SFTP client and an SSH tunnel that only forwards: `session.ts` holds the host-key pin, deadlines, retries and run events; `ssh2.ts` is the only file that loads `ssh2` (an optional peer, imported on first use) — see [SFTP](../sftp.md) |
| mount | `.` | `src/mount/` | a read-only WebDAV server on 127.0.0.1 over a `MountSource` port (stat, list, read a range), behind a per-run secret, for the system's own client to mount — see [Read-only mount](../mount.md) |
| office | `.` | `src/office/` | in-place edits of `.xlsx` cells and `.docx` paragraph text for a service with no document API: spliced into the original XML, every other zip entry copied byte for byte; new files from rows or styled paragraphs — see [Editing Office files](../office.md) |
| sql | `.` | `src/sql/` | a read-only SQL reader: `reader.ts` opens mysql2 or pg (optional peers, imported on first use) read-only, pages a host's table and maps driver errors — see [SQL](../sql.md) |

Every document and every meeting of every account, as a page lists them, are [Listings](LISTINGS.md): services over
`store.listings`, with the request builders in `.`.

The README's table lists what each export offers; this page does not repeat it.

## The store

[Read-only store opening](STORE-OPENING.md) separates native read-only handles and existing-schema
checks from the ordinary opener's maintenance, while reusing the same lazy store adapters.

`openCache` (`src/store/open.ts`) opens `node:sqlite` under Node and `bun:sqlite` under Bun. Both
imports are dynamic: a static import of the other runtime's module fails at load time, before
anything can catch it. `pnpm smoke:bun` is what proves the Bun half.

Before it opens the file, `openStore` checks once per process that the runtime's SQLite has the
full-text search the migrations need (`assertStoreCapable`), and refuses with what to install. The
version number does not tell: official Node 22.0–22.15 has SQLite 3.46–3.49 without FTS5. Full validation runs the
built package on Node 22.15.0 to see the refusal (`scripts/check-old-node.mjs`).

Where the runtime's SQLite can be swapped, ours from `@wirecat/cli-core-sqlite` (built in
`packages/sqlite`, published by `.github/workflows/sqlite.yml` with one optional package per platform) takes its place
(plan):

- **Bun on macOS** always loads ours (`bunDatabase`, `src/store/drivers/bun-sqlite.ts`), once, before
  the first database: Bun uses the system's library there, which can be too old.
- **A Linux distribution's Node** links the system's `libsqlite3`. `ensureSqlite`
  (`src/sqlite-runtime.ts`, exported as `@wirecat/cli-core/start`) is the first thing
  `tg` and `max` run: when the system's SQLite fails the check above, it starts the command again
  with ours first on `LD_LIBRARY_PATH`, before anything is read or sent. Full validation runs it on Ubuntu's Node
  with SQLite 3.42 (`scripts/check-sqlite-restart.mjs`).
- Official Node and Bun on Linux and Windows build SQLite in; nothing is swapped.

`openStore` (`src/store/store.ts`) is the **one file for every messenger and account** — tg's
profiles and max-cli's bots write the same database, keyed by provider and account. Its path comes
from `storePath` (`src/store/path.ts`), the only place that turns `MESSAGING_STORE` into a path. Without it the file is `wirecat.db` in the WireCat folder (`~/.local/share/WireCat/`, `%LOCALAPPDATA%\WireCat\Data\`; `WIRECAT_STATE_DIR` moves the folder, the models live in its `models/`).
A run that moves the tool's own folders (`<PREFIX>_STATE_DIR`, `_CACHE_DIR` or `_CONFIG_DIR`) but names neither
variable would open the owner's real store; `run()` and `startCli` give it `WIRECAT_STATE_DIR=<moved state folder>/wirecat-store`
instead (the cache or config folder when the state one did not move) and say so on stderr (`movedRunStore`,
`src/cli/moved-run-store.ts`). A moved `HOME` or XDG folder already moves the store with it; wcat's own folders are the store's.
The other way round, a run that moves the store into a temp folder (`WIRECAT_STATE_DIR` or `MESSAGING_STORE` under
the system temp folder, `/tmp` or `/var/tmp`) but not the tool's own state would write its runs, schedules and locks
into the owner's real state folder; it gets `<PREFIX>_STATE_DIR=<store folder>/<command>-state` and a stderr line
(`movedStoreState`). A store moved anywhere else is the owner's choice, and the tool's state stays where it was.
`mcp config` copies the variable into the entry it prints, so the server it starts opens the same file.

Every `MessageStore` method is async and is **one whole operation**: inside the SQLite store each
write runs as one synchronous `BEGIN IMMEDIATE` transaction, with no `await` between `BEGIN` and
`COMMIT`. The interface has no `transaction(callback)`. The driver is synchronous, so an `await` inside a
transaction would let the commit run before the awaited part; and since a method never yields
mid-transaction, two calls on one store in `serve` or `mcp` cannot interleave inside one `BEGIN`
(phase 1 plan, D3). A large write therefore
blocks the event loop while it runs — keep writes in bounded batches.

**One method is several transactions on purpose:** `replaceConversations` (phase 3). A chat of 1M
messages takes seconds to write, and every other process waits at most 5 s for the lock, so it writes a
new **build** of the chat's links and conversations in transactions of ~250 ms with a 120 ms pause
between them, makes the build current in one more, and drops older builds the same way. Each
transaction runs synchronously to its `COMMIT`; the pause is between them. Readers see only
`conversation_state.current_build`, so a half-written or failed build is never read. Without the pause
the next `BEGIN IMMEDIATE` wins the lock again at once and a waiting process sees no gap
([`bench/disentangle/`](../../bench/disentangle/README.md), plan
phase 3, C3).

**The user's agent links what the rules leave open** (phase 4, plan). The CLI
never calls a model ([NEED-405](../storage/decisions.md)); it hands the agent batches and stores its
answers, in `src/store/sqlite/batches.ts`:

- **A batch** is the earliest live message that needs the agent — no reply the messenger records, no
  current agent answer — and the next `--size` live messages, plus `BATCH_CONTEXT` (50) messages before
  it as context. The rules' current links come along as candidates. No table holds batches.
- **The batch id** (`batchId`) names the chat, the first and last message to answer, and a hash of every
  live message between them. `links add` reads that span again and refuses the answer when the hash
  differs: a message added or deleted inside it means the agent answered a window that moved. Answering
  some of its messages leaves the id valid.
- **An answer is checked whole before anything is stored** (`saveAnswers`): every message one the batch
  asks about, each parent in the batch and earlier than its message, no message twice, confidence 0–1, a
  model named. One refusal stores nothing. A message's new answer replaces its earlier one; the rows are
  `message_links` with `source = 'agent'`, outside any build, so a rebuild keeps them. An answer goes
  stale when its message or parent changes after it was written, and the message needs the agent again.
- **The choice** (`choose`, `src/conversations/link.ts`): the messenger's reply, then a fresh agent
  answer — including "starts a conversation", which drops the rule's parent — then the most confident
  rule. An answer naming a message the chat no longer holds leaves the choice to the rules.
- **Permission**: `conversations links` has its own key, `conversations.links` (`keyForCommand`,
  `src/sends/permissions.ts`), so a profile read-only on messages can still link — the answers write
  only to the local store. `batches next` shows message text and is checked as `messages`.

**Chunks and vectors** (phase 5, plan). Each build
also writes `chunks` rows of type `conversation`, with their message range in `chunk_messages`: a conversation cut at message boundaries into pieces of at most
`CHUNK_CHARS` (`src/conversations/chunks.ts`), each with its first and last message and the sha256 of
its text. A message longer than a chunk is split into overlapping pieces (`splitText`), a chunk each, and
such a chunk also keeps the stretch of the message it holds (`text_start`,
`text_end`), so every reader below cuts the text the same way. The text is never stored. Chunks cascade with their conversation, so old builds' chunks go
with them. `chunk_vectors` is keyed by model and that hash, with no chat: a rebuild writes new
conversation rows, and a vector tied to them would be thrown away each time, while a chunk whose text
did not change keeps its hash and finds its vector again. `conversations embed` reads a chunk's messages
again (`chunksToEmbed`, `src/store/sqlite/vectors.ts`), rebuilds its text with `chunkTextOf` and embeds it
only when the hash still matches; a chunk whose messages changed since the build waits for the next one. A
search re-reads each meaning hit the same way (`chunkFreshness`) and marks it stale or drops it, and
`tombstone` deletes the vectors of the chunks a deleted message was in (`purgeVectorsOf`); how fresh each chat
is, is one query (`readiness`) behind `conversations status` and search's `readiness`. The same readiness picks
what `conversations links rebuild` and `embed` without `--chat`, `search conversations --catch-up` and MCP `conversations_refresh` do:
one service method, `embeddings.refresh`, bounded by chats and chunks. How
the search over them works, end to end and measured: [search-indexes.md](../storage/search-indexes.md#search-by-meaning).

**The owner's tags** are one table, `tags`, for a chat, a person (an `identities` row) or a
message — `taggable_type` and `taggable_pk`, so no foreign key. Triggers in the file drop a message's tags
when it is deleted or tombstoned and a chat's when it is deleted, so a build that knows nothing of tags —
0.49.0 included — cannot leave one behind; identities are never deleted. `tag:` in a strict search
compiles to one exact condition over the three (`src/store/sqlite/lucene.ts`), and `tags` commands and
MCP tools write through `services.tags` with their own permission keys (`tags.add`, `tags.remove`).

**A chat that takes a new id** (WhatsApp moving a person from phone number to LID) goes through
`store.chats.rekeyChat` (`src/store/sqlite/chat-rekey.ts`). A pushed `HistoryBatch.rekeys` reaches it
before the batch's messages through `rekeyChats`: the pairs in order, each in its own savepoint, in passes of
one transaction that each hold the write lock for about 50 ms, with a 25 ms pause between passes. The first
`serve` after an upgrade re-keys every phone-form chat; one transaction per re-key kept the lock so busy that
another command waited seconds for it. Once the store is about to close or refuses a whole pass, every re-key still
queued is given up with one warning and one `rekeys_not_applied` event that counts them; the next `serve` hands the
stored chats over again, and the messenger re-keys them then. Everything hangs off `chats.id`, so a chat stored only under the old id is
renamed in place. When both ids are stored, the old row is kept and the other merged into it: messages
move, a message id held in both keeps the old row's copy (deleted if either was), every `chat` and
`message` pointer (`pointerPairs`) moves, and the emptied chat is purged. The `sync_cursors` keys, task
locators and unresolved `msg:` evidence links that spell the chat id are rewritten in the same transaction.
Saved searches and note bodies stay as written. The old id is kept in `chat_revisions` (below), so a store-answered
read by it (`storedChatId`, `chatIdIn`, and so `messages list <old id> --offline`) finds the chat when no row holds
that id; a chat stored under the old id again wins. A re-key of a chat stored only under the new id records the old id
by hand, once.
A person with an open stay in both chats keeps one (`member_stays` allows one open stay per member), and the
merged chat is left only when both were. Privacy settings take the stricter half: hidden from search if
either was, and `personal` when the halves' effective scopes differ. After the store commits, `stored`'s `rekeyed` hook moves the entry
in the running profile's recipient list (`RecipientList.rekey`); a list that is off stays off.

**A chat's history** is `chat_revisions`, one row per field that changed: `external_id`, `title`,
`membership_state`, `scope`, `searchable` and `parent_chat_id`, the old and new value as text, the time and the
source (store version 25). A trigger on `chats` writes it, so the row is in the changing statement's transaction, is
written only when the value differs (`IS NOT`), and covers every writer: an older build still pinned by a consumer
and SQL by hand included. The trigger takes the source and time from `chat_revision_source`, one row that
`revisedBy` (`src/store/sqlite/chats.ts`) sets inside the store's write and deletes before the commit: `chats`
(`saveChats`), `delta` (`applyDelta`), `left`, `rejoin`, `rekey`, `merge`, `send` (a send's stricter privacy) and
`details` (`saveChatMetadata`). NULL means a writer that did not say — an older build or SQL by hand, which is how
a lost privacy setting shows. A row is account-scoped through `account_id`. No foreign keys, as `attachment_texts`:
an older build purges chats without knowing the table, and `chat_revisions_ad` drops a purged chat's rows; a merge
moves the absorbed chat's rows to the kept one first. Old titles are private data under the chat's own rules:
nothing indexes the table for search, mentions, involvements or embeddings, and no warning, event or run record
carries its values; `renamedChatId` reads only the old-id rows, to find a chat. Creating a chat is not a change and
records nothing, and nothing from before version 25 was recorded. A heavy account (about 2,000 chats) writes some
10,000–20,000 rows a year, most of them the first `serve`'s re-keys and title changes: a few MB (about 130 bytes a
row with its indexes), so nothing prunes it. The table grows without bound only when a value flips on every sync (a
chat list and `saveChatMetadata` that disagree on a title, a chat that drops in and out of the list): each flip is two
rows a pass. Nothing skips them, as a skipped revert would leave the history wrong;
`SELECT chat_id, field, count(*) FROM chat_revisions GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 10` finds one. An older
build's merge does not know the table, so `chat_revisions_ad` drops the absorbed twin's rows; the kept chat's rows,
the re-key included, stay.

**The text of files** is `attachment_texts`, one row per attachment: what `attachments extract`
read from the file `messages download` saved (`attachments.local_path`, written by the download since this
version's package) — plain text, HTML, RTF, Word 97–2003 through `word-extractor`, a
PDF's text layer through `unpdf` (installed into the data folder on first use, see
[engines](#engines-installed-on-first-use): `src/readers/pdf/`, picked by `src/readers/registry.ts`),
Word through the built-in reader (`src/readers/docx/`), ODF/OOXML/EPUB through the built-in readers (`src/attachments/documents.ts`) — or what an agent wrote back after reading a scan
(`origin`: `extracted` or `agent`; an extraction never replaces an agent's text). Its words are in
`attachment_words`, contentless FTS5 with rowid = attachment pk, kept by triggers; a voice note's transcript
is its attachment's text with extractor `speech:<source>`. `content:` (file text) and `transcript:` compile to
exact conditions over it. A bare word (`Predicate.implicit`) also matches there and in file names: its leaf
ORs those sets in (`elsewhere`), the query is driven by the union of the sets and ranked by `message_words`
joined LEFT, with hits outside the message text tiered transcript → file name → file text (`lucene.ts`). No
foreign key, so the purges of older builds still work; triggers erase the text when its message is tombstoned
or deleted, or its attachment deleted (NEED-393 A, tested against 0.49.0). `store rebuild` rebuilds the index.
`attachments list is:needs_text` and `attachments update` (MCP `attachments_list`, `attachments_text_set`) are
how an agent finds a scan, reads it itself and writes the text back, all through `services.attachments`.

Remote agents receive retained bytes through bounded `attachments show` / `attachments_show`,
with whole-file SHA256 and account/message binding. See [attachment transfer](../attachments.md).

Agents perform self-OCR by default. Explicit `attachments extract --ocr` selects the
`models.ocr` gateway for bulk extraction; without it no model is called. Its typed
image parts are local validated base64, never a URL to fetch. Scanned PDFs use the
optional `unpdf`/`@napi-rs/canvas` renderer, at most20pages and bounded image bytes/
pixels; mixed PDFs keep text-layer pages local. The worker caps concurrency1–8,
keeps page order, and writes complete text atomically to the same table/index.
Extractor identity records OCR version/provider/model/endpoint hash; cache reuse
requires that identity plus the file hash. Failed or cancelled OCR never overwrites
good text. A provider rate limit stops later requests in the run, without retries.
Needs-agent items include localPath; it is a filesystem reference, not remote
artifact transport. OCR contract.

**Searches** are one table, `searches`: every successful `search messages` and `stats messages show`
run records its parameters as canonical JSON (`searchRecordOf`, `src/services/search-record.ts`) — never a
message or a result — from `MessagesService`, so the command and the MCP tool both record. An identical
unnamed run counts on its row (a unique index over command and parameters where the name is null); unnamed
rows past the newest 1,000 are dropped. A named row is a saved search, which `--saved` re-parses on every
run. `--no-record` (`ServiceDeps.history: false`) records nothing; a bot's search calls `searchStore` and is
not recorded.

**Where the queries live.** `src/store/store.ts` holds the `MessageStore` interface and `storeOver`. The
store is a set of areas, each a getter built on first use by its own file under `src/store/` —
`accounts`, `chats`, `sync`, `messages`, `attachments`, `roster`, `people`, `conversations`, `vectors`,
`counters`, `tags`, `mentions`, `searches`, `queries`, `searchIndex`, beside `mail`, `notes`, `files` (where each document is kept), `tasks`,
`meetings` and the rest: `store.chats.saveChats(key, …)`, `store.messages.find(…)`. An area that takes the
account first keeps that part apart where it also has store-wide methods (`AccountMessages`, `AccountPeople` …), and `forAccount` binds it whole, so
the bound store has the same areas without the account argument. The row-id helpers they share are
`src/store/keys.ts`, the shared types `src/store/types.ts`. An area opens the transaction and delegates. The SQL is in `src/store/sqlite/`, one module per kind
of record — `accounts`, `identities`, `chats`, `messages` (writes), `reads`, `search`, `ranges`,
`sync` (state and fetch leases), `transcripts`, `conversations`, `tags`, `searches` — as plain functions taking a `StoreContext`: the
connection as the `CacheDatabase` seam and as Drizzle (`orm`), and the clock. Queries are Drizzle's
builder, called synchronously (`.get()`, `.all()`, `.run()`); FTS `MATCH`, `json_extract` and the
`coalesce(excluded.…)` upserts stay `sql` fragments. A write goes through `write` and a multi-query read
through `read` (`src/store/sqlite/transaction.ts`), never Drizzle's `transaction` or a hand-written `BEGIN`:
the outermost `write` recomputes what the triggers queued (stems, mentions, involvements) before it commits,
and the nesting depth is kept per connection. A statement that runs for every saved message is `.prepare()`d once per store
(`identities.ts`, `messages.ts`): built per call, Drizzle cost about a quarter of the load rate
([results](../../bench/search/results.md#the-real-store-after-the-message-writes-moved-to-drizzle)).
`src/store/search-plan.test.ts` fails if search starts reading the text index once per message.
It also fails if the owner block of a meaning search stops finding the owner's chunks through the sender index. The
store runs no `ANALYZE`, so an empty test store plans as a big one does; the test checks that this still holds.
`WIRECAT_SQL_SLOW_MS=<ms>` prints each statement slower than that to stderr, with its time, rows and shape (values
replaced by `?`). `WIRECAT_LOCK_SLOW_MS=<ms>` prints each write that held the write lock, or waited for it, that long: its parts (body,
drain, check, commit), how long it waited for the lock, the gap since this connection's last commit, the rows it
drained and its caller; a write that gave up waiting prints `lock wait … failed`. SQLite runs its automatic WAL
checkpoint after it has released the lock, so a timed write runs it itself right after the commit and prints it apart,
`checkpoint after the lock`; other processes can write meanwhile. On SQLite before 3.51.0 (no `wal_checkpoint(NOOP)`)
the commit part still counts it. Another process waits 5 s for the lock (`busy_timeout`), so a hold near that fails it.
[`bench/store-lock-hold`](../../bench/store-lock-hold/run.ts) uses it to measure a large tracker sync against a second
process ([cli-testing](https://github.com/WireCatLabs/cli-testing/tree/main/performance/store/lock-hold)).

**A write's work never grows with the store.** A write that reads or changes every row of an account held the lock 13 s
on a 5.5 GB store (`dropGoneMessages`, cli-core 3.16.1). A sweep reads what it will change without the lock, in pages,
then writes a bounded batch per transaction with the condition checked again under the lock, and calls `letWaitersIn()`
between batches: `dropGoneChunks` (`src/store/sqlite/gone-chunks.ts`) does it for the chunks of gone owners,
`backfillByBytes` for text cut into chunks, and the removals of the tracker, CRM, mail and calendar syncs for rows the
service no longer lists. Such a loop starts with `assertOutsideWrite()`: inside another write its batches would become
savepoints under one lock. `watchWrites` (`transaction.ts`) reports the rows each committed outermost write changed,
triggers' rows included, how long it held the lock, and its caller; it sees only writes made through `write()` and
`writeBatch()`, not a raw `BEGIN`. `src/store/write-budget.test.ts` fails when a message sync, an embed or its sweep
writes more than 5,000 rows at once, when one write of the sweep of 500 gone messages among 100,000 chunks holds the
lock for more than half of the sweep (only with `WRITE_BUDGET_TIME=1`: on CI runners single writes took a third to
half of it), or when a tracker or CRM sync
that finds every row gone marks them in one write. The table of every write
site and whether its work is bounded is in [`STORE-WRITES.md`](STORE-WRITES.md).

**Commits do not sync the WAL under the lock.** With `synchronous = FULL`, a `COMMIT` syncs the WAL to disk
before it releases the write lock; on a nearly full disk one commit of a page of vectors took 7.8 s and other
processes gave up waiting ([cli-testing](https://github.com/WireCatLabs/cli-testing/tree/main/performance/store/lock-hold/commit-under-lock)).
`PRAGMAS` sets `synchronous = NORMAL` on every connection `openCache` opens, so SQLite syncs the WAL at the next checkpoint, outside the
lock. In WAL mode that keeps the file consistent; an application crash loses nothing, and a power loss may roll back
the last unsynced commits ([pragma synchronous](https://www.sqlite.org/pragma.html#pragma_synchronous)).

Opening a store also fills `messages.normalized_text` where it is missing, when at most
5,000 of them wait (`BACKFILL_ON_OPEN`, about 40 ms); a larger file keeps working and waits for the
maintenance command that fills it in batches.

**Two text indexes.** `messages_fts` (trigram over `text`) answers substring search. `message_words`
holds the words of `normalized_text` for ranked search — contentless with delete support,
kept by triggers that fire only when the normalized text, the sender or the chat really changed, with
a `scope` column of `c<chat_pk>` and `s<sender_identity_pk>` tokens. Ask its vocabulary through
`message_words_vocab` with `col = 'normalized_text'`, and restrict a word query to that column, or the
scope tokens come back as words. A file of at most `BACKFILL_ON_OPEN` messages is indexed by the
migration; a larger one records in `search_index_state` the highest `pk` the batches must reach.
`fillSearchIndex` (`src/store/sqlite/search-index.ts`) gets it there in batches of 5,000 — the
normalized text first, then the words, then the typo vocabulary (`search_terms`,
`search_term_trigrams`), then the words of messages stored since — from `store migrate`,
`store rebuild`, and up to 200 ms before each
`search messages`. When everything is built it returns without taking the write lock. `search messages`
ranks by it. `src/store/sqlite/words.ts` keeps `knownTerms` and `termCandidates`, which `--discover`
uses for typo correction; `src/store/search-plan.test.ts` fails if a search reads an index once per message.

**Stems.** `message_stems` holds the Snowball stems of `messages.text` — stemmed before
folding, by `createStemmer` (`src/search/stem.ts`) — in the same shape as `message_words`: contentless
with delete, the same tokenizer, the same `scope` tokens. A `text` term or phrase matches the word index
OR the stems (`src/store/sqlite/lucene.ts`), so no exact hit is lost to a different fold; `exact:` reads
the words only. A stemmed query is driven by a materialized set of the messages its indexes name, read by
key, and ranked by a materialized stems bm25 joined LEFT, exact forms first — joining the stems as the
ranked table would drop exact-only hits, and joining it row by row was 80× slower (`bench/stemming`).
While the stems are building, or chosen by a newer tool, search and stats run a stemmed query on the word index alone and say so in `query.stemming` (`applied: false`); only stems waiting for the owner's `store rebuild` refuse with `index.not-ready` (`searchStemming`, `src/services/messages-search.ts`). `serve` fills building stems a slice at a time (`stemFills`). A default the store saved carries `origin: "default"` and the defaults' version, so a newer default replaces it and an older build leaves it. SQL cannot stem, so the triggers only queue the message in `message_stems_pending`, and JS
writes the stems (`src/store/sqlite/stems.ts`): every store write empties up to 500 queued messages
before its `COMMIT`, and `fillStems` stems the messages up to the watermark and then the queue — on
open for a small file, in `store migrate`, `store rebuild`, and inside the same 200 ms before a search.
The `analyzer` column of the row records the Snowball version and stemmer choices that built it; the
first fill claims an unbuilt row. The choices are store-wide (`store_settings`, written by
`config set search_stemmers.cyrillic|latin`), since every profile, tg and MAX share one index. Ready
means filled to the watermark, an empty queue, and the analyzer this binary would build — an older
binary runs the triggers and never drains, so a flag alone would lie. Stems built by other choices are
written by nobody and rebuilt only by `store migrate` or `store rebuild`, never by a search, so two
tools with different settings or Snowball versions cannot rebuild each other's index in turn; a row a
newer Snowball built is refused with "upgrade this tool". The first claim and every rebuild also save the
choices, so a tool with another default sees a setting and refuses as "unknown" instead of rebuilding.
`latin` may name several stemmers: each Latin stemmer gives a stem sequence, and the distinct ones are
stored apart by `STEM_SEPARATOR` so a phrase never spans two; a query is the OR of its phrases.

**Notes and links (plan).** `MessageStore.notes`
(`src/store/sqlite/notes.ts`) holds the owner's records, which belong to no account: `note_folders` (an
id; the path is each computer's config), `notes` (from a file or written here) with `note_revisions`,
`entities`, and `links` — every connection, both ends a typed reference (`src/domain/references.ts`). A
link whose written target names no one yet keeps `target_folded`; creating, renaming or aliasing a person
resolves it in the same write (`resolvePersonLinks`, called from `identities.ts`, `private-people.ts`,
`person-links.ts`). `KnowledgeStore` and `contacts notes` read and write these tables. Builds before 25
may still write the old ones, so `openStore` copies what is missing on every open
(`src/store/sqlite/notes-copy.ts`, behind `notesToCopy`).

**Notes' search indexes.** The same words and stems as messages — `note_words`,
`note_stems`, same tokenizer and the store's stemmer choices — and their rows in `chunks`, whose hashes find their
vectors in `chunk_vectors` beside the conversations'. Triggers on `notes` only queue the note in
`note_index_pending`; `drainNoteIndex` (`src/store/sqlite/note-index.ts`) writes words, stems and chunks
in JS before every notes search, `chunksToEmbed` and `nearest`, and in `store migrate` and `store rebuild`.
Notes are few, so a change of stemmer choices queues them all again at the next drain instead of waiting
for a reindex. `searchNotes` (`src/store/sqlite/note-search.ts`) compiles the same parsed query as
messages over the fields a note has (`text`, `exact`, `body`, `tag`, `date`, `in`) and refuses the rest;
`searchNotesQuery` (`src/services/notes-search.ts`) is the service a `search notes` command calls.
`note_trigrams` and `document_trigrams` (store version 40) hold the same normalized title and text as the words,
under the trigram tokenizer, written and dropped by the same drain. `holdingText` (`src/store/sqlite/note-index.ts`)
turns a list filter — `notes` with a search, knowledge annotations, contacts `--notes` — into a match on them, so
any part of a word is found in any letter case, `ё` as `е`. A query of fewer than three characters is refused,
since the trigram index answers it with nothing. Version 40 records in `search_index_state` (`note_trigrams`,
`document_trigrams`) the highest id stored before it; `fillTrigrams` writes those rows' trigrams in batches at the
end of every `drainNoteIndex` until `filled_through` reaches it. A row not yet filled, or still in its queue, is
matched by `instr(lower(...))`, as before version 40.

**One `search` group (plan, STANDARD.md "Search hierarchy").**
`src/cli/messenger/search-command.ts` mounts `search all|messages|mail|notes|conversations` (and
`topics` where the messenger has forum topics); `bot search messages` sits under `bot`. Each leaf calls
the service the old command called, and the MCP tools are the leaves themselves. `searchAll` (`src/services/search-all.ts`) runs messages (every
messenger account, never mail), mail, notes, events, CRM records and meetings in turn and merges their lists by rank,
so no resource's own scores are compared with another's. A resource that cannot answer the query — a
field it lacks, or nothing stored — is listed in `skipped` with the reason instead of failing the search.
Its messages take the same server step as `search messages` (`--backend`, default `both`, through
`messages.searchAll`); mail and notes are always the local store's. The `crm` and `business` lanes fold short
titles in memory per query, with no index. `deals.find` reads deal and lead titles, their company's name and their
contacts' names, e-mails and phones (not the owner's; for a CRM copy, only that CRM's contact record), and the person
and company a CRM keeps on the item itself (`CrmItem.contactName`, `companyName`: a lead with nobody linked), the
words of its activities (left out with `activities: false`, for a profile that may not read them), and the values of
its CRM fields (`CrmValue.value`, never the label) with the reason it was closed or lost, and matches
whole words: a query word matches a stored word it begins (four letters or more) or one of the same stem; a phrase's
words must follow each other; when nothing matches, `correctWords` corrects a misspelt word against those same words
once, and the hits say `match: corrected`. The `crm` lane also reads the text of downloaded CRM files
(`store.crmFiles.find` over `crm_file_words`, hits `crm_file` with ref `crmfile:<file id>`) under the same viewers as the
deals, so a limited profile finds only its own records' files; a caller that passes no viewers, as memo and tg do,
gets each copy's own rule for deals, leads and files ([CRM.md § Client files](CRM.md#client-files)).
The `tracker` lane reads every tracker account's issues, projects and comments through `store.tracker.find` over
`tracker_item_words` ([TRACKER.md](TRACKER.md#search-all)), hits `issue`, `project` and `issue_comment` with ref
`tracker:<provider>/<account>/<kind>/<id>`.
`store.business.find` (`src/store/sqlite/business-search.ts`) reads the numbers, names and line descriptions of
invoices, payments, orders, contracts, subscriptions, products, wallets and wallet transactions
([KNOWLEDGE.md § Money](KNOWLEDGE.md#money)), each word at a
word start. A business hit's
account is one record's: the oldest live one of `records.entity_type`/`entity_id`, else the oldest deleted one, and
only for a row whose `source` is `import:<provider>`; under `--source` the lane reads the import accounts the list names,
whatever their provider (`fitting`'s `alsoFits`). The `search all` of tg, max and a calendar CLI (`SOURCE_SEARCHED`)
reads neither lane; a CRM CLI's reads `crm`.

Meetings are one resource of `searchAll`. `meetingLane` (`src/services/search-all-meetings.ts`) parses the query once
with the meeting query language, so a field meetings lack skips the whole resource, then pages
`store.meetings.searchHits` for each meeting account in scope and keeps at most three hits of a meeting. Titles match
through `title_folded` with a `meetings list` query (`store.meetings.meetings`, newest first through
`meetings_by_time`), so they need no index, and rank with the passages by tier and start. A failure
of one account is that account's skip. The lane never refreshes the index, since search all only reads; each account
reports `indexing` and `hasMore`. `oneList` keeps one hit per passage (`hitKey`: meeting, scope, row), since every
passage of a meeting shares its `ref`. `--source` is resolved inside `searchAll` (`sourceScope`) into the accounts
each kind reads.

**Server search beside the archive.** `messages.search` with `backend: both|server` first runs
`searchServer` (`src/services/server-search.ts`): it turns the resolved query into at most three
server queries (required words, one chat, one sender, dates), calls the optional `MessageSearch`
capability under a time bound, looks up which hits the store already held, and saves the rest with
`via: "search"` — never `markRange`, so ranges and coverage stay what `messages sync` proved. The strict
local query then runs once over everything; `server` restricts it to the returned messages
(`QueryExecution.only`). A page that arrives after the bound is dropped unsaved. The step is not wrapped
by `stored`, because it must look before it saves.

**Drizzle is bundled, not installed.** `drizzle-orm` is a development dependency. `pnpm build` runs
`scripts/bundle-drizzle.ts`, which writes the Drizzle modules the store uses into
`dist/store/sqlite/drizzle/`: loaded from `node_modules`, Drizzle costs Node about 200 ms per
process, bundled about 6 ms. So:

- Import Drizzle only through `src/store/sqlite/drizzle/` — `core.ts` for the query builder and
  schema functions (add a name there when you need one), `node.ts` and `bun.ts` for the drivers.
  Anywhere else, `biome.json` refuses `drizzle-orm` (`noRestrictedImports`, `biome.json:40`); the
  folder itself and tests are exempt (`:84`). A direct import passes the tests and crashes tg and max
  at runtime, where `drizzle-orm` is not installed.
- The Node and Bun drivers are separate bundle entries and are loaded by dynamic `import()`: each
  imports its own runtime's SQLite at the top of its file, so loading one under the other runtime
  fails.
- `scripts/check-dist.ts` refuses a `dist` that still imports `drizzle-orm` and reads a row through
  the bundle. Full validation runs it under Node (`pnpm check:dist`) and under Bun (`bun scripts/check-dist.ts`).

**ECharts is bundled, not installed.** `echarts` is a development dependency. `pnpm build` runs
`scripts/bundle-echarts.ts`, which writes `src/charts/echarts.ts` with the parts of ECharts, ZRender and tslib it
uses into `dist/charts/echarts.js` (about 570 KB; installed, the packages take 67 MB). Import `echarts` at run time
only in `src/charts/echarts.ts`, and its types only where no published declaration names them: an import elsewhere
passes the tests and crashes tg and max. `scripts/check-dist.ts` refuses a `dist` that imports `echarts`, `zrender`
or `tslib`, and renders a bar and a line chart through the bundle. A new ECharts version also updates its notices in
`THIRD_PARTY_NOTICES`.

**The MCP SDK, zod, LiquidJS, tldts and psl are bundled, not installed.** They are development dependencies.
`pnpm build` runs `scripts/bundle-libraries.ts`, which bundles each file in `src/bundled/` into `dist/bundled/`
(under 1 MB together; installed, they take about 25 MB). Run-time code imports them only from `src/bundled/`.
`@modelcontextprotocol/server` and `liquidjs` are also optional peer dependencies, because published declarations name
their types (`McpServer`, `CallToolResult`, `Liquid`): an app that has the package gets those types, and one without
it gets `any` there under `skipLibCheck`, which every WireCat CLI sets. An app's own copy of the SDK still works with
the bundled one: `serveOverHttp` hands an `McpServer` it did not build to the handler as its inner `Server`, because
the handler tells an `McpServer` by `instanceof`. The tldts and psl files spell out their signatures, so no declaration
names those packages. `scripts/check-dist.ts` refuses a `dist` whose code imports any of them, or whose declarations
import one that is not a peer, and calls a tool, renders a template and reads both suffix lists through the bundles.
A new version of one also updates its notices in `THIRD_PARTY_NOTICES`.

**The Russian dictionary ships gzipped.** `src/search/dictionaries/russian/` holds `dictionary-ru`'s `index.dic` and
`index.aff`, gzip-compressed (3.5 MB → 0.6 MB), and its licence; `dictionaryFile` gunzips them on load. A test checks
they match the `dictionary-ru` development dependency: after bumping it, run
`gzip -9nc node_modules/dictionary-ru/index.dic > src/search/dictionaries/russian/index.dic.gz` (and `index.aff`).

**Snowball is vendored, not installed.** `src/search/snowball/` holds the official Snowball 3.1.1
JavaScript for Russian, Spanish and English, generated by `bin/snowball-update` (BSD-3-Clause, also in
`THIRD_PARTY_NOTICES`). Never edit it by hand; `bin/snowball-update --check` proves it matches the
source. `tsc` does not emit JavaScript it did not compile, so `pnpm build` copies it with
`scripts/copy-snowball.ts`, and `scripts/check-dist.ts` stems a word from `dist`. Use it only through
`createStemmer` (`src/search/stem.ts`): it picks the stemmer by the script of a word, stems, then folds
with `normalize()`, and its `identity` names what built an index.

### Health and recovery

`storeHealth` (`src/store/health.ts`) checks the file without changing it: quick (header, size against page count,
the schema's pages; milliseconds) for `doctor`, deep (`PRAGMA quick_check` and each fts5 index's `integrity-check`
under a rolled-back transaction; about 30 s for 6 GB) for `store recover` and a CLI's own `doctor --deep` (memo's). `storeDamageReport`
(`src/store/damage.ts`) turns what was found (the check, the marks, the processes and timers that hold the store) into
the one report every surface shows: what happened, the likely causes each with the command that tells more, the
impact, that the services keep the originals, the last known good and what may be lost, and the steps
(`{command, why, destructive}`, the first stopping the writers, the last the deep check). `store recover` prints it
and answers it as `report` under `--json`; `doctor` carries it as `store.damage`. `recoverStore`
(`src/store/recover.ts`) copies the readable rows with the `sqlite3` program's `.recover` (node:sqlite has no recovery
API; free pages are skipped so deleted rows stay deleted), puts back the rows `.recover` found on pages no table
claims into the one table whose columns their values fit (`placeLostRows`), migrates, drops and refills every fts5 and vec0 index
through the normal fill code (`FILLERS` names the recipe of each index outside the corpora), rebuilds mentions and
involvements, checks the result deeply, and swaps it in only if no process holds the store and the file did not
change meanwhile. A new search index needs a line in `FILLERS` unless it belongs to a corpus. Its loss report is a
lower bound, never "nothing lost": before the copy, `indexedButGone` compares each plain index of the damaged file
with its table, and the entries the table no longer holds are rows a stale page cut off (`goneAtLeast`, `seenIn`).
Rows lost from a table and its indexes alike leave no trace, so the report names the last known good instead.

Two marks sit beside the store, never in it, since the store may be what cannot be read (`src/store/marks.ts`). The
damage mark `<store>.damaged.json` (`at`, `command`, `cli_version`, `run_id`, SQLite's message, the file's inode) is
left by the run recorder when a command fails with SQLITE_CORRUPT or SQLITE_NOTADB, and by a CLI that reports such a
failure itself through `markStoreDamaged`; the first sighting is kept. While it names the file in place, every
writable `openStoreContext` refuses with `store.damaged`, so timers fail fast instead of writing into a damaged file;
reads still open. A deep check that passes, a recovery, or a file replaced at that path (restore, reset: another
inode) lifts it. The health mark `<store>.health.json` (`checked_at`, `ok`, `problems`, `schema`, `cli`, `cli_version`,
`last_ok_at`) is written by every deep check (`doctor --deep`, `store recover`, the check after `store recover run`);
`last_ok_at` is the last known good that `store recover` reports. The journal mark `<store>.journal.json` (`at`,
`command`, `seen`) records that the store's `-wal` file went away or was swapped while a run held the store open, or
that a `-shm` stood without it at a writable open (`src/store/journal.ts`): another program deleted or replaced the
journal. A connection would go on writing into the unlinked file while the next process starts a fresh one, so the
outermost commit stats `-wal` and refuses (`store.journal-replaced`) once its inode changed. The report names the mark
as the first likely cause; a deep check that passes removes it.

After the copy, `store recover run` forgets what the store says was fetched from a day before `last_ok_at` on
(`forgetCoverageSince`, `src/store/refill.ts`; everything when no deep check ever passed), so the next ordinary sync
or serve fetches it again instead of jumping over a hole: each chat's `sync_ranges` end at its last message sent
before then (by message id, or by send time for a messenger that keys by time, which shows as keys of 10^12 and up),
its `fetched:` mark goes and its `history_start:` mark too when no stretch reaching it is left; each mail folder's
`mail_resume:` point keeps only the UIDs up to the last located email from before then (none when the folder has no
located email), and an mbox point written since is dropped. The answer says per account how many chats and folders
(`refetch`). WhatsApp history comes back only as the phone pushes it.

### Compaction

`compactStore` (`src/store/compact.ts`) gives free pages back and puts each table's pages together, which is what a
cold search pays for: on the owner's 10.9 GB store a compact by hand took a cold `search all` from 15–17 s to 6–7 s
([cli-testing, search-all-cold-reads](https://github.com/WireCatLabs/cli-testing/tree/main/performance/search/search-all-cold-reads)).
It refuses unless no other process has the file open (`storeHolders`, as `store recover`; `store.in-use`), nor this one
(its handles in `/proc/self/fd`, on Linux), and about the store's used size plus a margin is free beside it
(`store.low-disk`; what a stopped run left, `.compacting` and `.pre-compact`, counts as free and is deleted first, so
one copy is kept at a time). One connection then holds the write lock
(`BEGIN IMMEDIATE`, after a `TRUNCATE` checkpoint, so `-wal` is empty) while a second runs `VACUUM INTO
<store>.compacting`: a write from another process waits and fails with `store.busy`, so none lands in the old file
after the copy. The copy passes `quick_check` and is set to WAL. Still under the lock the holders are asked again (and
this process's handles counted again), then the old file gets a second name, `<store>.pre-compact` (a hard link; a
folder that cannot hold one gives `store.compact-failed`), the copy is renamed over the path in one step, and `-shm`
then `-wal` move to `<store>.pre-compact-shm`/`-wal`; the path never stands empty, where the next open
would create a new store, and a run stopped between any two steps leaves a store that opens. SQLite does not
checkpoint or delete the journal of a file that moved, so closing the lock connection leaves the new file's journal
alone. Once the new file opens the old one is deleted (`--keep-copy` keeps it); the mark `<store>.compact.json` (`at`,
`tool`, sizes, `pages_after`, `seconds`) is what `store info` shows as `compact`.

`store compact` runs it (`--dry-run`: free pages, the share of pages added since the last compact, the expected size,
the disk needed and free, whether serve would compact it and why, whether the store is in use). A serve of the CLI
compacts it itself (`src/cli/messenger/serve-compact.ts`), as the shared setting `store_compact` (`weekly`, the
default, or `off`; the owner's) allows: every ten minutes, between 2:00 and 5:00 local time, a week after the last
compact, when 20% of the pages are free or a quarter of them were added since the last compact (a store never compacted:
from 256 MB), the copy fits, no other process has the store open and the one-minute load is at most half the cores, it
ends its listening, closes its relay (a client then runs its command on its own, and gets `store.busy` while the lock
is held), waits for its reply and task rules, pauses its outdated check, compacts with its own connections closed and
listens again; the messenger's catch-up and serve's catch-up, made again and anchored where the compact began, bring
in what came meanwhile. A signal while it compacts ends serve after the compact instead of listening again; the
forced exit five seconds after a signal can still cut the run between two steps, which leaves a store that opens and
leftovers the next run deletes. A failed compact is not tried again for 20 hours. The page-order estimate is the share of pages added since the
last compact, because SQLite appends every new page at the end for whichever table writes; measuring page order with
`dbstat` would read every page of a table. A skip is logged once per reason (`compact_skipped`, its `detail`), a
compact as `compacted`, a failure as `compact_failed` with its reason. Two serves (another profile or CLI) hold the
store open each, so neither compacts while the other runs.

A `serve` checks every minute whether the store moved past what its build may write, or whether a newer version of
its own package is installed on disk, and then ends with `serve.outdated` (exit 3), so its unit, which restarts on
failure, starts the installed build (`src/cli/messenger/serve-outdated.ts`).

### Entities and source records

The rules are in the cli-base handbook, [Data model](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/data-model.md)
(WC-DATA) and [Architecture](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/architecture.md#wc-arch-21--a-cli-registers-its-provider-in-the-store-an-unknown-providers-rows-are-skipped-never-guessed)
(WC-ARCH-21). This part says how the store follows them. The approved design is cli-private
`plans/2026-10-24-open-cli-core-design.md` (Wave 3); what it adds is marked **not built yet**.

**Two kinds of table.** An *entity* is the thing the owner means: `persons`, `events`, `event_series`, `documents`.
A *source record* is one source's copy of it, keyed by `account_id` (or `provider`) and `external_id`: `identities`,
`meetings`, `emails`, `messages`. A source record points at its entity (`meetings.event_id`); one entity may gather
copies from several sources. `documents` still carries its source's columns (`account_id`, `external_id`, `url`,
`front_matter`…, `schema.ts:945`); they stay for compatibility once `files` exists.

**Core entities and a CLI's own tables.** A table more than one tool needs lives here, with its migration and its
store area. A CLI's own bookkeeping never enters `wirecat.db`. **Not built yet:** a helper that opens a CLI's own
SQLite file next to the shared store, with the CLI's own migrations (NEED-1737); it waits for the first CLI that
needs one.

**The provider registry.** cli-core no longer needs a release per provider. A CLI calls `registerProvider`
(`src/store/providers.ts`, exported from `./store`) on every run; it writes `{ name, kind, kinds?, imported?, aliases, command, opens }` into
`store_settings` under the key `providers` (`src/store/sqlite/providers.ts`). Every store handle loads the stored
entries when it opens (`src/store/sqlite/open-store.ts:78`) on top of the built-ins (`PROVIDERS`,
`src/domain/providers.ts:17`), so `kindOf` and `providerNamed` keep their signatures. `kinds` lists every kind a provider's accounts
hold, `kind` first (the seeded `phone` holds messages and events), and search lanes pick accounts by `holdsKind`.
An import-only provider holds documents as well (`kindsIn`), so notes search reads an import's documents under the
account's own key; `notesScopeOf` turns that key into the store id the notes query takes.
Entries of one name join their kinds; two that start with different kinds fail with both names. `imported`
marks a provider no sync writes (the seeded `phone`, `linkedin` for LinkedIn's full snapshot with no live engine, and `import` for any other
source): only there may a records
import write SMS, calls and documents. A built-in's flag is
fixed; another provider takes it from the first entry of its name only, and a later entry can neither strip nor add it. Searches skip the accounts of a provider nobody registered and list them under `skipped`
(`UNKNOWN_PROVIDER`, `src/search/account-list.ts:258`). `opens` names the read command, after `<command> <profile>`,
that opens each kind of reference (`{ document: "documents show" }`); the tg, max and wa seeds open chats, messages
and contacts. `openOf` builds a ref's open command from it, so a new CLI's refs open in memo with no change here.

**Source records and the type registry.** `records` holds what a source sent through the records envelope, by
`(account_id, type, external_id)`, and points at the entity made from it (`entity_type`/`entity_id`). One registry,
`RECORD_TYPES` (`src/domain/record-types.ts`), gives each envelope type its table, review rule, update rule, typed
`fields` schema and roles; the JSON Schema file, the refs, `ENTITY_TABLES` and the owner's review read it. The store
side has one projector per type (`src/store/sqlite/record-projectors.ts`: money types in `record-projectors-money.ts`,
direct ones in `record-projectors-direct.ts`), and person, organization and project are matched or made from their
identifiers (`record-matching.ts`). `record-writes.ts` takes one record into its entity as the registry's `update`
says; `record-run.ts` writes a stream per chunk, checks duplicates in `TEMP` tables and pages the receipt's lists from
them at the end, holding one chunk at a time; a dry run is one rolled-back transaction (`rehearse`,
`src/store/sqlite/transaction.ts`) that refuses every other statement on the handle meanwhile. The contract is
[`docs/storage/records-envelope.md`](../storage/records-envelope.md). Invoices, payments, orders and the
version 57 tables carry no `account_id` (deals and leads do, for CRM sync): such an entity's account is its records',
which the `business` search lane reads for scope and provenance.

**Ref summaries.** `store.refs.summaries(refs)` (`src/store/sqlite/ref-summaries.ts`) names a page of refs in one
statement per kind present: a `VALUES` list of the wanted refs joined to the kind's table. It never throws: a bad ref
is `unknown`, one the store lacks `unavailable`. Titles never hold a message body; `{ excerpt: true }` adds at most 280
characters of it. Evidence sources (`evidence-sources.ts`) read through it. `refLabel` and `openOf`
(`src/domain/ref-summaries.ts`) are the one label and the one open command every caller prints. `writesWithOf` answers which
CLI and profile change a CRM copy on its server, from the provider entry's `command` and the store's own record of
profiles (`storedProfilesFor`); like `openOf`, it never picks a profile.

**Documents and files — not built yet.** A new `files` table holds one row per item in one place: a local file, a
Drive file or folder, later a Notion page. A folder is a `files` row; children point at it with `parent_id`, and
`path` / `path_folded` find a subtree by prefix (NEED-1739). A file joins a document by `account_id` + `external_id`,
then by `content_hash` when exactly one live document matches; more than one goes to the review list. Folder
accounts become `local` or `obsidian` (NEED-1738).

**Drive documents live in a `google-drive` account**, one per Google account (`external_id` = the principal), since
store version 31 moved them there from the stand-in notes folder named `google-drive:<principal>`. The account's
`settings` keep `format` and `movedFrom` (the folder's id, external id and name). The notes code reads and writes
such an account as it does a folder, but `notes.folders()` leaves it out: `notes.documentsAccount(key)` and
`documentsAccounts()` find it, and `documentIngestion({ provider })` writes into it. Every provider whose registry
entry has kind `documents` and is not `imported` gets such accounts the same way (`documentAccountProviders`,
`src/domain/providers.ts`); `google-drive` is in the seed. Search lists such an account as `notes:<id>`. Annotation transfers name it `google-drive:<principal>` on both sides of version 31.

**Calendar entries on the events hub — not built yet.** `calendars` and `calendar_entries` are a calendar's source
records; `events` (`schema.ts:1087`) and `event_series` stay the entities that `meetings` already points at. An
entry matches by its provider id, then by series slot, then by `ical_uid` across calendars, then by Zoom's join key
with an overlapping time. Attendees are `calendar_entry_participants`; changed fields go to
`calendar_entry_revisions`; a past occurrence deleted at the provider keeps its event with `source_deleted_at`. Calendar words (`event_type`,
`own_response`, a participant's `response`, `access_role`) are stored in one neutral spelling, RFC 5545 where it has
one (`EntryEventType`, `ParticipantResponse`, `CalendarAccessRole` in `src/meetings/event-store.ts`); each adapter
translates its provider's words.

**Contacts.** A contact is an `identities` row (`schema.ts:134`): one person as one source knows them, linked to a
`persons` row through `identity_links`, every move logged in `identity_link_events` (`schema.ts:152-191`). Contacts
with one exact address join one person (`joinByAddress`), unless the owner separated those people
(`person-separation.ts`): an owner's move out of a person keeps the whole people apart from then on. A role address
(`info@`, `hello@`, `isRoleAddress` in `domain/addresses.ts`) joins no one, even when only two people have it; the scan
proposes them instead. A no-reply address (`isNoReplyAddress`) is no one's: it neither joins nor proposes.

- **A merge never deletes the person it empties.** A move is a merge by what it did (`mergeSql` in
  `merged-persons.ts`): it emptied its person, where an unlink leaves the rest behind. A person with no identity and
  a merge out of it is merged away: `taskPeople` (memo's `people list` and `search people`) skips it and counts its
  tasks for the person it is now, the person of its latest merge. `personByUid` (with `mergedInto`),
  `personSeenInAccounts` and name resolution follow that merge. Rows naming the old uid are never rewritten; the
  readers that filter by a person take `idsOf`, the person with everyone merged into them: memories, facts, notes,
  relationships, the task board's `assignee:` and `preparation`; `syncReported` withdraws a source's rows on the old
  uid once it reports them on the current one. A person added by name has no move, so it stays
  listed. Only an account purge deletes persons; it keeps one any row points at, with the identities that moved out
  of it, so it stays merged away.
- **`merges`, `undoMerge` and `split`** (`person-merges.ts`, on `PeopleStore`) read and write the same log.
  `merges(uid)` groups the identities now on the person by the merge that brought each there, as
  `merge:<to>-<from>`; an undo that brought one back restores the merge it had. `undoMerge` and `split` are the
  owner's moves (`undo-merge`, `split`), so the separation guard keeps the people apart afterwards. `undoMerge` leaves
  identities the owner split or unlinked off since, and refuses with `identity.stale` when one was merged on.
- **What only the owner decides waits as an `identity_link` proposal** (`identity-proposals.ts`, kind in
  `identity-links.ts`): a `proposed_actions` row with the two people, each one's identities when proposed (`sides`),
  the signal (`agent`, `phone`, `email`, `guest-email`, `name`, `account`), whether the address is a shared mailbox
  (`shared` and its address `mailbox`, `null` on older proposals) and whether it joins the people or moves one
  identity. It is
  owner-only (`isOwnerOnlyKind`) and a dedicated review, at most one open per pair; a pair the owner separated is never
  proposed or joined again. A pair the owner rejected is never joined, and is proposed again only on new evidence: a
  signal and pair of identities (`evidenceKeyOf`, in either order) that none of its rejected proposals had. A confirm is the owner's link (method `proposal`), refused with
  `identity.stale` once `sides` no longer hold. On a shared-mailbox proposal the owner has a third answer,
  `decideLink` with `company` (NEED-2528): the address goes to an organization (`organization_identities`, method
  `proposal`), the one named, else the one `organizationOfAddress` finds or makes as a mail finding does, and the
  proposal is rejected, so its evidence keeps the pair from being proposed again on that address. With `all` it closes every open proposal on the same `mailbox` in that one decision, and the decided one's result lists them as `closed`. `linkProposals` with
  `order: "score"` lists the highest score first and proposals with none last. An agent's mention confirm and meeting association go through
  `linkOrPropose`, which links only for the owner; the mention waits as `proposed`.
  `linkPeople` (tg/max `contacts link`, a calendar's `people link`) takes who runs it from `actorOf`: an agent's link
  becomes a proposal with its `--reason`; only the owner links an identity to `me` or unlinks one.
- **Proposals follow the people** (`identity-link-rows.ts`, which `person-links.ts` may import without a cycle).
  `mergePerson` keeps the owner's person whichever side it is on and calls `settleLinks`: a proposal whose two people
  are one now, or a second for the same pair, is deleted, and a live one takes its current people and sides. A purge
  deletes every proposal naming an identity it erased (`forgetErasedLinks`), since the payload names a phone or an
  address. No proposal is keyed by `target_type`: `referencesTo` would then count it as a reference and keep the
  identity from being purged.
- **One matcher** (`person-matcher.ts`) is the records import's person lookup, unchanged; the phone readings are in
  `domain/phones.ts`: `e164Of` for what a source typed, `storedPhone(raw, provider)` for a stored column (a number
  with `+` or `00` however it is spaced; bare digits only from telegram, max or whatsapp; a national number names no
  country and matches nothing in the import's lookup). `scanMatches` (`person-match-scan.ts`) reads the holders of each
  phone and address (a CRM's or a card's number without `+` read in the store's `phone_countries`, and the numbers in
  an identity's metadata `phones` too, NEED-2600) and
  one `linkIndex` of the proposals outside any transaction, then writes each group in its own short `write`; its
  cursor (`store_settings` `people.scan`: the newest identity, move, revision, guest row and update time, and `RULES`) limits a
  later pass to what changed; a cursor of other rules makes the next pass full once. The owner's pending rulings are one predicate each: `phonePairJoins` (NEED-2445; NEED-2600: also a mobile number
  one holder is keyed by, `phone:<number>`, as a phone line keeps a call's other side),
  `addressGroupJoins` (NEED-2446), and the rejection check in `join` (NEED-2444), which proposes a
  rejected pair on evidence new to the owner. A number each source holds once, such as a CRM contact's, a WhatsApp
  account's and a call's, is one person's however many people they still are, so they join as a pair would
  (`oneHolderPerSource`, BUG-774; `linkEvidence` does not call it shared either); a proposal still open for a pair
  never stops a join, which settles it (BUG-775). `RULES` 7 makes the next pass full once. SEC-177: a pair with the owner's person on either side is never joined
  or proposed by a rule, at import (`joinByAddress`) or in the scan (`touchesOwner`, skipped as `identity.owner`); only
  an account under another name is proposed (signal `account`, `linkOwnIdentities`); a bot's number or address and a
  company's phone line (held by an organization, or by two people of one source list such as two CRM contacts) join and
  propose no one (`sharedLine`); a CRM never names the owner (`nameUnnamed`). A shared mailbox, a role address such as
  `info@` or a company's address by the same `sharedLine` test, never joins either, but proposes each pair (NEED-2526,
  `proposeShared`) with `shared` (`role` or `line`) in the payload and a `score` from what else the two share
  (`sharedMailboxCase`): 0.1 alone, plus 0.4 for one name (`variantKey`), plus 0.3 for a phone or another address only
  they hold, or 0.2 for a chat or a company's domain within one source. Every other rule's proposal is scored on the same scale (NEED-2529, `PROPOSAL_SCORE` beside `SHARED_SCORE`): 0.7 for a phone two people alone have that does not join (a CRM's or a card's), for one name with a phone or an address only they hold, and for a rejected pair met on new evidence; 0.5 for one name with a chat or a company domain in one source and for a meeting guest's typed address; 0.4 for each pair on a phone or personal address 3–6 people share. One first and last name joins people, in one source or across sources (`sameNameMerge`, the owner's ruling of 2026-12-03: a false merge costs less than a missed one). It is keyed by `fullFormKey`, which reads a short form of one full name as that name and gives no key to a short form of two (`Саша`, `Женя`); it runs before the name proposals, so a joined pair is never also proposed. Namesakes all join into the lowest person, each merge recorded with method `same-name-namesakes` (`same-name` for a pair), so `undoMerge` gives each back exactly. A single word, a word without letters (`Employee 11` folds to `Employee 1`), a bot, a company (`notByName`), the owner, and a pair the owner rejected or separated stay apart, and the trace proposals above then still apply to them. `RULES` 9 makes the first pass after the upgrade full once. An agent's proposal keeps the score the agent gave, or none; an account under another name (`account`) has none. A pass that meets an open rule proposal of the same signal with no score fills it in; a decided one is never touched. `RULES` 3 makes the first pass after the upgrade full once, so open proposals get their scores. The mailbox and other role addresses are no
  trace for it. They are proposed after the phones, so an open one never keeps a phone from joining the pair. A
  no-reply address proposes no one. `linkIndex` holds each pair's open proposal and the evidence keys of its
  rejected ones, read once per pass. An address's mail contact stands for its person in both the scan and the import,
  so the two paths name the same evidence. `linkOwnIdentities` joins an account's own identity to the owner only under
  the owner's name, script and spelling aside (`domain/name-variants.ts`); under another name, a partner's mailbox or a
  spouse's messenger, it proposes with the signal `account`, and never for a bot. A mail account's other own addresses
  (`mail_own_addresses`, [MAIL.md](MAIL.md#syncmailsource-store-options)) follow the account: their people join the
  owner once the account's own identity is the owner's, whatever name their mail carries, and stay as they are while it
  is not. Its merges are authored `rule`: a
  move the owner authored counts as a separation, so an automatic one must never be. Last, people with one `nameKey`
  (`variantKey` in `domain/name-variants.ts`: case, quotes, punctuation, word order, script and transliteration set
  aside, so `Светлана Кузнецова` is `Svetlana Kuznetsova`) are proposed, never joined, when they share a trace
  (`name-traces.ts`): a phone or an address only these two people hold, or, between people of one source, a chat or a
  company's domain, never a free mailbox's (`FREE_MAIL`) or a role address's. A surname change is never guessed: a
  maiden and a married name meet only through such a trace. A bot, or a person whose kind is `automated` or
  `organization`, is never proposed by name (`identity.not-a-person`); the pass works out the kinds a join cleared
  first, and deletes every open `name` proposal that names such a person. More than six on one name, those aside, is
  skipped as too common.
- **Who is shown** (`person-ties.ts`, `people-list.ts`, `domain/person-kinds.ts`): `people.list` gives each person
  one kind and lists one kind at a time. The owner, people added by hand and task assignees are a `person`; then
  `automated` (a bot, a no-reply address, whose local part has a no-reply word as one of its parts or, `bounce`
  aside, starts or ends with one; a notification address, with `notify`, `notification(s)` or `alert(s)` as one part;
  mostly bulk mail, memo's `bulk_never_replied`, a notification name; most of their mail with an `Auto-Submitted`
  their own domain signed or an empty Return-Path ([MAIL.md](MAIL.md#syncmailsource-store-options)), unless the owner
  wrote to them); then
  `organization` (`organization_identities`, a role address, a legal form or company word in the name); then a named
  `person` with a tie; a named one with no tie is a `stranger`;
  one with nothing to show as a name is `unsorted`. Before any of these, `test` holds what a test run left
  (`test-people.ts`): a person whose every identity has a seed id or an address at a reserved domain, or is one the
  owner called test data, and none the owner called a real contact. `all` leaves `test` out. The owner's word is a
  `test_data` row in `proposed_actions`, approved for test data and rejected for a real contact, and clears the
  person's stored kind. A tie is a one-to-one chat the owner wrote in, or one with no message from them yet (a
  messenger's chat list, a contact): one where they wrote and the owner never did ties no one, as mail they sent does
  not (NEED-173 A; version 80 adds the triggers for a dialog's first and last outgoing message). A one-to-one chat
  that records no members ties the person whose id names it, as Telegram's are (version 92 adds the triggers for such
  a chat's arrival and change of kind). A one-to-one chat whose id is not its person's (MAX, Slack) records them as
  its member from `Chat.partnerId`, never the owner. A group of at most
  `SMALL_GROUP_MEMBERS` (10; a group of unknown size counts as large), as a member or as someone who wrote in it, since
  Telegram and WhatsApp keep no member list (BUG-676), mail the owner wrote to them (NEED-2342 A), a meeting or calendar
  entry, a CRM user, a CRM contact on a deal or lead whose owner is the owner's person, through the owner's CRM user linked to
  them, never the user a sync signs in as (NEED-2500 A), a `person` record, or the address book (`account_identities.address_book`,
  written by `contacts sync` through `saveAddressBook`, version 61), or a mark the owner set (`marked`: an alias or a
  private note on an identity, or the newest `moveToPerson`; it keeps someone out of strangers and does not overrule a
  bot). Each person's kind, name order, messages and mail
  sent, tasks and newest contact are kept on `persons` (version 62; version 63 adds the triggers for message senders
  and deal links, version 64 makes the deal-link ones look a deal's people up by the deal, version 66 adds account names to the identity one), so a list filters, counts, sorts and pages in SQL
  and works out ties, signals and contacts only for the page it returns. Triggers on every table they are made from
  clear a person's `kind` when a value they read changes (chat members are kept row by row, so a sync that writes the
  same members clears nothing). The next list works out the cleared people without the write lock, then keeps them
  at most `PERSONS_PER_WRITE` (500) per write and fewer when they move onto bots with much mail (each mail's type is
  cleared, about 5,000 rows a write), each write only while no other process wrote since the read
  (`PRAGMA data_version`). A write that finds another process wrote stops the pass, and the people not kept stay
  cleared for the next try. When another process's write outdates the read before anything is kept, as on a store
  that services write to all the time, each write works out and keeps 200 people under the lock instead (tens of
  milliseconds each). `KIND_RULES` in `people-list.ts` is bumped when the rules change in code: every kind is cleared in short
  writes, then worked out the same way. A read-only open with anything to work out answers from memory (cli-testing
  `performance/memo/people-list`).
  Each row of a page also carries `reach` and `signals` (`sender-signals.ts`), worked out for that page only and
  never stored: `broadcast` for mail with a one-click unsubscribe or a `Feedback-ID` its domain signed, in the bulk
  box, or with no To or Cc; `group` for a List-Id that `DISCUSSION_SENDERS` (3) addresses send to, `+tag` aside, or
  more than `SMALL_GROUP_MEMBERS` recipients; else `direct`. The owner missing from a To or Cc that names others says
  nothing, since an alias the store does not know looks the same. The reach most of their mail had wins, the wider on a
  tie; mail the owner wrote them or a private chat both wrote in makes it `direct`, and with no mail a one-to-one chat
  or a small group does. `null` when nothing says. The page reads the List-Ids of its people's mail, and the senders of
  those lists through the index `emails_by_list_id` (version 74).
- **Sender bots** (`sender-bots.ts`, versions 74 and 75): a program that writes to the owner is a sender bot
  (`bot:<id>`, a `sender_bots` row; `sender-bot:<id>` before version 78, still read), an entity apart from people. Its identities are `sender_bot_identities` rows
  and leave `identity_links`: an identity belongs to one person or one bot, never both, and its messages and mail keep
  pointing at the identity. A bot has a name, identities and an optional organization; it has no ties, no tasks, no
  merge review, and never appears in `people.list`, its counts, `people.similar` or `people.ties`. `people.listBots` and
  `people.showBot` read them (`showBot` with every move). The agents of the `bots` table are `agent:<id>`, pointer type `agent` (version 78; `bot` before). Kept kinds
  move a person's identities to a new bot by rule when their kind is `automated` by a program's signal
  (`PROGRAM_SIGNALS`: the platform's bot flag, a no-reply or notification address, a signed `Auto-Submitted`, an empty
  Return-Path, `bulk_never_replied`), the owner wrote them nothing (no mail tie, no private chat both wrote in; the
  platform's flag holds against both), no `ALWAYS_SHOWN` reason holds, and every identity of theirs is the program's, or
  they have one. A name or a bulk mailbox alone marks a person `automated` and moves nothing: a newsletter a human
  writes stays a person. A rule's bot goes back to the people its identities came from once the owner writes to it
  (`ruleBotsBack`). The owner's `moveToBot` and `moveToPerson` move a person, a bot or one identity for its whole
  history, and win over the rules and every `KIND_RULES` bump: a bot the owner made has `author = 'owner'`, and an
  identity whose latest move is the owner's to a person is never moved by a rule. Every move is a `sender_bot_moves`
  row. **The person row a bot emptied stays**, stored with kind `merged` and hidden as a merge's emptied person is
  (`mergedAwaySql`), so a move back gives its uid back and the rows that name it keep their meaning; its `person:` ref
  still names the bot in a move, `tasks.assign` refuses it (`sender-bot.assignee`), and the matcher never sees a bot's
  identities. `sender_bots.person_id` only keeps builds before version 75 from reading a bot as a person: negative
  since. Those builds still write to a migrated store, so triggers keep them apart: a bot's identity gets no link to a
  person (`RAISE(IGNORE)`), the person row their ingest made for it goes again, a bot holding identities is not deleted,
  a re-keyed link onto a bot's identity moves to the bot, and a hidden person's kind stays `merged` (checked against
  cli-core 1.0.0 itself). A re-key of a bot's identity onto a person's gives the bot the one that stays
  (`rekeyIntoBot`), and a purge removes the person rows its bots emptied. A positive `person_id` is a bot such a build
  sorted after the upgrade; the next writable list moves its identities to it (`settleLegacyBots`), even when every
  stored kind is current. No table has a foreign key, so an older build purging an account still can; triggers drop a
  bot's rows with its last identity.
- **Organizations from mail domains** (`domain-organizations.ts`, plan step 5): when kinds are kept, a bot or a shared
  mailbox (every address a role address) at a company domain joins the organization of its registrable domain
  (`registrableOf`, so `mail.bank.example` is `bank.example`): the organization already holding an address there, else
  a new `company` named by the sender when the name is a company's or the domain's own word, else by the domain. Its
  addresses go to `organization_identities` with method `domain`, author `rules`, and a bot's `sender_bots.organization_id`
  is set (`people.listBots` filters by it). A human with an address there gets a `member-of` link (author `rule`),
  never a merge and never a proposal; a human alone makes no organization. Free mail (`FREE_MAIL`; about 23,000
  providers in `src/domain/free-mail-domains.generated.ts`, built by `scripts/free-mail-domains.ts` from microlink's
  MIT list less the domains Wikidata calls an organization; and the pack's `freemail` lists, UT1 `webmail`), throwaway
  mail (`disposable-email-domains-js`) and sending platforms (`SENDING_PLATFORMS`) are never a company domain. An
  organization made before its domain joined a free-mail list stays. Two organizations holding one domain leave it
  ungrouped. Each organization holding a company domain takes that domain's `metadata.sector` (`Organization.sector`:
  `airline`, `bank`, `financial`, `telecom`, `social`, `shop`, `delivery`, `news`, `government`, then the pack's
  `gaming_gambling` and `adult`; the first in that order when its domains differ). The built-in table wins:
  `src/domain/organization-sectors.generated.ts`, built at release by `scripts/organization-sectors.ts` from the
  official websites (P856) of Wikidata items (CC0). The domain-list pack fills its gaps (below). Nothing is looked up
  per sender. A rule's sector carries `metadata.sector_by = 'rules'` (none on those #3350 wrote, read the same); a
  newer table or pack changes or removes it, and any other `sector_by` is the owner's, which no rule touches. The store
  keeps which lists it last worked sectors out from (`store_settings` key `organizations.sectors_from`: the table's
  build date, the pack's version and its sources); when that changes, the next kind pass works out every
  organization's sector again, and otherwise only those it makes. A sector is what an organization does; `Category`
  (client, supplier, …) is what it is to the owner. The owner's word holds: a removed `member-of` leaves a rejected
  `relationship` proposal the rule checks;
  `knowledge.eraseOrganization` leaves a rejected `organization-domain` proposal per domain, so the rule never remakes
  it; `moveToPerson` drops the rule's holds on the moved identities, and a person the owner kept as one holds nothing.
  `people.similar` serves a form that adds a person: names starting like the typed words, the same `variantKey` first;
  a `name:` search looks for the typed text in both scripts (`spellings`). Each row's `usernameSource` names the
  messenger its `@username` belongs to.
- **The domain-list pack** (`src/domain/domain-lists.ts`, `src/services/domain-lists-download.ts`, the `domain-lists`
  command). Lists too big, too often updated or share-alike for the package: UT1's sector categories and its webmail
  list (CC BY-SA 4.0, their own files, so share-alike stays on them), FDIC-insured US banks, UT1 malware and
  cryptojacking hosts, and Stop Forum Spam's toxic domains. `scripts/domain-lists.ts` builds one gzip file per source
  and `manifest.json`; `.github/workflows/domain-lists.yml` (weekly, or by hand) publishes them as assets of the
  release `domain-lists-<date>` and replaces `manifest.json` on the release `domain-lists`, the pointer the CLIs read.
  Neither is marked Latest. `domain-lists update` downloads like `models download`: `installFiles` checks each file
  against the manifest's sha256 as it arrives, then the pack folder (`<WireCat state>/lists/domains`) is swapped whole.
  A list whose terms forbid redistribution (`upstream`, Stop Forum Spam) is fetched whole from its source by each
  computer; its sha256 is recorded as it came. Each source carries its licence, credit and class: `commercial-ok`, or
  `non-commercial`, which WireCat may use since it is free and a paid service may not. `--commercial-only` leaves
  those out, and `lookupDomains(…, { commercialOnly: true })` skips them where they are installed. `sector` lists set
  a sector; `freemail` lists keep a domain from ever making an organization (`isPackFreeMailDomain`, held in memory:
  a few hundred domains); `bad` lists only say a host is known for malware or spam, match exact hosts (an entry for
  `click.mail.brand.example` says nothing about `brand.example`) and never set a sector. `lookupDomains` reads each
  list from disk a megabyte at a time for the hosts asked, since the biggest has hundreds of thousands of lines.

**Links and the review list.** A link records its method, confidence, author and time; an owner's link is never
replaced by a rule. Today only contacts have that shape. Who may be one person waits as an `identity_link` proposal; an
agent's unlink or unmerge waits as an `identity_split` (`src/store/sqlite/identity-split-proposals.ts`), a kind of its
own because every reader of `identity_link` takes a row for two people. Both are the owner's alone to decide.
`people.doubts` (`src/store/sqlite/person-doubts.ts`) lists people that look wrong, for the owner or an agent to
propose a split; each fix comes both as a memo command (`fix`) and as data (`moves`) for an app. Names are compared
by their words with short forms read as the full name (`fullNames` in `domain/name-variants.ts`: Ярик is Ярослав, Bob
is Robert), and a name that only repeats the identity's own mailbox or username counts as no name. Test data is asked
about only when it is not sure: a seed name alone (`people.markTestData` hides it, `people.keep` keeps it), or a test
identity on a person who holds a real one (unlink it). **Not built yet:** `entity_link_events`, the same log for
events and documents, and one review list of ambiguous pairs, shaped like `task_pairs` (`schema.ts:1468`).

### Migrations

Store version 1 created the tables of [`docs/storage/schema.md`](../storage/schema.md) in the file `wirecat.db`, and
each later version adds to them. Version 1 is one folder under `drizzle/`: the SQL `pnpm db:generate` wrote from
`src/store/sqlite/schema.ts`, then the FTS5 indexes, their triggers, the `WITHOUT ROWID` search-term tables and
the seed rows, which Drizzle cannot model. `pnpm db:bundle` copies every folder into
`src/store/sqlite/migrations.generated.ts`, and `src/store/sqlite/manifest.ts` numbers them. Our runner (`migrate`)
applies migrations under `BEGIN IMMEDIATE`; Drizzle's own migrator is not used.

The schema before this one lived in `messages.db` and is not converted: the new file has a new name so that a
build still installed never opens it. Every migration after the first is forward-only, additive, numbered, and
never edited once it reached anyone's file — a test refuses a generated rebuild of a base table.
`min_compatible` lets an older CLI keep using a file a newer one migrated; a migration that drops what an older
build reads raises it, and that build then refuses the file and asks to be upgraded. Store version 30
sets it to 30 for the tag/automatic-claim structural compatibility boundary.

⚠ **Announce a migration number before writing it.** Several sessions work in this repository at
once, and two of them taking the same number is a conflict no rebase fixes. The next free number
lives in [COORDINATION.md](COORDINATION.md#store-migrations); take
it by editing that line in a PR of its own, merged before the migration.

#### Adding a migration

1. **Take the number** as the paragraph above says, and wait for that PR to merge.
2. **Change the spec first**, `scripts/schema/spec.mjs`, and `pnpm schema:render` for the page. Then change
   `src/store/sqlite/schema.ts` to match, until `pnpm schema:check` passes (the pull request's full validation runs it too), and run
   `pnpm db:generate --name version-<n>-<what>`. It writes `drizzle/<timestamp>_version-<n>-<what>/migration.sql`.
3. **Read the SQL before anything else.** For a constraint change (a new `NOT NULL`, a changed
   default, a foreign key), drizzle-kit rebuilds the table: `CREATE TABLE __new_…`, copy, `DROP TABLE`,
   `RENAME`. A build already installed breaks on that, and on `messages` the `DROP` also removes the
   full-text triggers. Choose a change drizzle-kit can express as `ALTER TABLE … ADD` — a new column is
   nullable or has a default — or a new table. The test "never rebuild a base table"
   (`src/store/sqlite/manifest.test.ts:14-19`, `:46`) refuses the rest.
   A breaking version (its `minCompatible` is its own number, as 73 is) may keep drizzle-kit's copies: the runner
   turns foreign keys off before `BEGIN`, refuses a table with a column the copy would lose, puts back every trigger
   and index of the copied tables and checks their foreign keys before `COMMIT` (`src/store/sqlite/rebuild.ts`).
   Since version 73 most base tables carry table-level `CHECK`s (`scripts/schema/checks.mjs`, frozen). SQLite cannot add
   one in place, so a column added later gets a `RAISE(ABORT)` trigger instead, and a column a `CHECK` names can only
   be dropped by such a copy.
4. **Triggers, FTS5 tables and data fills go in a custom migration**, since `schema.ts` holds neither
   triggers nor FTS: `pnpm db:generate --custom --name version-<n>-<what>`, then write the SQL into
   the empty file. Put `--> statement-breakpoint` between statements — the bundle splits on nothing
   else (`scripts/bundle-migrations.ts:20`), so a trigger body with `;` inside stays whole. Generate
   it right after step 2: folders apply in name order, which is their timestamp.
5. **Add a row to `MANIFEST`** (`src/store/sqlite/manifest.ts`) for each new folder, with the same
   `version`. Two folders with one version — the generated one and its custom one, as version 7 —
   apply as one migration and write one `schema_migrations` row. Versions run on without a gap
   (`manifest.test.ts:38-44`).
6. **`minCompatible` stays where it is** (79 since version 79) for an additive change. Every manifest row declares it explicitly; it cannot decrease. Raising it locks every
   older build out of the file: ask the owner first; it is a major version of this package, and
   tg-cli and max-cli ship their upgrade the same day. Such a row also names `tables`: every base table the
   migration changes, by its name before it, including those its statements' triggers write (an `UPDATE chats` of a
   title writes `chat_revisions`). Never a derived one: search indexes, vectors, chunks, mentions and involvements
   are rebuilt. Before the migration runs, `src/store/sqlite/rollback-copy.ts` copies them, with `store_settings`,
   `search_index_state` and the whole schema, into `backups/` beside the store; `store restore <copy>` returns the
   store to the old version. The rollback undoes the schema of every migration in that upgrade and the rows of the
   named tables; rows an additive migration of the same upgrade rewrote in a table not named stay as they are.

   **A rename goes in two steps** (IDEA-4, owner's ruling NEED-157 A, 2026-11-29). So does any other change that
   builds already installed cannot read. Versions 78 and 79 were renames two days apart, and each locked out every
   older CLI at once.
   - The **expand** step adds the new form and keeps the old one readable and written. Older builds keep working, and
     `minCompatible` stays where it is.
   - The **contract** step removes the old form and raises `minCompatible`. Its manifest rows name the expand version
     in `contracts`. A release must have shipped that version at least 30 days before the contract's folder date.
   - The test "contracts an expand version released 30 days before it" (`src/store/sqlite/manifest.test.ts`) checks
     each raise after version 79. It reads the release date from the `CHANGELOG.md` section that first names
     `store version <n>`, so that entry must name it.
   - An emergency that cannot wait, such as a store that loses data, sets `emergency: "<reason>"` instead of
     `contracts`. The test prints the reason. Ask the owner first, as for any raise.
   - `store check` names the CLIs a pending raise will lock out before the migration runs.
7. **`pnpm db:bundle`** after every `db:generate` and every edit of a `migration.sql`. It rewrites
   `src/store/sqlite/migrations.generated.ts`; `pnpm build` does not, and the test "are bundled
   exactly as drizzle-kit wrote them" (`manifest.test.ts:22`) fails until you run it.
8. **Test the upgrade**: a `src/store/version-<n>.test.ts` opens a file at version n−1, migrates it and
   reads what the new version added. `src/store/upgrade.test.ts` already opens a store 0.218.0 made, at
   version 1, with every migration and keeps its rows. `src/store/sqlite/schema.test.ts` opens a new store and compares
   every table and column with [`schema.md`](../storage/schema.md), and compiles every trigger:
   change the page with the schema.
9. **CHANGELOG**: an entry in the pull request's `changes/<branch>.md` fragment that names the store version, as
   "Poll votes in the store (store version 20)" does.

A migration is frozen once released: fix a mistake with the next version, never by editing a folder.
`upgrade.test.ts` pins version 1 by hash, and `bin/regen-initial-migration` refuses once a `v*` tag holds it.

### Open tasks

Tasks waiting on the owner belong to `src/tasks/` (exported as `./tasks`), which knows no messenger and
no SQLite; `biome.json` holds it to that and lets the rest of the package import only its entry points.
The store implements its `TaskStore` as `store.tasks`, in the `tasks` table
(`src/store/sqlite/tasks.ts`), so backup, restore and export carry tasks with the messages, and a task
joins its message in one query. A task holds a locator, never the message text; `kind`, `state` and
`origin` are checked in code, as `chats.kind` is.

A bug, feature or chore has no message behind it, so it never reaches the package: `store.tasks.create`
(`src/store/sqlite/work-tasks.ts`) writes it into a project the owner names, keyed `<project key>-<n>`, with no
package id, and the package's reads skip rows without one. `edit`, `assign`, `details`, `find` and `events` work
on any task — priority, parent, description, assignees and the verdict the package does not carry — and each
change of status, due date, priority or assignee is a `task_events` row.

## The command skeleton

Public command factories protect their contracts through the shared base registry. Provider
edits use [explicit contract overrides](SHARED-CONTRACTS.md); schema and reason evidence is
available through `commands info --json`.

`run()` (`src/cli/program.ts`) never throws; it returns an exit code. It lifts a profile given as
the first word, resolves settings (flag → environment → file → default, `src/cli/settings.ts`),
records runs (`src/runs/`; the `runs` command is `src/cli/runs/`) and closes what a command holds when `--timeout` ends it
(`src/cli/deadline.ts`).

Optional `ProgramDefinition.configure`, `prepare` and `onFailure` let a consumer add root options,
provide legacy command context and settle its own recording before the shared fallback.
Help/version exits skip failure settlement. The lifecycle contract
describes the order and failure behavior.

A CLI describes its messenger once — a `Messenger` (`src/cli/messenger/context.ts`) with a
`connect` that returns a `MessengerAdapter` (`src/ports/messenger.ts`) — and gets the shared
commands, one file per resource in `src/cli/messenger/`. Two wrappers sit between a command and the
adapter: `observed.ts` times each call into the run record, `stored.ts` saves what was read. A new
adapter method is optional and reached with `capability()`; the wrappers pass through any method
they do not name. How to write an adapter for a new messenger, and test it with the contract cases,
is [the adapter guide](ADAPTERS.md).

`account remove` (`src/cli/account-remove.ts`) is opt-in: a tool hands it hooks for its own sign-out, keyring
entries and files, and the command forgets the profile and keeps or purges its account in the store
([guide](ACCOUNT-REMOVAL.md)). `account rename` reuses the same hooks, asked for both names, to move a profile to a new
name.

`<cli> commands --serve` (`src/cli/command-server.ts`, [protocol](../REFERENCE.md#the-command-server))
is caught by `startCli` before the program loads (`command-server-entry.ts`), so it works for a tool on `run()` and for
one with its own program alike. Each request calls the CLI's own `entry.run` with the request's words, as a fresh
process would. Up to eight run at once, each inside an `AsyncLocalStorage` scope (`CommandServerRequest`): the process's
`stdout.write` and `stderr.write` go to the scope's buffers (the stream objects stay, since the global console holds
them), `process.stdin` is a getter that returns the scope's closed stream, `setExitCode` writes the scope's exit code,
and `asOwnProcess` (`src/runs/scope.ts`) gives it a process run of its own. `process.exitCode` cannot be scoped (Node
defines it non-configurable): `exitCodeSet` takes and clears a direct write when its request ends.
`enterCommandServer` (from `run()`'s `preAction` and from `entry.atStart`) refuses what cannot answer that way and
makes a `store` command wait to run alone. Nothing is cached across requests: settings, keys and the store are opened
again by each, on a connection of its own.

The MCP server (`src/mcp/server.ts`) holds one connection for minutes and runs calls side by side. Its tools are
the CLI's commands (`toolsFromCommands`, `src/mcp/agent.ts`), each run in-process through the CLI's own `run`
(`runCommandForAgent`) on that connection, so a tool answers and refuses exactly as the command does. A read goes out
lean (`agentView`, `src/output-detail.ts`, applied in `resolveOutput`) when the command declares a record entity
(`RECORD_ENTITIES`, `src/cli/context.ts`: a message, a chat, a person, a deal, an event…): inside a record with a `ref`
a `null`, `[]`, `{}` and a flag's `false` are left out. A report, a check, a count and an empty list keep every field,
and `page`, `next` and `meta` stay whole. A write keeps its whole receipt, and `--json` on stdout is unchanged. What only an
agent needs comes from the command's metadata: `mcp: false` and `ownerOnlyOption` keep a command or an option off
MCP, `grantsAuthority` offers a command only where the profile allows `mcp.authority`, `bot api` only where it allows `bot.api`, `readsStdin` turns what a command reads on stdin into an input field, `searchWords` adds words tools search finds a command by (a shared one too: its help stays cli-core's), and `takesRef` lets a CLI's own show command take its first argument as `ref`, as cli-core's do (`REF_OPENERS`, `src/mcp/agent.ts`).

A long call is answered by what its client can do (WC-LIFE-5, `src/mcp/surface.ts`). A command is long when it is
`cooperative`, or marked with `runsLong` (`src/cli/long.ts`), wholly or only with an option such as `--transcribe`;
only such a command takes a `timeout` input. `runsLong(command, { limitMs })` gives a command its own default limit
in place of its kind's 5 minutes (tg's `import` of a full archive: 60 minutes); the owner's shared
`long_command_timeout`, the `<APP>_TIMEOUT` variable and `--timeout` still win. A client that declares the tasks extension on its 2026-07-28 request gets
a task (`src/mcp/tasks.ts`, kept per server so any instance answers `tasks/get`), and the run gets a terminal's bound
or the shared `long_command_timeout`; a long command that cannot be split tells any other client that it started,
with the run's id, once `recorded` has written that run.

Every server runs its calls through one `callQueue` (`src/mcp/queue.ts`), each in the lane its command's effects and
input give it (`laneAt`, `src/cli/effects.ts`). A read, from the store or the messenger, runs at once beside anything.
Writes run one at a time, so two sends keep their order and a send cancelled while it waits never goes out. Fetches
(a sync, a search with `sync_first`) run one at a time too, so two syncs never read the same chat twice over, and so
do writes to another service (`reachesOtherService`: a model download, a conversations rebuild), apart from sends. A
`store` write and a local dry run (`rehearse` holds the write lock across awaits) run alone: they wait for the calls
before them and hold the later ones, as the command server runs a `store` command alone. Nothing else needs holding
back: each call opens the store on a connection of its own, and every write transaction is synchronous, so no call's
statement can land inside another's transaction. In its lane, a call answered early still holds the next until its
command, and the adapter calls it left going, have stopped, up to `SETTLE_MS`. A task, or a run told its client it
started, calls the queue's `holds`: until it ends, the calls it conflicts with (its lane; for a read, the same
command) are refused at once with `mcp.busy`, naming the task or run to follow, and everything else runs as usual.
The connection takes those calls' requests in turns (`MessengerSession`, `src/mcp/session.ts`): one request, one page
or one chunk of a download at a time, so a read goes out between two pages of a sync. A call that has answered, or
whose deadline or cancel stopped its writes, starts no request; a request it left going keeps the turn for up to
`SETTLE_MS`. The connection is renewed or dropped only once no call uses it, since a second one never opens beside
it: until then a connection a failure marked for dropping is still lent. The bot server runs its calls in the same
lanes (`bot mcp serve` passes `laneAt`; a `createBotServer` given none runs one call at a time). It has no shared
connection to take turns on: each bot command opens a Bot API client of its own. Before any call runs, `refuseAgentPaths`
(`src/cli/path-options.ts`, from `run()`'s `preAction`) checks every local path it names by its real path: no credential
folder, no WireCat tool's folder, not the store. An option whose placeholder names a file or folder, and an argument so
named, is a local path unless `notLocalPaths` says it names a remote file, a title or a command path; a test fails on
an input named like a path that is neither. The tools that answer with an image
(`messages photo`, `attachments show`, `stats charts`) stay definitions of their own (`src/mcp/tools.ts`).

`mcp --http` (`src/mcp/http/`, CLI-58) serves the same factory over Streamable HTTP on 127.0.0.1 behind the
owner's tunnel. `oauth.ts` is a one-owner OAuth server — a token needs the code printed in the terminal, and
only token hashes reach the disk; `serve.ts` checks the Host, answers the login routes, requires a bearer
token for `/mcp`, and sends 2025-era requests to per-session servers bound to their OAuth client, because a
stateless server forgets the form capability a client declared in `initialize`. Writes over HTTP follow the
profile's permissions exactly as over stdio; no form is forced (NEED-774, which replaced NEED-593).

Given a `lockFile` (`httpLockFile(tokenFile)`, beside the token file), `serveOverHttp` keeps one server per token
file and writes into that lock, mode 600, its port, address and the current login code, renewed when it runs out.
`mcp server start|stop|status` (`src/cli/mcp-server-command.ts`) reads it: `start` runs `mcp serve --http` apart from the
shell with `<PREFIX>_MCP_HTTP=<profile>` in its environment, and `stop` signals only a process that carries it, as
`server` does for `serve`. `status` adds the apps holding a live token, by the name each gave itself. A server started
that way prints no login code to its log. A CLI with its own `mcp serve` (drive, memo) mounts `mcpServerCommand`, with `permission: true` when its
`mcp serve` takes `--permission`: `start` takes the option only then, so a server cannot die on an option it refuses.

A `--public-url` with a path (`https://<name>.ts.net/tg`) puts the issuer, the login routes and `/mcp` under it, so
several tools share one tunnel address; the issuer's metadata then sits at `/.well-known/oauth-authorization-server/tg`
and the resource's at `/.well-known/oauth-protected-resource/tg/mcp` (RFC 8414 §3, RFC 9728 §3), and the tunnel routes
those two paths here as well. `serve.ts` also takes a request whose path the tunnel dropped.

An MCP server always names its profiles (NEED-1881, WC-MCP-9): `<tool> <profile> mcp serve`, or
`<tool> mcp serve --profiles work,personal` or `--profiles all`; with neither, `servedProfiles` (`mcp-command.ts`)
refuses with `validation_error` and the profiles here, and `--profiles` beside a first word is refused too. Under
`<PREFIX>_PROFILE_LOCK`, `--profiles` may name the locked profile only. `all` alone is the keyword; a profile named
`all` is served as `<tool> all mcp serve`. `mcp server start|stop|status`, `mcp revoke` and `mcp config` take the
same choice. The server of several profiles (`src/mcp/all-profiles.ts`) lists the tools of `<tool> <profile> mcp serve`
with a required `profile` added, and forwards each call to that profile's own server, a child it starts on first use
and closes after 10 idle minutes. The child applies the profile's permissions, store and audit log, so the parent only
routes; `createServer` stays one profile. Over HTTP each set has its own login, so a login given to a list never opens
a wider server: `mcp-http/_all.json` for `all`, `mcp-http/_<names>.json` for a list (no profile name starts with `_`).

## The serve relay

A messenger that allows one connection per account — WhatsApp drops the first when a second opens — sets
`Messenger.connection: "exclusive"`. Its `serve` then runs the other commands for the profile on the connection
it holds (NEED-1389):

- **Discovery.** Once listening, serve opens a Unix socket beside its lock (`relayPath`, mode 0600 in the 0700
  `serve/` directory; a path too long for a socket moves to a private directory under the system's temporary one)
  and writes `relay: { path, protocol }` into the lock. `run()`'s `preAction` (`relayTarget`, `src/cli/relay-route.ts`)
  sends a command there when the lock's process is alive and offers a relay, and the command reaches the messenger
  (`effects.remote` not `none`) — except `serve`, `server`, `bot`, logins (`lifetime: "interactive"`), a command
  whose remote side is another service (`reachesOtherService`: `conversations links rebuild` and `embed`, `search
  conversations`, the model downloads), `--offline`, `--dry-run` and `mcp serve --http`, which refuses to start
  beside a live serve of such a messenger (`conflict`, naming `server stop` and stdio): it would open a second connection.
- **The command, not the adapter.** The client sends its argv, environment, working directory and stdin
  (`src/background/relay.ts`, one JSON object per line); serve runs `run()` again in-process (`runCommand`) and
  streams back each `data`, `diagnostic` and raw stdout write, then the exit code. Parsing, settings, the send guard,
  the journal and rendering are the direct run's own code — the guard runs in serve with the client's environment,
  so `<PREFIX>_READ_ONLY` holds and the socket is no way around it.
- **The borrowed connection** (`serveRelay`, `src/cli/messenger/serve-relay.ts`): serve keeps the raw adapter its
  `connect` returned; `connectFor` hands a relayed run that adapter with `close` doing nothing, no `feed` or
  `storedChats`, no `listen` or `listenHistory`, and a `watch` that subscribes to serve's own events. A relayed run for another
  profile is refused. A CLI's own command that connects goes through `connectFor` too, or inside serve it would
  open a second connection.
- **Per run, not per process.** A relayed run adds no signal handlers, never prompts (`answer` is null — `ask`
  needs `--yes`), resolves path-named options and arguments (`<file>`, `<path>`, `<dir>`…) against the client's
  directory (`absolutePaths`) — except an agent's call of `mcp serve`, whose client sees no folder: `messages download`
  saves to `~/Downloads` there and answers absolute paths — keeps its exit code in `environment.exit`, and `mcp serve` runs its stdio session over
  the relayed streams.
- **Failures.** No live lock: the command connects on its own. A lock that offers a relay whose socket does not
  answer: `provider_unavailable`, never a second connection. serve gone before the exit: `outcome_unknown` for a
  write. Another relay protocol: refused with "restart serve"; another CLI version is relayed with one line naming
  both. A relayed watcher that throws ends its own watch, never serve's.

## Services

Five layers, each calling only the ones below it: the **domain** (`src/domain/`), the **adapters**
(each CLI's own, behind `MessengerAdapter`), the **ports** (`port.ts`, the store), the **services**
(`src/services/`) and the **interface** (the commands and the MCP tools). `biome.json` refuses an import of `commander` or
of anything under `src/cli/` from `src/services/`, `src/sends/`, `src/replies/`, `src/attachments/`,
`src/moderation/`, `src/models/`, `src/analysis/`, `src/domain/` and `src/ports/`, and of a command file from
`src/mcp/`: what they share with a command lives below it, and the command imports it. A service sees the
messenger as `MessengerTraits` (`src/ports/traits.ts`), the fields it reads; the CLI's `Messenger` adds how
commands connect and resolve settings. The app's identity is `src/ports/app.ts`, error shapes and reasons
`src/errors/`, run records and log keys `src/runs/`. It also refuses a table module under
`src/store/sqlite/` from `src/services/`, `src/sends/`, `src/mcp/` and `src/cli/`: they reach the store
through `src/store/store.ts`, which re-exports what they need.

A service is a plain object made by a factory over `ServiceDeps` (`src/services/deps.ts`): the
messenger, `offline`, and a connection, a store and an account that are each opened on first use —
so a read from the store never connects. A service reads and writes through `accountStore(deps)`: the store
with the running account bound (`store.forAccount(key)`, then `.messages.messages(chatId, …)`), where no call takes an account and a row id of
another account — an attachment, a mail thread, a meeting — is not found. A read across accounts on
purpose takes the whole store from `crossAccount(deps, reason)`. `chats`, `conversations` and
`attachments` work this way; the other services still pair `deps.store()` with `deps.account()`. `servicesFor(deps)` hands out `messages`, `chats`, `people`,
`inbox` and `archive`. A command gets them from `withServices` on its context, which closes what was
opened; an MCP tool builds them over the session's connection with `onlineDeps`, or over the store
with `storedDeps`. The services callback can also borrow the held
connection for hearing. It fetches recordings on that connection and releases it before local
recognition; closing is awaited once, and store cleanup still runs if closing rejects. Review's
optional `enrich` hook runs after admin lookups and before unanswered filtering, so transcript text
can supply a voice question without changing the archived message text. MCP retains session-owned
connections. Either way a command and its tool run the same method, and so answer the same
error for the same input. Each caller still parses its own input, so an error names `--since` in a
command and `since` in a tool.

**A profile with no session reads its store.** When the connect of `chats list|show`, `messages list|show|context`,
`contacts list|show` or `review` fails to sign in, `Messenger.profileState` says `signed-out` and the account is
remembered, the read runs again as with `--offline` and warns that the answer is the local copy (`messengerContext`).
The connect comes first because a CLI's test hands in an adapter with no session behind it. A profile that has a
session keeps the failure, with `--offline` added to its message, code and reason unchanged.

**A messenger that pushes its history reads it from the store.** `Messenger.history: "store"` sets
`ServiceDeps.reads`, and every read that `--offline` answers from the store — `chats list|show`,
`messages list|context`, `contacts list|show` — answers from it for that messenger without
`--offline`, and never connects; writes still do. `serve` keeps the store filled, so such a read
warns on stderr when no `serve` holds the profile, and a chat with nothing stored is `not_found`.
`inbox` and `review` read the stored chats and messages through `storeReader`, the same code over
an `InboxReader`, so their `--json` is the online one; `messages sync` refuses for now, and `--sync-first`, MCP
`sync_first` and the `messages sync` next steps of search and contacts are not offered. The MCP chat
resource reads the store too, and so does an MCP tool with a `served` body: it gets the services
over the store and reaches the session's connection only through `connect`, for transcription.
Names come from the store too. A write still connects, but the chat it names (`resolve`), the people a group
change names (`people`) and the chat titles `watch` leaves out are looked up among the stored chats and people
first (`Saving.namesFromStore` in `stored.ts`), with the same matching and the same refusal of an ambiguous name as
the store reads; only a name the store does not hold reaches the adapter.
Such a messenger may deliver what it queued while nothing was connected to any connection, once. When its adapter
has `listen` or `listenHistory` (`PassiveUpdates`), `connected` runs each it has for as long as a connection opened
without `listen: true` is open: `listen`'s events are saved as `watch`'s are, `listenHistory`'s batches by `feed`'s
own code (`saveBatches` in `stored.ts`), re-keys first. `close` closes the connection, then stops both and waits
for them to end, 5 s at most in all, then for the saves, then closes the store. A connection opened with
`listen: true` is left to its `watch` and `feed`, so nothing is saved twice; `close` starts both listens once those
ended, so what arrives until the connection is closed is saved too. A failed listen warns
(`listen_failed`) and never fails the command; it is neither held nor paced, as it only receives. Its run record is a
`messages.listen` or `history.listen` request and response, the operation its warnings name too; the response counts
what `listen` handed on by event, as `messages.watch`'s does, and what `listenHistory` handed on as `batches` and each
part's items.

**A CLI replaces a use case, not a command.** `Messenger.services` is an `Override`: it gets the
shared services and returns the ones it changes, and can call the shared method inside its own:

```ts
services: (base) => ({
  messages: { ...base.messages, list: (chat, window) => maxList(base.messages, chat, window) },
}),
```

Commands and MCP tools both see the replacement. To add a subcommand, a CLI calls `addCommand` on
the command a factory returns.

Saving what a read answered and timing each call stay decorators on the adapter (`stored.ts`,
`observed.ts`), stacked by `connected()` in `context.ts`, so no service can forget to save.

## Who consumes it

- **tg-cli** — the whole skeleton, the store, the guard and the MCP server; its adapter is under
  its own `src/telegram/`. To try an unreleased change: `bin/try-messaging` in a tg-cli checkout
  beside this one, never a committed `file:` path.
- **max-cli** — both its personal account and its bots. The personal account is a
  `Messenger` (`src/messenger.ts`) whose `connect` returns `maxAdapter` (`src/adapter/max-adapter.ts`)
  over max's own protocol client, and it uses the shared commands, services, store and guard; its
  own cache is gone. max keeps its protocol, session,
  `max serve`, the Bot API slice and its own MCP server (`MaxSession`, `src/mcp/server.ts`), whose
  tools run the shared services through `withShared` (`src/mcp/shared.ts`).

Both pin an exact version; a change here reaches them through a release and a bump in each.

## The two packages of a release

Every release publishes two versions of `@wirecat/cli-core` from one build:

- **`X.Y.Z`** (npm tag `latest`) is what users get when npm, pnpm, Bun, npx or WireCat Desktop install a CLI. It has
  no `.d.ts`, `.d.ts.map` or `.js.map` files and no `src/`: those were 12.3 MB and 1,676 files of the install. It has
  no unbundled `.js` outside `dist/bundle/` either, except the files `dist/by-path.json` lists: what a process starts
  by path (the embedding process, the embedding worker, the bins) and what they import. A bundled module names its tsc file through
  `import.meta.url` only as a place; the files beside it stay. That saves 17.4 MB on disk.
- **`X.Y.Z-dev`** (npm tag `dev`) has the same bundle plus the unbundled `.js`, the type files, their maps, the
  JavaScript maps and `src/`. "Go to definition" opens the TypeScript source, and a stack trace under `--enable-source-maps` names
  source lines.

A CLI repository pins `"@wirecat/cli-core": "X.Y.Z"` in `package.json` and overrides it in `pnpm-workspace.yaml`:

```yaml
overrides:
  "@wirecat/cli-core": X.Y.Z-dev
```

pnpm reads that file only in the project it installs, so the CLI's own checkout gets `-dev` and its users get
`X.Y.Z`. Without the override, `pnpm typecheck` fails with TS7016, "Could not find a declaration file for module
'@wirecat/cli-core'". The fix is the line above, then `pnpm install`. `cli-dev adopt` writes both lines, and
`cli-dev version` fails when the override is missing or names another version
([WC-TOOL-21](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/toolchain.md)).

`npm pack` of this repository makes the full package. `scripts/release-pair.ts` splits it into the two tarballs and
fails unless every other file is byte-identical in both, `package.json` differing only in its version. The release
publishes `-dev` first and stops if that fails, so a `latest` never exists without its `-dev`. The install-size
ceiling (`scripts/install-size.json`) measures `X.Y.Z`. Parity builds the CLIs against the full package: it points
their override at it.


## Engines installed on first use

An engine is an npm package and everything it needs, which cli-core installs into the shared data folder the first
time a command needs it, instead of shipping it in every install (`src/engines/install.ts`). It lives in
`<WireCat data>/engines/<name>/<version>/<key>/node_modules/`, laid out as npm would (a second version of a package
nested under the package that needs it), and is loaded only from there
(`engineRequire`, `importFromEngine`), never from the packages beside cli-core. So npx, a global npm install, pnpm and
WireCat Desktop all load the same files, under Node and under Bun.

- **The pins** are `src/engines/pins.ts`: each package's exact version, the registry's `dist.integrity` (sha512) and
  the tarball's size, plus npm's `os`, `cpu` and `libc` for a package built for some systems only, so each system
  downloads only its own. `node scripts/engine-pins.ts` writes the file from `pnpm-lock.yaml` and the registry; no
  hash is written by hand, and `scripts/engine-pins.test.ts` fails when the lockfile moved on without it. An engine's
  package therefore stays in the lockfile, as a development dependency once it leaves `dependencies`. A peer
  dependency is never part of an engine: unpdf's optional `@napi-rs/canvas` stays the caller's to install.
- **The install** (`ensureEngine`) downloads through the models' `installFiles` (each file checked against its hash,
  in full, before it is kept), unpacks into a staging folder beside the version's, writes `engine.json` last and
  renames the folder into place. Package scripts never run, and a tarball holding a link or a path out of its folder
  is refused. A staging folder left by a killed install is never loaded and is cleared by the next one.
- **One install at a time**: a lock beside the version's folder (`acquireLock`, which clears a dead process's); a
  second process waits for it, then loads what the first installed.
- **Version**: `<key>` is a hash of the packages and integrity this cli-core pins for this system, and a folder loads
  only when its `engine.json` says the same. An engine of an older cli-core, or of another CPU on the same Mac, is in
  another folder, so it is installed again beside it and never loaded. A placed folder never changes, so a process
  still running from it is never pulled from under; the folders of older versions are left in place.
- **Never a crash**: every failure (offline, a wrong hash, a data folder it cannot write, another process's install
  that does not finish) is an `engine-missing` state with the reason and the command to retry, so the command does
  the rest of its work. `engineFor` (`src/cli/engines.ts`) prints progress to stderr for a person at a terminal only,
  and nothing under `--json` or for an MCP call. `doctor` lists the folders under `engines`.

**Voice** is the first user. `sherpa-onnx` (recognition and the voice detector) and `ogg-opus-decoder` (Opus) are
development dependencies only; `src/speech/engines.ts` installs each the first time `loadSherpa` or `decodeOgg` needs
it. `choose` names the retry command, `<cli> <profile> models download <model>`, and `models download` installs both
engines beside the model it checks. A failure is the error `engine.missing` with that command in `details.retry`: a
command whose whole work is voice (`messages transcribe`) fails with it, a read that hears voice on the side
(`messages list --transcribe`) puts it under `missing` and answers the rest, and Opus falls back to ffmpeg when the
machine has it. Tests that are about voice rather than its install link the copies in the repository's node_modules into the data
folder (`placeEngines`, in `@wirecat/cli-core/testing`, for the CLIs' tests too).

**Search by meaning** is the second. `@wirecat/cli-core-onnx` (ONNX Runtime) and `@huggingface/tokenizers` are
development dependencies only; every model load goes through `meaningEngine` (`src/embeddings/engine.ts`), which
installs both and loads them, and the embedding child process gets the parent's engine folders rather than an env of
its own. A failure is the same `engine.missing`, naming `<cli> models download <model>`; every search's word lane
catches it (`skipsMeaning`) and answers by words alone. cli-core's own tests resolve both from the devDependencies
(`locateMeaningEngine` in `src/testing/sandbox.ts`), because most of them move the data folder per test;
`src/embeddings/engine.test.ts` runs the installer. A model with a `gguf` file (`embeddinggemma-gpu`) runs on
`node-llama-cpp` instead, installed the same way by `installedLlama` (`src/embeddings/llama.ts`) with its prebuilt
Vulkan, Metal and CPU builds; its postinstall, which only builds llama.cpp from source, is never run
(`SKIPPED_SCRIPTS` in `scripts/engine-pins.ts`), and the CUDA builds are removed in `pnpm-workspace.yaml`. A GPU that
fails falls back to llama.cpp's CPU build, never to ONNX, so its vectors stay one space.

**Readers and PNG charts** come third. The PDF reader (`unpdf`), the web-page and HTML readers (`defuddle`, which
brings `linkedom`) and the PNG charts (`@resvg/resvg-js`, a package for each system) are development dependencies
only. `importEngine` (`src/attachments/extract.ts`) installs a reader the first time a file needs it, quietly, and a
reader whose engine cannot be installed answers `engine-missing` with its `reason` and `retry`, so the file is read on
a later run. `chartPng` answers the engine's `engine-missing` state instead of a PNG; the SVG needs no engine, and
`stats charts --output x.png` still prints the chart, marked incomplete (`engine.missing`). `doctor`'s `readers` says
`on first use` until they are installed. Their tests place the engines with `placeEngines`;
`src/attachments/first-use.test.ts` runs the installer.

The [Engines workflow](../../.github/workflows/engines.yml) runs these tests, voice's and search by meaning's on Linux, macOS and Windows,
then the built installer, voice (a recording decoded and cut at its pauses), a synthetic text found by meaning, and a synthetic article and PDF
read and a PNG chart drawn, from an empty data folder under Node and
Bun, downloading the pinned engines from npm. Its `installs` job does the same from the packed package installed by
npm into a folder (npx's layout), by a global npm install, by pnpm (WireCat Desktop's) and by Bun.

## Package upgrades

`upgradePackage` (`src/services/package-upgrade.ts`) owns the explicit upgrade decision and invokes
installer/latest/install and optional host lifecycle ports. `upgradeCommand` renders its outcome;
consumers bind their existing update environment and server restart policy. No installer runs on
check/no-op paths, and a failed install or callback never retries. The upgrade plan
describes the common result and consumer adoption.

After a successful install `upgradeCommand` does two more things for every CLI, with no port
(`src/background/after-upgrade.ts`). It restarts each running HTTP MCP server it finds under the state
folder (a lock with a port, a few folders deep, whatever the CLI's layout), but only one that `mcp server
start` launched: `start` saves what it ran beside the lock (`<name>.launch.json`, with the `--permission`
limits), and the process must still carry the marker. Anything else is left running and named, so a
restart never drops a limit or signals a stranger. It then lists this install's MCP sessions over
stdio (Linux `/proc`, macOS `ps`, Windows `Get-CimInstance`) and names them without touching them: the
agent app that started them restarts them. Where it cannot list processes it says so. Both run in the
old process after its files were replaced, so they import nothing lazily.

`upgrade`, `doctor --online` (a messenger's and `appDoctorCommand`'s) and nothing else say what npm deprecated
(`src/update/deprecation.ts`): the running package's latest version, and every WireCat CLI installed beside it,
each with npm's message, on stderr and as `deprecated` in that command's answer (only when there is one). "Beside it"
is the same global folder, found from the running file's real path for pnpm (`<global>/.pnpm/…` →
`<global>/node_modules/@wirecat/*`), npm and Bun (`…/node_modules/@wirecat/*`). A package without `bin`, or one
the running package or another found there depends on, is a library and is skipped: npm and Bun hoist cli-core
and cli-base beside the CLIs. A CLI installed by another package manager, a checkout, npx and pnpm's global virtual store
(`store/v11/links/…`) find none. Each request is the `/<package>/latest` manifest cli-base's `latestVersion` asks
for, which carries `deprecated`; they run together with a 3 s limit each, and any failure is silence. A messenger's
doctor finds its package in `WIRECAT_TOOLS` by its command. The daily notice and every other command are unchanged.


## Agent conversation linking over MCP

`conversations_batches_status` reports messages, batches, characters and a token estimate before
text is fetched; `conversations_batches_next` returns the next window or `{ batch: null }`.
`conversations_links_add` stores batch answers atomically, `conversations_links_clear` drops them,
and `conversations_build` rebuilds one stored chat without inference. The last three write only
locally under `conversations.links`: deny hides them, readonly lets them run (they change only this computer), ask
refuses with the config key.
The `link-conversations` prompt reads the same shipped skill as the CLI; its cost/consent gate is
per chat. These tools call `services.conversations`; inference in this MCP loop belongs to the
owner's agent. The explicit CLI `build --analyze` path can call a
configured provider; to a model outside this computer it follows the owner's `models chats` setting
(allowed, ask or denied); see [AI providers](../search/ai-providers.md).

Consumer parity: planned for both CLIs on their next SDK adoption. Source-level shared schema and
synthetic MCP proof are tested here; installed consumer parity is not claimed before publication.

## History limits

A messenger whose history is pushed (`history: "store"`, WhatsApp) can push years of every chat. Per profile,
`history_dialog_days` (default 1095), `history_group_days` (default 365, groups of more than two people) and
`history_group_members_max` (default 50) bound what `stored`'s `feed` and `listenHistory` save
(`src/services/history-limits.ts`, `limitBatch`, at most 1095 days). A group above the size keeps its chat row and
none of its pushed messages. Live messages and anything already stored are never touched. What was
left out is summed per chat in the chat row's `metadata` under `$history` (`src/store/sqlite/history-skips.ts`; no
store version) and `Chat.providerMetadata` leaves it out. `messages sync <chat> --full-history` fetches the chat and marks
it kept in full from then on.

The same settings bound what `messages sync` reads (`archiveService.fetch`, `limitOf`), for every messenger: it does
not read a group above the size (`limited: "group_too_large"`, nothing asked), and it stops a chat at its window's start
as `--since-time` would (`limited: "older_than_window"`, only when older history was there). Each is recorded like a
pushed skip with `unread: true` and `messages: 0`, since how much was not read is unknown. `--all` counts both under
`limited` and judges a chat the store lacks by the kind and size the chat list gives. A lifted chat and
`--full-history` read without limits.

`--all` also leaves out a chat the list reports muted, unless the run passes `--with-muted`, the profile sets
`history_muted` true, or the chat is lifted (`fetchAll`, `mutedSkips`); a mute whose `mutedUntil` has passed does not count. It counts them as
`limited.muted`, outside `chats`, `items` and the progress total, and records no skip: a muted chat named on its own
is read as any other.

Every store-read answer that could pass for the whole archive says so: `store status`, `search messages`,
`search all` and `messages list --offline` add `missing` (`field: "history_limits"`, the chats and counts),
`next` (`messages.sync` with `full_history`) and `meta.complete: false`; `messages sync` adds the same `next` step
and a note when the limits stopped it. `serve` and a link warn once
(`history_limited`, with counts) with the commands that list and fetch it.

## Bounded preparation after history fetch

Per-profile `search_catch_up` defaults to false; messages sync can override it with --catch-up or
--no-catch-up. The fetched chat alone is prepared with500chunks,10,000messages and30seconds by
default. Explicit budgets have hard caps. Invalid permissions/bounds refuse before connection;
missing local e5 keeps graph-only progress, without downloading a model or using a remote provider.
Fetched history persists even when preparation stops; the result reports a separate prepared state.

Cancellation checks run through input reads, linking, chunk cutting and staged publication. A
failed staged build leaves the previous published generation available. Completed builds remain
valid if later vector preparation stops. Edits and successful rebuilds prune affected vector hashes,
verifying current text across shared users. Shared-use checks are bounded; an inconclusive hash is
kept rather than removing another account's valid cache. Deletion safeguards remain in force.

## Interior archive gap repair

`store gaps show <chat>` uses recorded inclusive coverage ranges, with versioned account/chat/order
identity and a fingerprint. Unknown archive edges remain separate from interior gaps; message-id
holes and quiet periods alone do not establish missing history. Planning is local.

`store gaps repair <chat>` explicitly fetches up to five gaps and500messages within30seconds by
default. `--max-gaps`, `--limit`, `--repair-time`, `--page-size` and `--pause` set bounds. Optional
`--fingerprint` refuses a stale plan before connecting. A per-account/chat lease prevents concurrent
repairs, while every page persists through the existing ingestion path. Repeated timestamp pages,
partial responses and inaccessible history stay pending; nothing is deleted by absence. Re-running
plans the remaining ranges. `--background` uses `store jobs show/list/cancel` and captures the plan's
fingerprint. MCP offers matching plan/repair and profile-scoped job metadata tools.

Repair requires `store.gaps.repair` write permission and message read access. The optional
`Fetching.beforeInclusive` adapter declaration describes native timestamp cursors; it does not
change regular fetch behavior.

Repair accepts the same catch-up overrides and budgets as fetch. One preparation follows the repair,
within its remaining overall time budget; history completeness and preparation progress stay separate.


### Adapter settings compatibility

`settingsFor(app, extension)` owns common settings resolution. An optional `resolve` hook receives
resolved common settings, ordered personal/bot/profile/default layers and `fromLayers`; it returns
adapter values and their sources without rereading configuration. `profile` and `defaults` extend
the generated strict schema. An optional `schema` validates both reads and writes when an existing
consumer needs stricter scope rules or unchanged errors; it must produce the common configuration
shape, including `profiles`. `sourcePaths` opts into full configuration paths, including legacy
permission provenance. `parseDuration` preserves a consumer's duration syntax and diagnostics.
Without these hooks, existing source labels, validation and duration parsing stay unchanged.

## Administrator statistics

The shared `adminStatistics` service implements unanswered, selected-identity response times,
known-join newcomer help and stored discussion reports. `admin-statistics.ts` in the SQLite seam
uses compiled query selection and bounded context within one read snapshot. Question selection is
separate from reply context through a captured cutoff. Membership stays distinguish joinedAt and
firstSeenAt. Reports and their saved runs reuse existing CLI/MCP discovery and evidence paths; a
separate versioned selection binds query, options and cutoff. See the [user guide](../rankings.md).

## Retention and counter observations

Migration 24 adds `membership_batches`, `membership_batch_members` and
`message_counter_observations`. Only explicit remote reads/updates record observations.
Legacy rows are not backfilled with observation times. Batch membership points to identities and
separate stays; partial lists cannot close stays. Definite known rejoining dates split stays.
Invalid, duplicate and out-of-order roster observations are rejected atomically.

Retention uses SQL lookup of the first batch within a checkpoint's 24-hour tolerance, then bounded
cohort aggregation (10,000 stays, ten checkpoints, 8 MiB fingerprint, 64 KiB evidence).
One read transaction pins membership and activity. Cohort selections freeze cutoff and options;
existing message-evidence CLI/MCP paths page through member evidence.

Counter timestamps are independent by field and tied to the exact observed value. A legacy writer
can still use schema 6 statements; differing legacy values have unknown freshness. Counter-only
updates preserve other message fields and ignore tombstones. An older response cannot replace a
newer authoritative observation. Rankings/evidence expose these states and fingerprint observation changes.

The optional adapter `fetchCounters` returns explicit counter observations; `Messenger.counterFields`
declares static support for a connection-free preview. The shared service resolves a bounded query or
exact locator selection before connecting and guards `stats.messages.counters.refresh` as a local write.
It closes stalled connections on abort and records partial results without message actions.
CLI commands and the existing three-tool MCP frontend share this service. See [statistics guide](../rankings.md).

## System events

`system_events` (store version 87) is the store-wide record of what happened in the tools that a person or an agent
would act on: a sync's start, end and failure, a refused sign-in, a scheduled run, a `serve` coming or going, an
upgrade, reset or restore of the store. Not the calendar's `events`, not `task_events`, not a run record's trace.

- **The registry is the whole truth.** `src/system-events/types.ts` lists every type with its category, level, the
  data keys it keeps (codes, counts, durations, names of things the owner named; never text) and its collapse window.
  `store.systemEvents.emit` refuses any other type and drops other keys. A CLI's own type is added there.
- **Few rows.** A repeat of a type and subject within its window (from the row's first time) replaces the row under a
  new seq with `count` + 1, so the newest row is the newest state; a type past 1,000 rows a day writes
  one `events.flooded` and folds into its last row. Both happen in the write that inserts, so two processes never both
  add. The daily log pruning (`log-pruning.ts`) drops `info` after 14 days, `notice` and `warning` after 30, `error`
  after 90, and the oldest `info` first past 50,000 rows; `events_floor` in `store_settings` is the newest seq dropped.
- **Written by the app, not by triggers**, at the points that know: `syncEvents` around a sync, `serve`, a schedule's
  end, the migration runner (inside the migration's transaction), `store reset` and `store restore`. `emitQuietly`
  never fails the command. `emitToFile` writes the row straight into the file, with no migration, fill or pruning, and
  into no file that does not exist yet, except a sync's, which creates the store it is about to fill anyway.
- **Read by seq.** The id is `AUTOINCREMENT`, so a cursor never names another event. `events_store_id` in
  `store_settings` is set on the first writable open and renewed by `store restore`, so a reader knows a replaced file.
  `system-events watch` polls `PRAGMA data_version` and reads only when another connection committed.
- The design and the slices still to come (notifications, inbound webhooks) are in
  [the plan](plans/2026-12-01-events-notifications-webhooks.md).

## Meeting integration capabilities

The meetings module (`src/meetings/`, once `@wirecat/cli-meetings` 0.4.0) supplies optional ports
alongside the unchanged base meeting store. Native event and participant association writes check the
selected account, live target and optional previous value in one transaction. Participant association
moves only one identity and records its manual audit and account observation; it never merges entire
people from display names.

`createMeetingContextService` reuses existing notes, knowledge and memory stores with canonical
meeting references. It validates account ownership and evidence on preview and again before apply.
Writes require explicit application; owner memories are confirmed as in memo. Memo already provides
meeting notes, tags and memory commands, so providers reuse these records instead of creating
another knowledge system.

`searchHits` pages inside one occurrence with an account/query-bound continuation and stored text
byte budgets. Each term matches a literal prefix or a configured shared Snowball stem variant;
English, Spanish, Russian and disabled stemming follow existing store settings. Tokens longer than
1024 characters match literally. `indexSearch` explicitly maintains a bounded account queue batch;
read pages do not drain queues. Write transactions keep the bounded shared involvement queue current.
Coverage reports pending indexing and unknown archive completeness. Append receipts
count new occurrences, inserted/replayed revisions and superseded revisions in the same transaction.
Their legacy full meeting snapshot still hydrates retained history; compact CLI receipts do not
change that store limitation.

`openLocalSpeechRecognizer` uses an already installed speech model, bounded mono PCM windows and
bounded text. It never downloads a model and loads the existing engine only when explicitly opened.
Cancellation occurs between synchronous inference windows. Model provenance identifies the pinned
registry configuration; importing the descriptor requires no installed files.

## Extension points

A CLI changes a core flow by answering a question core asks at a known point, never by an event hook: core asks,
the CLI answers with facts, core decides ([plan](plans/2026-12-08-extension-points.md), owner's decision of
2026-12-08). An in-process point is an optional field or method on a port the CLI already implements; a cross-process
point is a shared command another CLI runs. A missing point falls back to core's older behaviour, and the run log
names it (WC-ARCH-18).

| Point | Port or command | Implementer | Core uses it in | Without it |
|---|---|---|---|---|
| The call's own CRM record | `SourceMeeting.crmRecord`, kept in the meeting's metadata as `crmRecord` | a meeting source (b24) | `recordOf`, a recording rule's `deliver: crm` | the record is looked up by phone |
| The records under a phone number | `CrmSource.findByPhone`, shared command `records lookup --file -` (`live: ["phone"]`) | a CRM CLI (b24) | `chosenRecord`: with the binding, the first level with a record (open deal, open lead made by an hour after the call, contact, closed deal, closed lead), the binding first, else the newest | the client's one contact in WireCat's copy, and the run log says the CLI cannot look up by phone |

## Shared result projection

The CLI's `fieldsOf` and `projectFields` delegate to cli-base's shared parser and projector.
Payload-relative dotted paths traverse objects and arrays; `items.ref` selects each list row's
reference. Item/list envelopes, coverage, continuation, missing data and execution metadata and
operation identifiers stay intact. Parent selections retain an entire subtree. Parsed and direct
paths reject unsafe or empty selections, more than 128 paths, or paths longer than 256 characters.
The runtime peer and development pin require cli-base 0.31.1 for this shared behavior.
The messenger runner retains its own write and resource lifetime policy; no store schema is involved.

## File and folder catalog

`MessageStore.catalog` stores provider-neutral file/folder metadata and parent keys in the existing
`documents.metadata.catalog` namespace. Providers supply account-scoped external IDs and optional
observed actors; metadata-only entries have no text. Upsert preserves live text, content hashes,
revisions and other extracted metadata. Content readers preserve the catalog namespace when updating
metadata. Stable `document:<id>` references reuse tags, notes and relationships; Google folder
hierarchies remain distinct from notes collections. Reconciliation marks absent entries inactive
without deleting annotations. Reads use explicit account IDs with bounded pages and metadata;
provider adapters own hierarchy navigation. No migration or provider dependency is added.

## Reading one page

`fetchPage(url)` (`src/fetch/page.ts`, exported from `./documents`) reads one page for a source the owner adds by
hand, and nothing else may reach a private address through it.

- **Address.** `http` or `https` only, with no user or password. Every hop resolves its name with
  `dns.lookup({ all: true })`; one non-public address among the answers refuses the link (`isPublicAddress` in
  `src/fetch/addresses.ts`: loopback, private, link-local, CGNAT `100.64/10`, ULA, multicast, unspecified,
  documentation and reserved blocks, and IPv4 carried as mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96` or 6to4
  `2002::/16`). An IP literal is checked as written; the URL parser has already turned decimal, octal and hex forms
  into dotted ones. The connection goes to the checked address: node's own `http(s).request` with a `lookup` that
  answers that address, so a second DNS answer (rebinding) is never used, and TLS still checks the page's own name.
- **Limits.** 50 MiB of body, counted as it streams (and refused at once when `Content-Length` says more), with no
  compression asked for; 30 s for all hops, the body and the reader, which gets the same abort signal; at most 5
  redirects, followed by hand and each checked again. A redirect from `https` to plain `http` is refused
  (`source.url-refused`, `kind: "downgrade"`).
- **Nothing of the owner's is sent.** No cookie is kept or sent, no credential, and the User-Agent is
  `Mozilla/5.0 (compatible; WireCat)`. Errors name the host only, never the address, which may carry a token.
- **Addresses in the answer.** `requestedUrl` is the address as given, and the one a caller stores as the source's
  address. `finalUrl` is where the redirects ended; a redirect may have signed a token into it, so it is never stored
  and its query never logged.
- **Reading.** The registry (`readWithRegistry`) picks the reader by content type and the first bytes. Tests inject
  `lookup` and `transport`; the transport is tested on its own against a local server.

| What happened | Answer |
| --- | --- |
| text extracted | `read: "extracted"`, the text, `extractor`, `truncated` when the reader kept only the first part, `metadata` and `sections` when it gives them |
| an image or a scan (`needs-agent`) | `read: "no-text"`, empty text: saved by its title and subjects |
| extracted but blank | `source.no-text` |
| `unsupported`, `unreadable`, `engine-missing`, `too-large` | `source.unsupported`, `source.unreadable`, `source.engine-missing` (configuration), `source.too-large` |
| scheme, login or address refused | `source.url-refused` |
| a status other than 2xx | `source.url-status`, with `status` |
| more than 5 redirects | `source.url-redirects` |
| 30 s passed | `source.url-timeout` |
| the name does not resolve, the connection fails | `source.url-unreachable` (network) |
| a Docs, Sheets, Slides or Drive address that redirects to `accounts.google.com`, answers 401/403, or answers 200 with Google's sign-in form (a form posting to `accounts.google.com` and a sign-in path, both) | `source.needs-sign-in`, which names `drive documents add <url> --profiles <names\|all>` |

The answer is `{ requestedUrl, finalUrl, status, contentType, bytes, text, extractor, read, truncated }`.

## Meeting read batches

Base owns bounded input, registered-handler preparation and correlated serial execution. Core's
`src/cli/meeting-batch.ts` reuses the pure grammar from the independent meetings module and the
standard envelope/formatter. `src/services/meeting-batch.ts` binds the existing meeting search and
passage operations to one host-selected account. The batch never indexes: like a single search, it
reads the index that a sync, an import and the store's upkeep (`store migrate`, `serve`) maintain. No
provider or shell dispatch is introduced.
