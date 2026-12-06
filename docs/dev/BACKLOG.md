# Backlog

Open work for this cycle only, most important first. Someday work is in [BACKLOG_LATER.md](BACKLOG_LATER.md); the
research behind an item is in [BACKLOG-NOTES.md](BACKLOG-NOTES.md). What developers can build on today and what comes
next is the [roadmap](../roadmap.md).

## Rules

- **An id is permanent** and never reused. Take one with `bin/next-id CORE`: one counter for every worktree on the
  machine, under a lock, and never below the highest number on any branch.
- **One item:** id · priority · title · where the work starts (`path:line`, a plan or a pull request) · details.
  One to three lines; longer analysis goes to [BACKLOG-NOTES.md](BACKLOG-NOTES.md) or a plan beside this page.
- **Priority:** **P1** broken, untrue to users, an install failure or a security problem: done before WireCat is
  advertised · **P2** this cycle · **P3** someday, in [BACKLOG_LATER.md](BACKLOG_LATER.md).
- **Mark:** none — not started · 🚧 `<branch>` — taken · 🟡 — half done, the rest named · ⏸️ — deferred by the owner ·
  🚩 — waits on an owner decision.
- **Claim before code:** put `🚧 <branch>` on the line in the first push of the branch.
- **Close in the pull request that ships the work:** delete the line (and its note). The changelog keeps history.

## Launch blockers (P1)

None open.

## Next (P2)

- **CORE-75** · P2 · A re-import that renames an identity never undoes the name-rule merge the old name made, and the
  person keeps the name it got at creation. Seen on a benchmark Slack export that named three colleagues after the
  owner: after the corrected export, two still sat on a "Jackie Drummond" person by `same-name-namesakes`. Undo a
  rule-made name merge whose name no longer fits (needs its own review: the owner's 2026-12-03 ruling on namesakes).
  Today's fix is `account remove --delete-data`, then import again. `src/store/sqlite/person-match-scan.ts`
  (`scanMatches`).
- **CORE-68** · P2 · 🟡 `meetings passage --format text|markdown` prints the reader's `content` with no untrusted
  marks in a scheduled agent's run. cli-core has `passageForRun` (`src/cli/meeting-passage-text.ts`); left: zoom-cli
  prints it from the command's `output` (`src/store-commands.ts:131`, `buffer(result.content)`) after a release.
- **CORE-67** · P2 · `src/cli/messenger/serve-relay.test.ts` failed once in a full run and passed alone (DEBT-360).
  A lock path too long for a socket puts the relay socket under the temporary folder or `/tmp`, named by a hash of
  the path (`src/background/relay.ts:69`), so parallel sessions may clash there; not verified.
- **CORE-70** · P2 · gcal-cli and zoom-cli pass no `signal` to `addMeetingCommands`, so `meetings list` and `show`
  still answer from the store when the run is stopped mid-read. Pass `signal` in the deps after a release
  (gcal `src/commands/meetings.ts` `depsOf`, zoom `src/program-bindings.ts:289`). `src/meetings/read-through.ts`.
- **CORE-55** · P2 · Move gcal-cli and drive-cli onto `@wirecat/cli-core`: their own `googleError` and page
  loops (gcal `src/errors.ts`, `src/calendar-source.ts` `allPages`) become imports, after a release carries it.
  gcal keeps its own Calendar-only `forbiddenForNonOrganizer` → `event.organizer-only` mapping and its reason
  registration before calling `googleError`, which maps that reason to the generic 403 `access.denied`. `src/google/`.
  The request transport is not shared either: gcal (`src/google-api.ts`, Meet reuses it) and drive
  (`src/google-api.ts`) each have one; cli-core has none, so there is no third copy.
- **CORE-56** · P2 · A Drive document's own answer (drive's `documents show`, built in drive-cli from the `document`
  entity) does not name its meeting yet; `search all` hits do (`meeting`). Add an optional `meeting` ref to the
  entity, read through `store.meetings.documentMeetings`. `src/entities/document.ts`.
- **CORE-57** · P2 · A `search all` document hit linked to two meetings is given one owner before the scope check:
  when that owner's account was not read, no `meeting` ref is named even if the other meeting's account was. Choose
  among the meetings of the accounts read. `src/services/search-all.ts` (`withMeetingDocuments`),
  `src/store/sqlite/meeting-documents.ts` (`documentMeetings`).
- **CORE-58** · P2 · `meetings show` resolves a meeting's Drive file to a document of any Drive account, whatever its
  scope. It shows only ids (`document:<id>`, the Drive file id), never the text; decide whether a meeting of one
  scope may name a document of another. `src/store/sqlite/meeting-documents.ts` (`meetingDocumentsOf`).
- **CORE-59** · P2 · A meeting's `attached` link keeps pointing at a deleted document when Drive later stores the same
  file as a new document: only a link with no document is resolved again (`linkAttached`), so `meetings show` says
  `null`. Re-resolve links whose document is deleted. `src/store/sqlite/files.ts` (`linkAttached`).
- **CORE-61** · P2 · A shared Google sign-in module in `./google` (`accountEmail`, `session start`/`status`/`end`):
  gcal, drive and meet each copy ~450 lines of it. `src/google/`.
- **CORE-52** · P2 · Tasks from an external task tool, Todoist first (owner, 2026-11-09: soon, not now). Import
  the owner's tasks into the store with `external_id` and `source_url` (`src/entities/task.ts:40`), so the morning
  digest and Desktop show them with their due dates. One-way read first; writing back is a later decision.
- **CORE-48** · P2 · When a command can delete a phone account's calls calendar, a phone import must not bring it
  back (owner wins); add the refusal then. `src/store/sqlite/record-projectors-phone.ts` (`callsCalendar`), #2661.
- **CORE-49** · P2 · The `crm` lane's `hasMore` is false past 500 matches: `searchAll` reads at most 500 deals and
  leads, so a page deeper than that says nothing follows. Read `offset + limit + 1`, as the `business` lane does.
  `src/services/search-all.ts` (crm branch), `src/store/sqlite/deals.ts` (`find`).
- **CORE-51** · P2 · The `business` lane of `search all` reads every row, so its time grows with the store's size,
  not with the hits: about 250–330 ms per call at 300k records. Add an index or FTS over business titles.
  `src/services/search-all-business.ts` (`searchBusiness`) ·
  [measured](https://github.com/WireCatLabs/cli-testing/tree/main/performance/search/business-lane).
- **CORE-50** · P2 · `deals.find` matches a word inside another ("get" finds "Widget"); match at a word start, as the
  `business` lane does (`startsAWord`, `src/store/sqlite/business-search.ts`). `src/store/sqlite/deals.ts` (`find`).
- **CORE-42** · P2 · Take cli-base ≥ 0.66.1 so a bare number counts as a word of a `--discover` question: today any
  number ("after 21 days") sends the question to strict search, which usually finds nothing (cli-base#409). Moves the
  `@wirecat/cli-base` peer range to 0.66, so the tools built on Core move with it. `src/services/messages-discovery.ts`.

- **CORE-36** · P2 · 🚧 `fix/shared-contract-audit` Enforce shared command contracts by default; exact, reasoned overrides only. Export actual schemas/reasons for complete cross-CLI audits.

- **CORE-40** · P2 · 🚩 Start a command without loading every command: `./cli` still loads ~880 files (~400 ms) for
  any command but a bare `--version`, and no single cut frees more than 119 of them. Owner chooses: lazy action bodies
  in waves, or a per-tool bundle. [Evidence and the two options](BACKLOG-NOTES.md#core-40).
- **CORE-53** · P2 · 🚩 One shared AI model setting (Anthropic, OpenAI or compatible through a base URL, Ollama
  beta) that every CLI and Desktop read, and that can replace the agent where a model can do the job. `models ai`
  and image reading are built; the `ai-model` reader, enrichment and tg/max are open:
  [plans/2026-11-09-ai-model-setting.md](plans/2026-11-09-ai-model-setting.md).
- **CORE-71** · P2 · 🚩 Bots as their own entity beside people and organizations, and two answers on each (how it
  reached the owner, whether the owner knows them) instead of one kind, so service mail and newsletters leave
  Strangers and merge review (#3314). Draft plan
  waits for review: [plans/2026-11-24-contact-kinds.md](plans/2026-11-24-contact-kinds.md).
- **CORE-3** · P2 · A smaller install: a fresh `npm i @wirecat/cli-core` is 238 MB. Plan approved 2026-11-26, with a
  hard condition that a first-use install never breaks a command; Anthropic over `fetch` and readers on first use
  are in; source maps first:
  [plans/2026-10-18-install-size.md](plans/2026-10-18-install-size.md#owners-decision-2026-11-26).
- **CORE-74** · P2 · Debt: the user install grew from 50.9 MB (3.4.1, 2026-11-29) to 52.0 MB (3.14.3) and hit
  the 52 MB ceiling in `scripts/install-size.json`. All of it is `@wirecat/cli-core` itself, no dependency grew: the
  main bundle +0.82 MB, `dist/bundle/testing.js` +0.15 MB, `CHANGELOG.md` +0.12 MB (du on one machine; CI reads less).
  #3754 takes the changelog out; the bundle keeps growing about 0.1 MB a day. CORE-3 has the plan.
- **CORE-4** · P2 · 🟡 🚧 `fix/standards-vocabulary-paths` The audited personal-account result entities,
  examples and list queries are merged. Canonical command paths and removal of compatibility spellings ship in
  #1837 (owner, 2026-10-24); every CLI adopts them in the same-day cli-core raise. New bot query/schema gaps are separate
  from the original personal-account audit. [Notes](BACKLOG-NOTES.md#core-4).
- **CORE-5** · P2 · Let a new source join without editing this package. The provider registry lets a CLI register its
  provider, and documents are done: any entry of kind `documents` gets documents accounts
  ([DOCUMENTS.md](DOCUMENTS.md#bind-a-provider)). Not checked yet: what a new messages, meetings or calendar source
  still needs edited here (the Slack and Calendar CLIs). No separate SDK: cli-core is the shared base (owner,
  2026-10-23; questioned again as NEED-2153). Plan first. Data with no CLI of its own may come in through `ingest` and
  the records envelope (#2439) instead.
- **CORE-6** · P2 · 🟡 Search start-up measured: model open 1.44 s, empty-store reopen 8.4 ms, bare Node 31.7 ms
  (medians). Next compare one-shot CLI and long-lived MCP on the same synthetic corpus before optimizing.
  [Runner and limits](https://github.com/WireCatLabs/cli-testing/tree/main/performance/search/startup) · [notes](BACKLOG-NOTES.md#core-6).
- **CORE-7** · P2 · 🟡 One `--source` for every search: left are document-only selection, provider and kind coverage in
  answers, and memo's work item 5. [source-everywhere-plan.md](source-everywhere-plan.md).
- **CORE-8** · P2 · Typo-tolerant search by default (approved option B); waits on plain search covering transcripts,
  file names and file text. [typo-search-default-plan.md](typo-search-default-plan.md) ·
  [notes](BACKLOG-NOTES.md#core-8).
- **CORE-9** · P2 · Generated tags for notes, documents and messages (approved, not built: `taggings` has no status
  column, `src/store/sqlite/schema.ts:1689`). [generated-tags-plan.md](generated-tags-plan.md) ·
  [notes](BACKLOG-NOTES.md#core-9).
- **CORE-10** · P2 · 🚧 `feat/reviewed-tag-apply` Reviewed tag consolidation (draft #1577, store version 30 reserved in
  [COORDINATION.md](COORDINATION.md#store-migrations)). Foundation: [TAG-CONSOLIDATION.md](TAG-CONSOLIDATION.md).
- **CORE-11** · P2 · 🚧 `feat/transcript-index` Voice-note transcripts searchable in any word form (#1761, store
  version 29).
- **CORE-12** · P2 · 🚧 `feat/media-archive` Verified media archives and daily timers (draft #1758).
- **CORE-33** · P2 · `stats messages counters refresh` becomes `stats messages counters sync`: `refresh` is the
  word the vocabulary rules out. tg, max and wa. After #1837.
