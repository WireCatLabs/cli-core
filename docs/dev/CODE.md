# Code

**Status: the tables (store version 83, G4-1), the port and source kit, `store.code` and `syncCode` with its contract
are built (G4-3); search by words, the `code` lane of `search all`, `code:` refs, the `search`/`show` command kit and
the lists of changes, revisions and releases with their query fields are built (part of G4-5); meaning search, the
other query fields, the other reads and mentions are design; [writes](#writes) to a change's conversation, review
threads, status, labels and assignees are built.** Each part's implementation notes below say what was
built and where it departs from this page:
[G4-1](#implementation-notes-g4-1), [port and kit](#implementation-notes-port-and-kit),
[store writer](#implementation-notes-store-writer-and-reads), [sync engine](#implementation-notes-sync-engine),
[search by words](#implementation-notes-search-by-words), [lists](#implementation-notes-lists). It
settles the provider-neutral code domain that a code-host CLI (github-cli first, then GitLab, Gerrit, Mercurial,
Subversion, Perforce) writes an adapter for: the tables, the indexes, search, the port, the sync engine, the contract
kit and the commit graph. It answers gap items G4, G14 and the cli-core part of G5 of the [GitHub CLI
plan](https://github.com/WireCatLabs/cli-private/blob/main/plans/2026-12-01-github-cli/plan.md) (sections 5.1–5.4, 6.2,
7 and 10). The [owner's ruling
NEED-2953](https://github.com/WireCatLabs/cli-private/blob/main/plans/2026-12-01-github-cli/plan.md#13-owners-decisions)
is fixed: code is its own domain, never tracker kinds.

Code references are `path:line` at cli-core `5c8c0fdf7` (3.8.1), always with the symbol's name, since lines move;
cli-base references are at `69f6243`. Costs quoted on this page come from an independent review's synthetic store
(290,000 revisions, 1.87 million revision-file rows, SQLite 3.53.3, 2026-12-01); they move to cli-testing under
`performance/code/` with their scripts before the schema PR, and are not repeated as facts until then.

## The domain

A repository holds revisions, refs, changes and releases. A change has its files, its revisions, reviews and
comments. The store uses these neutral nouns, so a GitLab merge request and a Gerrit change land in the same rows as a
GitHub pull request; each CLI keeps its service's own words in its commands (`pulls` in gthb).

| Store noun | GitHub | GitLab | Gerrit | Mercurial | Subversion | Perforce |
|---|---|---|---|---|---|---|
| repository | repository | project | project | repository | repository | depot or stream |
| revision | commit | commit | patch set's commit | changeset | revision (a number) | submitted changelist |
| ref | branch, tag | branch, tag | branch | bookmark, branch head, tag | branch or tag path | stream, label |
| change | pull request | merge request | change | — | — | Swarm review |
| review | review | review, approval | change message (votes inside) | — | — | Swarm vote |
| comment | conversation, review, commit comment | note | comment | — | — | comment |
| release | release | release | — | tag | — | label |

Only GitHub's column is checked, against GitHub's REST docs, by the plan's research. Every other column is a hedge,
corrected by a review against the vendors' docs but not checked here; each is checked again when that provider's CLI
is built ([Other providers](#other-providers)).

**What is never stored**: file contents, trees, diffs, `patch`, `diff_hunk` (NEED-2954), binaries and attachments.
The adapter drops them before the store; `codeSourceContract` fails a record that carries one. Stored: the text
people write (messages, bodies, reviews, comments, release notes) and metadata (who, when, which paths, how many
lines).

**Tasks stay in the tracker.** Issues, their comments, labels and milestones are `tracker_items`
([TRACKER.md](TRACKER.md)). The code domain meets them only through typed relations and mentions, the way a contact
meets a person: linked, never merged. A tracker container row for a GitHub repository holds a name and nothing else.

## Tables

Conventions are the store's ([schema.md](../storage/schema.md#conventions)) and WC-DATA's
([data-model.md](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/data-model.md)): `id INTEGER
PRIMARY KEY AUTOINCREMENT`, epoch-millisecond integers, booleans as 0/1 adjectives, the provider's id in
`external_id` unique with `account_id` (or with its container), a second provider id in a named column, `status` for
a state, the provider's times as `external_created_at`/`external_updated_at`, `seen_at` for the last sync that
returned the row, `deleted_at` only for "gone at the source", polymorphic pairs as `<name>_type`/`<name>_id` with
singular table names, every foreign key and pair indexed by an index that leads with it, `metadata` JSON only for what
is never filtered. The tracker's `source_created_at` and `synced_at` are its old names and are not copied (WC-DATA-4).

Every record a provider names (repository, identity, ref, revision, change, review, comment, release, relation)
carries `account_id`, so one profile's deletion pass and purge never touch another's rows (plan 4: the account is host
+ user + resource owner). **Child lists do not**: `code_ref_heads`, `code_revision_parents`, `code_revision_files`,
`code_change_files` and `code_change_revisions` have no `account_id`, `external_id` or `deleted_at`. They have no
identity at the provider, they reach the account through their parent, and the account purge deletes them through it
([The store](#the-store)). A child list is the parent's current list as last read **in full**. A revision's parents
come in one response and are written once with it. A revision's files come from the clone in one read, or from the
provider's `files` over pages: those pages only append (a revision's files never change), and `files_status` is set
on the last one, so a stop between pages leaves `files_status = 'none'` and the task goes on. A list read over several pages (a
change's files and revisions) is kept until the read is complete: each page upserts its rows with the part's start
time in `read_at`, and the last page removes the rows with an older `read_at`, so a stop between pages leaves the
old list plus what was read, never less than before. An empty list (`[]`) clears it; an absent one (`undefined`, as
a read the sign-in could not make) never does. Replacing a child list is the store's existing practice for lists
without their own identity (`email_recipients` in `src/store/sqlite/emails.ts:615`, `chat_members` in
`src/store/sqlite/chats.ts:337`). This departs from plan 4 and 5.1, which put `account_id` and `deleted_at` on every
row ([Review answers](#review-answers)).

`provider` is on the repository only: every other row reaches it through `repository_id`. Every table is an ordinary
rowid table, modelled in Drizzle (`src/store/sqlite/schema.ts`) as the others are; only the word and trigram indexes
are hand-written SQL, as the tracker's are.

### Repositories, identities, refs

```sql
CREATE TABLE code_repositories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  provider TEXT NOT NULL,                 -- github, gitlab, gerrit, hg, svn, p4: the registry name
  external_id TEXT NOT NULL,              -- GitHub: the REST numeric id, as text
  node_id TEXT,                           -- GitHub's GraphQL id; the second provider id (WC-DATA-3)
  host TEXT NOT NULL,                     -- github.com, a GitHub Enterprise or GitLab host
  full_name TEXT NOT NULL,                -- org/app, a GitLab group/subgroup/project path, as the provider names it now
  full_name_folded TEXT NOT NULL,
  vcs TEXT NOT NULL,                      -- git, hg, svn, p4
  default_ref TEXT,                       -- refs/heads/main; a Subversion trunk path
  visibility TEXT,                        -- public, private, internal
  archived INTEGER NOT NULL DEFAULT 0,
  fork_of_external_id TEXT,
  description TEXT,
  normalized_text TEXT NOT NULL,          -- full name and description, for the word index
  language TEXT,
  license TEXT,
  url TEXT,
  external_created_at INTEGER,
  external_updated_at INTEGER,
  pushed_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',  -- active, inaccessible, out-of-scope
  status_changed_at INTEGER,
  backfill_from INTEGER,                  -- the oldest commit time the revisions walk reaches (--since-time)
  backfill_done_at INTEGER,               -- when no parent above backfill_from was left to read; then generations
  clone_head_external_id TEXT,            -- the linked clone's newest revision, as last read (plan 6.4)
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)), -- topics, the clone's path, provider extras
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, external_id)
);
CREATE INDEX code_repositories_by_name ON code_repositories (account_id, full_name_folded);

CREATE TABLE code_identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  external_id TEXT NOT NULL,              -- the provider's user or team id; email:<address> or name:<name> for a signature
  kind TEXT NOT NULL,                     -- user, bot, team, signature
  login TEXT,                             -- a team's slug
  login_folded TEXT,
  name TEXT,
  email TEXT,                             -- lower case; a signature's address, or the public one the provider gives
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, external_id)
);
CREATE INDEX code_identities_by_login ON code_identities (account_id, login_folded);
CREATE INDEX code_identities_by_email ON code_identities (email) WHERE email IS NOT NULL;

CREATE TABLE code_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  external_id TEXT NOT NULL,              -- refs/heads/main, refs/tags/v2.4, a branch path, a stream, hg branch:<name>:<head>
  kind TEXT NOT NULL,                     -- branch, tag, bookmark, stream, label
  name TEXT NOT NULL,                     -- main, v2.4
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,                     -- the ref is gone at the source; its head history stays
  UNIQUE (repository_id, external_id)
);
CREATE INDEX code_refs_by_account ON code_refs (account_id);

CREATE TABLE code_ref_heads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref_id INTEGER NOT NULL REFERENCES code_refs(id),
  revision_external_id TEXT NOT NULL,
  revision_id INTEGER REFERENCES code_revisions(id), -- null while that revision is not stored
  observed_at INTEGER NOT NULL,           -- when a sync first saw this head; the provider has no such time
  ended_at INTEGER,                       -- when a sync saw the ref move on, or gone; null: the current head
  forced INTEGER,                         -- 1: the next head does not descend from this one; null: unknown
  created_at INTEGER NOT NULL
);
CREATE INDEX code_ref_heads_by_ref ON code_ref_heads (ref_id, observed_at DESC);
CREATE UNIQUE INDEX code_ref_heads_current ON code_ref_heads (ref_id) WHERE ended_at IS NULL;
CREATE INDEX code_ref_heads_by_revision ON code_ref_heads (revision_id);
CREATE INDEX code_ref_heads_unresolved ON code_ref_heads (revision_external_id) WHERE revision_id IS NULL;
```

- **The head is the open history row**, never a column on the ref: one fact in one place.
  `code_ref_heads_current` finds it and keeps it single.
- **External ids.** GitHub's REST `id` is the `external_id` and `node_id` gets its own column. The REST id is what the
  REST-first sync reads on every row (plan 7), and GitHub has changed its GraphQL id format before (legacy to "next"
  global ids), so a node id is the less stable key. Hedge: from the plan's research, not re-checked here (open
  question 2).
- **Removal states.** `deleted_at` is set only when the provider says the repository is gone, which GitHub does not:
  a deleted and a no-longer-visible private repository both answer 404. So only the repository's own read sets
  `status`: a 404 or 403 there makes it `inaccessible`, `repos remove` makes it `out-of-scope`, and neither marks a
  child row. A 403 on one stream (a token without pull-request access, a secondary rate limit) is a gap of that
  stream, never a repository status. Reads join the repository and keep `status = 'active'` unless asked otherwise
  (`status` shows the others), and so do the word indexes, `nearest` and the code lane. A repository listed again is
  `active` again, with nothing to restore (WC-DATA-7).
- **A rename or transfer** keeps the row: the REST id stays, `full_name` changes. `owner/repo` is a lookup form only.

### Revisions and the graph

```sql
CREATE TABLE code_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  external_id TEXT NOT NULL,              -- the full sha, lower case; an svn number or a p4 changelist, as text
  author_identity_id INTEGER REFERENCES code_identities(id),
  author_name TEXT,                       -- name and e-mail as written in the revision: provenance
  author_email TEXT,
  authored_at INTEGER,
  committer_identity_id INTEGER REFERENCES code_identities(id),
  committer_name TEXT,
  committer_email TEXT,
  committed_at INTEGER NOT NULL,
  title TEXT NOT NULL,                    -- the message's first line
  title_folded TEXT NOT NULL,
  body TEXT,                              -- the rest of the message
  normalized_text TEXT NOT NULL,
  additions INTEGER,
  deletions INTEGER,
  files_count INTEGER,
  files_status TEXT NOT NULL DEFAULT 'none', -- none, complete, truncated (the provider's cap)
  files_source TEXT,                      -- clone, provider
  generation INTEGER,                     -- corrected commit date (The commit graph); null: not computed yet
  agent TEXT,                             -- claude-code, codex, copilot, devin, cursor, other-bot; null: unknown
  agent_model TEXT,
  agent_evidence TEXT CHECK (agent_evidence IS NULL OR json_valid(agent_evidence)),
  unreachable_at INTEGER,                 -- no live ref reaches it (force-push, a deleted branch, hg evolve)
  files_queued INTEGER NOT NULL DEFAULT 0, -- 1: its file stats wait in code_sync_queue (no clone)
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)), -- trailers, signature state
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (repository_id, external_id)
);
CREATE INDEX code_revisions_by_account ON code_revisions (account_id);
CREATE INDEX code_revisions_by_time ON code_revisions (repository_id, committed_at DESC);
CREATE INDEX code_revisions_by_author ON code_revisions (author_identity_id, committed_at);
CREATE INDEX code_revisions_by_committer ON code_revisions (committer_identity_id);
CREATE INDEX code_revisions_by_agent ON code_revisions (account_id, agent, committed_at) WHERE agent IS NOT NULL;

CREATE TABLE code_revision_parents (
  revision_id INTEGER NOT NULL REFERENCES code_revisions(id),  -- the child
  position INTEGER NOT NULL,              -- 0 the first parent
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  parent_external_id TEXT NOT NULL,
  parent_id INTEGER REFERENCES code_revisions(id),             -- null until the parent is stored
  boundary_at INTEGER,                    -- a walk from this parent found nothing to read: below the floor, or gone
  PRIMARY KEY (revision_id, position)
);
CREATE INDEX code_revision_parents_by_parent ON code_revision_parents (parent_id);
CREATE INDEX code_revision_parents_by_sha ON code_revision_parents (repository_id, parent_external_id);
CREATE INDEX code_revision_parents_unresolved ON code_revision_parents (repository_id)
  WHERE parent_id IS NULL AND boundary_at IS NULL;

CREATE TABLE code_revision_files (
  revision_id INTEGER NOT NULL REFERENCES code_revisions(id),
  position INTEGER NOT NULL,
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id), -- copied, for the path index
  path TEXT NOT NULL,
  old_path TEXT,                          -- a rename's or copy's source
  status TEXT NOT NULL,                   -- added, modified, removed, renamed, copied, changed
  additions INTEGER,
  deletions INTEGER,
  committed_at INTEGER NOT NULL,          -- copied from the revision
  author_identity_id INTEGER REFERENCES code_identities(id), -- copied from the revision
  PRIMARY KEY (revision_id, position)
);
CREATE INDEX code_revision_files_by_path
  ON code_revision_files (repository_id, path, committed_at DESC, author_identity_id, revision_id);
CREATE INDEX code_revision_files_by_author ON code_revision_files (author_identity_id);
```

- `committed_at` and `author_identity_id` are copied onto each file row, and `revision_id` ends the path index, so
  Q1, Q7 and Q19 are answered from the path index alone (a covering index); Q14, which has no path, reads revisions by
  time and their file rows by key (its row in the Q table). A git
  revision never changes, but a Subversion revision property (`svn:date`, `svn:author`, `svn:log`) and Perforce's
  `p4 change -f` can edit one after the fact (hedge), so a save that changes a revision's time or author rewrites its
  file rows' copies in the same transaction; an identity merge (open question 4) does the same.
- No `account_id` on file rows and no index that leads with it. Repositories are chosen one by one (`repos add`), so
  an account holds few; a query without `repo:` runs the same index once per live repository (`repository_id IN (…)`).
  One index instead of two on the biggest table.
- A revision that two repositories hold (a fork) is two rows, one per repository: a sha is unique only inside its
  repository (WC-DATA-3's container rule).

### Changes and reviews

```sql
CREATE TABLE code_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  external_id TEXT NOT NULL,              -- GitHub: the pull request's REST id
  node_id TEXT,
  number INTEGER NOT NULL,                -- #431; GitLab's !n; Gerrit's change number
  title TEXT NOT NULL,
  title_folded TEXT NOT NULL,
  body TEXT,
  normalized_text TEXT NOT NULL,
  status TEXT NOT NULL,                   -- open, closed, merged
  draft INTEGER NOT NULL DEFAULT 0,
  merge_method TEXT,                      -- merge, squash, rebase: inferred (below), never read; null: not known yet
  review_decision TEXT,                   -- approved, changes-requested, review-required; null: none given
  author_identity_id INTEGER REFERENCES code_identities(id),
  source_ref TEXT,                        -- the branch it comes from
  source_repository_external_id TEXT,     -- a fork's repository
  source_revision_external_id TEXT,       -- the head revision
  target_ref TEXT,
  target_revision_external_id TEXT,       -- the base revision
  merge_revision_external_id TEXT,        -- the merge commit, the squash commit, or a rebase's last commit
  merged_by_identity_id INTEGER REFERENCES code_identities(id),
  external_created_at INTEGER NOT NULL,
  external_updated_at INTEGER NOT NULL,
  first_review_at INTEGER,
  approved_at INTEGER,
  merged_at INTEGER,
  closed_at INTEGER,
  additions INTEGER,
  deletions INTEGER,
  files_count INTEGER,
  files_status TEXT NOT NULL DEFAULT 'none',     -- none, complete, truncated (GitHub: 3,000 files)
  revisions_count INTEGER,
  revisions_status TEXT NOT NULL DEFAULT 'none', -- none, complete, truncated (GitHub: 250 commits)
  read_at INTEGER,                        -- when its files and revisions were last read in full
  reviews_read_at INTEGER,                -- when its reviews and comments were last read in full
  agent TEXT,
  agent_model TEXT,
  agent_evidence TEXT CHECK (agent_evidence IS NULL OR json_valid(agent_evidence)),
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, external_id),
  UNIQUE (repository_id, number)
);
CREATE INDEX code_changes_by_status ON code_changes (repository_id, status, external_updated_at DESC);
CREATE INDEX code_changes_by_author ON code_changes (author_identity_id, external_created_at);
CREATE INDEX code_changes_by_merger ON code_changes (merged_by_identity_id);
CREATE INDEX code_changes_by_agent ON code_changes (account_id, agent, external_created_at) WHERE agent IS NOT NULL;
CREATE INDEX code_changes_by_merged ON code_changes (account_id, merged_at) WHERE merged_at IS NOT NULL;
CREATE INDEX code_changes_by_merge_revision ON code_changes (repository_id, merge_revision_external_id)
  WHERE merge_revision_external_id IS NOT NULL;

CREATE TABLE code_change_files (
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  path TEXT NOT NULL,
  position INTEGER NOT NULL,
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  old_path TEXT,
  status TEXT NOT NULL,
  additions INTEGER,
  deletions INTEGER,
  read_at INTEGER NOT NULL,               -- the start of the part read that last listed it
  PRIMARY KEY (change_id, path)
);
CREATE INDEX code_change_files_by_path ON code_change_files (repository_id, path);

CREATE TABLE code_change_revisions (
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  revision_external_id TEXT NOT NULL,     -- the revision as the change holds it
  position INTEGER NOT NULL,              -- the change's order of its revisions
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  revision_id INTEGER REFERENCES code_revisions(id),
  landed_external_id TEXT,                -- the revision that carries it on the target (see below)
  landed_by TEXT,                         -- merge, squash, rebase-match
  read_at INTEGER NOT NULL,
  PRIMARY KEY (change_id, revision_external_id)
);
CREATE INDEX code_change_revisions_by_sha ON code_change_revisions (repository_id, revision_external_id);
CREATE INDEX code_change_revisions_by_landed ON code_change_revisions (repository_id, landed_external_id)
  WHERE landed_external_id IS NOT NULL;
CREATE INDEX code_change_revisions_by_revision ON code_change_revisions (revision_id);

CREATE TABLE code_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  external_id TEXT NOT NULL,              -- the provider's id; GitLab's approval: approval:<user id> (it has none)
  author_identity_id INTEGER REFERENCES code_identities(id),
  status TEXT NOT NULL,                   -- approved, changes-requested, commented, dismissed, pending
  body TEXT,
  normalized_text TEXT NOT NULL,
  revision_external_id TEXT,              -- the revision it was given on
  submitted_at INTEGER,
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)), -- votes by label (Gerrit), provider extras
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,                     -- gone from the change's full list: a withdrawn approval too
  UNIQUE (account_id, external_id)
);
CREATE INDEX code_reviews_by_change ON code_reviews (change_id, submitted_at);
CREATE INDEX code_reviews_by_author ON code_reviews (author_identity_id, submitted_at);
```

**Which change brought a revision.** A change has three ways to its revisions, kept apart (plan 5.1):
`code_change_revisions.revision_external_id` lists the revisions the change holds; `merge_revision_external_id` is what
the provider names as landed (a merge commit, a squash commit, or only a rebase's last commit); `landed_external_id`
says per revision what carries it on the target:

- **merge**: the revision itself, `landed_by = 'merge'`.
- **squash**: every revision of the change lands as the one squash commit, `landed_by = 'squash'`.
- **rebase**: GitHub names only the tip. The other rebased revisions get new shas, and in the review's synthetic test
  44 of 43,777 mid-series rebased revisions were reachable from their change by the sha routes (0.1%). A rule walks
  first parents back from the merge revision `revisions_count` steps and pairs each with the change's own revision of
  the same title and author identity, `landed_by = 'rebase-match'`. Two candidates with one title pair neither
  (WC-DATA-6). Measured on synthetic data: 100% found with distinct titles, 80.6% when 30% of titles are generic
  ("fix", "wip"), and no wrong pair in either.

**The merge method is inferred**, since GitHub's pull request object does not seem to carry it (hedge: the reviews
found `PullRequestMergeMethod` only as a mutation input and in auto-merge settings). Once the merge revision and its
parents are stored: two or more parents → `merge`; one parent and `revisions_count = 1` → `squash`, landed as the merge
revision (a one-revision squash or rebase writes a new sha; the two cannot be told apart and land the same); one
parent and more revisions → the first-parent match above, `rebase` when it pairs at least one revision, else `squash`.
Until then `merge_method`
is `NULL` and only `merge_revision_external_id` routes a sha to the change.

A sha from `git log` or `blame` (Q8, Q9) finds its change through any of `code_change_revisions_by_sha`,
`code_change_revisions_by_landed` and `code_changes_by_merge_revision`, in that order. The `*_external_id` columns
keep a revision that is not stored yet (slice 2 syncs changes before slice 3 syncs revisions), and `revision_id` fills
in when it arrives.

### Comments, releases, relations

```sql
CREATE TABLE code_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  kind TEXT NOT NULL,                     -- conversation, line, revision, release: one id space each at the provider
  external_id TEXT NOT NULL,
  commentable_type TEXT NOT NULL,         -- code_change, code_revision, code_release
  commentable_external_id TEXT NOT NULL,  -- the parent's id at the source, kept while it is not stored
  commentable_id INTEGER,                 -- the parent's row; null until it is stored
  review_id INTEGER REFERENCES code_reviews(id), -- a line comment submitted with a review
  thread_external_id TEXT,                -- the thread's first comment, or the provider's thread id
  reply_to_external_id TEXT,
  author_identity_id INTEGER REFERENCES code_identities(id),
  body TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  path TEXT,                              -- a line comment's file; null for a change-level one (Gerrit /PATCHSET_LEVEL)
  side TEXT,                              -- left, right
  line INTEGER,
  start_line INTEGER,
  original_line INTEGER,
  revision_external_id TEXT,
  original_revision_external_id TEXT,
  outdated INTEGER,
  url TEXT,                               -- the comment's own anchor
  external_created_at INTEGER NOT NULL,
  external_updated_at INTEGER,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, kind, external_id)
);
CREATE INDEX code_comments_by_parent ON code_comments (commentable_type, commentable_id, external_created_at);
CREATE INDEX code_comments_unresolved ON code_comments (account_id, commentable_type, commentable_external_id)
  WHERE commentable_id IS NULL;
CREATE INDEX code_comments_by_repository ON code_comments (repository_id, external_created_at);
CREATE INDEX code_comments_by_path ON code_comments (repository_id, path, external_created_at) WHERE path IS NOT NULL;
CREATE INDEX code_comments_by_review ON code_comments (review_id);
CREATE INDEX code_comments_by_author ON code_comments (author_identity_id, external_created_at);

CREATE TABLE code_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  external_id TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  name TEXT,
  body TEXT,                              -- the notes
  normalized_text TEXT NOT NULL,
  target_revision_external_id TEXT,
  author_identity_id INTEGER REFERENCES code_identities(id),
  prerelease INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER,
  external_created_at INTEGER,
  revisions_status TEXT NOT NULL DEFAULT 'none', -- none, graph, listed, truncated: how its revisions are known
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, external_id),
  UNIQUE (repository_id, tag_name)
);
CREATE INDEX code_releases_by_time ON code_releases (repository_id, published_at DESC);
CREATE INDEX code_releases_by_author ON code_releases (author_identity_id);

CREATE TABLE code_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,                     -- closes, duplicate-of, review-requested, contains, reverts, same-user
  from_type TEXT NOT NULL,                -- code_change, code_revision, code_release, code_comment, code_review, code_identity
  from_id INTEGER NOT NULL,
  to_type TEXT NOT NULL,                  -- a code_* table, tracker_item
  target_external_ref TEXT NOT NULL,      -- the target as the source named it (below)
  to_id INTEGER,                          -- null until the target is stored
  method TEXT NOT NULL,                   -- provider (the API said it), trailer, rule:<name>
  confidence REAL NOT NULL,               -- 1 for provider facts; a rule's own score
  author TEXT NOT NULL,                   -- sync, or the owner's or an agent's name for a hand-made one
  evidence TEXT,                          -- why a rule made it: Revert "…", This reverts commit <sha>
  external_created_at INTEGER,
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,                     -- the provider stopped reporting it: a review request withdrawn
  UNIQUE (from_type, from_id, kind, to_type, target_external_ref)
);
CREATE INDEX code_relations_by_account ON code_relations (account_id);
CREATE INDEX code_relations_by_target ON code_relations (to_type, to_id, kind);
CREATE INDEX code_relations_unresolved ON code_relations (account_id, to_type, target_external_ref)
  WHERE to_id IS NULL;
```

- **One comments table, one parent pair, one key per id space.** A comment hangs under the thing it is written on: a
  change (conversation and line comments alike), a revision (commit comments) or a release. GitHub's conversation,
  review and commit comments are three id spaces (hedge), so `kind` is part of the key and of the ref, and a deletion
  pass lists one kind at a time. A review is not a parent: a line comment submitted with a review points at it through
  `review_id`, and the review's own text is the review row. So "every comment of PR #431" is one index search on
  `code_comments_by_parent`. `commentable_external_id` keeps a comment that arrives before its parent, and the pair
  fills in when the parent is saved.
- **Releases are published ones.** A draft release is not stored in v1: it is visible to writers only, and two drafts
  may name one tag, which `UNIQUE (repository_id, tag_name)` would refuse. **Every release's revisions are stored as
  `contains` relations**, one way for all ([The commit graph](#the-commit-graph)): from the graph walk once the
  backfill is done (`revisions_status = 'graph'`), and before that from the provider's compare or the clone
  (`listed`, or `truncated` past the provider's cap). A release saved as `listed` or `truncated` is walked again when
  the backfill completes, and its relations are replaced by the walk's.
- **`target_external_ref`** is the target in a fixed spelling per `to_type`: a code row by `<repository external
  id>/<external id>` (a revision: `<repository external id>/<sha>`; a comment: `<repository external id>/<kind>/<id>`),
  a tracker item by `<provider>/<account external id>/<kind>/<external id>` (the `tracker:` ref without its prefix, as
  G3 settles it), an identity by its `external_id`. A save resolves what it can at once, and every save of a code row
  or a tracker item fills `to_id` on the unresolved relations that name it (`code_relations_unresolved`), as
  `record_relations` does for records ([schema.md](../storage/schema.md#record_relations)).
- **WC-DATA-6.** Every relation says how it was made (`method`, `confidence`, `author`). A rule never replaces a
  hand-made relation, and a rule that finds two candidates makes none. For organizations, a name alone never merges; a name plus an indirect
  signal may (NEED-2964, [business contexts](BUSINESS-CONTEXT.md#one-company-across-sources)).
- **Why not `links` or `record_relations`.** `links` is the owner's graph: `confirmed`, owner-wins rules, and ends that
  are entities (persons, tasks, projects). Code relations are a source's own facts, rewritten by every sync, removed
  by its deletion pass per account and repository, and numerous. `record_relations` points only at `records`.
- **Kinds.** `closes` (change → tracker item: GitHub's `closingIssuesReferences`), `duplicate-of`,
  `review-requested` (change → identity, a user or a team), `contains` (release → revision, every release, as above), `reverts`
  (revision or change → revision or change), `same-user` (code identity → tracker item of kind `user`, see
  [Identities and people](#identities-and-people)). A new kind is one value; the column is open-ended.
- **Reverts by rule.** A revision whose message holds `This reverts commit <sha>` (git's own text) or a change titled
  `Revert "<title>"` whose body names `#<n>` gets a `reverts` relation with `method = 'rule:revert'` and the matched
  text in `evidence`. `reverted:yes` reads it (Q10).

### Sync bookkeeping

```sql
CREATE TABLE code_sync_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,   -- the drain order: oldest first, every repository alike
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  task TEXT NOT NULL,                     -- change, reviews, walk, files
  external_id TEXT NOT NULL,              -- the change, the revision to walk from, the revision whose files to read
  priority INTEGER NOT NULL,              -- 0 change, 1 reviews, 2 walk, 3 files: lower first
  part TEXT,                              -- the part being read: files, revisions, reviews, comments
  page TEXT,                              -- the page of that part to go on from
  part_started_at INTEGER,                -- when the part's first page was read: older rows go at its end
  resets INTEGER NOT NULL DEFAULT 0,      -- times a change's task went back to its first part (at most 3)
  order_at INTEGER,                       -- files tasks: the revision's committed time, drained newest first
  attempts INTEGER NOT NULL DEFAULT 0,    -- failed reads; at 3 the task is given up
  given_up_at INTEGER,                    -- skipped by the drain and named in status until --rescan
  error TEXT,
  queued_at INTEGER NOT NULL,
  UNIQUE (account_id, repository_id, task, external_id)
);
CREATE INDEX code_sync_queue_next ON code_sync_queue (account_id, priority, order_at DESC, id)
  WHERE given_up_at IS NULL;
CREATE INDEX code_sync_queue_by_repository ON code_sync_queue (repository_id);

CREATE TABLE code_mention_pending (
  id INTEGER PRIMARY KEY,                 -- the drain order: oldest first, every source type alike (a derived table)
  source_type TEXT NOT NULL,              -- code_change, code_review, code_comment, code_revision, code_release, tracker_item
  source_id INTEGER NOT NULL,
  UNIQUE (source_type, source_id)
);
```

`code_sync_queue` holds what the sync must still read, one row per task, so a budget stop loses nothing and no list
is rewritten as one JSON value (see [syncCode](#synccodesource-store-account-options)). `code_mention_pending` is the
code texts' own mention queue, filled by triggers on the code tables and on `tracker_items` ([Mentions](#mentions)),
drained by `id`, so a backlog of commit messages does not hold back a tracker issue queued after it began.

## Indexes and the questions they serve

Every index above exists for one or more of the plan's questions. Q15, Q16 and Q18 are answered by tables outside
this domain and need no code index.

| Q | Query, in short | Route |
|---|---|---|
| Q1 | revisions touching `src/auth/` in 3 months | path-first: `code_revision_files_by_path` (path range, time) → revisions by id; time-first when the window is narrow (below) → changes by the three sha routes → `code_relations` from the change |
| Q2 | changes that may have brought in a bug | `code_change_files_by_path` for the paths the issue names; `code_changes_by_merged`; `code_relations_by_target` for later reverts |
| Q3 | agents' work this week | `code_changes_by_agent`, `code_revisions_by_agent` (partial: most rows have no agent) |
| Q4 | search | the word indexes and chunks ([Search](#search)) |
| Q5 | everything about one change | `UNIQUE (repository_id, number)`, `code_reviews_by_change`, `code_comments_by_parent`, the change revisions' key, `code_relations` both ways, `mentions (target_type, target_id)` |
| Q6 | what is in flight for `ENG-214` | `mentions (kind, value)` (exists) |
| Q7 | who knows `src/billing/` | `code_revision_files_by_path`, covering: path range, time, author, grouped by author |
| Q8, Q9 | shas from `git log -L` or `blame` → change | `UNIQUE (repository_id, external_id)` (prefix range), then `code_change_revisions_by_sha`, `_by_landed`, `code_changes_by_merge_revision` |
| Q10 | agent changes reverted within 7 days | `code_changes_by_agent` → `code_relations_by_target` kind `reverts` |
| Q11 | review latency and cycle time | `code_changes_by_merged`; the times are columns of the row |
| Q12 | open changes waiting for my review | `code_relations_by_target` (`to_type = 'code_identity'`, kind `review-requested`; me and my teams) → changes by id, `status = 'open'` |
| Q13 | what went into a release | `UNIQUE (repository_id, tag_name)` → `code_relations` with `from_type`, `from_id`, `kind = 'contains'` (written once per release, [The commit graph](#the-commit-graph)) → the three sha routes → `closes` |
| Q14 | hot files | `code_revisions_by_time` → file rows by their key; `code_comments_by_repository` (time) for review comments; `title_folded` for `fix:` |
| Q15 | what a repository is | `code_repositories_by_name`; the README is a document |
| Q16 | why an issue was closed | tracker rows; the closing change by `code_relations_by_target` (`to_type = 'tracker_item'`) |
| Q17 | who proposed this in review | `code_comment_words` hits joined by `id IN (…)`, then Q5 |
| Q18 | the board | tracker rows; a card's change by `UNIQUE (account_id, external_id)` |
| Q19 | which commit changed the setup docs | `code_revision_files_by_path` with `path = 'README.md'` |

**A path is a range.** `path:src/auth/` reads `path >= 'src/auth/' AND path < 'src/auth0'` (the last character plus
one), which the index serves as one range. A `GLOB` prefix would use the index too (`query-filter.ts` builds its
prefixes so), but a path may hold `*`, `?` or `[`, which a pattern must escape and a range never needs.
`path:src/auth` without a slash means the file and the folder: two selects joined by `UNION ALL`, one `path =
'src/auth'`, one the folder's range. With `OR` SQLite read the whole repository's part of the index in one plan the
review measured (87 ms against 11.5 ms). Paths compare as bytes (`BINARY`), as git stores them. A pattern with `*`
inside is a later step.

**Path first or time first.** After a range on `path`, `committed_at` only filters: "`src/` in the last week" would
read the folder's whole history. So the store counts the window's revisions on `code_revisions_by_time` with a limit
(2,000) and, when the window is under it, reads time-first: revisions in the window, then their file rows by key, the
path range as a filter. The review measured 0.6 ms time-first against 16.6 ms path-first on a hot folder and a narrow
window. No third index on the biggest table.

**A revision prefix is a range too**, for hex ids only (`vcs` git or hg): input is folded to lower case, and
`a1b2c3d` reads `external_id >= 'a1b2c3d' AND external_id < 'a1b2c3e'` on `UNIQUE (repository_id, external_id)`. Two
matches are refused with both as `candidates`; a prefix shorter than 7 characters is refused. A numeric id
(Subversion, Perforce) matches exactly, never as a prefix.

**Word hits join by id.** A word index's hits join their table by `id IN (SELECT rowid FROM code_comment_words WHERE
…)`, never by a plain join the planner may turn around to scan the table first. A filter on an indexed column beside
it is written with a unary `+` so the planner cannot pick that column's index over the hits:

```sql
SELECT c.id FROM code_comments c
WHERE c.id IN (SELECT rowid FROM code_comment_words WHERE code_comment_words MATCH :words)
  AND +c.commentable_type = 'code_change' AND c.deleted_at IS NULL
```

Without the `+`, SQLite used `code_comments_by_parent (commentable_type=?)` and read every change comment (Q17:
4.6 ms against 1.5 ms in the second review's test; 15.2 ms with a plain join in the first).

### The index contract tests

`src/store/code-indexes.test.ts` holds one case per question. The SQL of every `store.code` read is built by exported
pure functions in `src/store/sqlite/code-queries.ts`, as `withQuerySelection` builds a selection's
(`src/store/query-selection.test.ts:145`), so the test plans the exact text the store runs.

- **A synthetic store**, seeded once per file by `seedCodeStore(context, shape)` from a fixed seed, in the test
  sandbox ([TESTING.md](TESTING.md)), never the owner's store (WC-STORE-14): two accounts, three repositories, 5,000
  revisions with a hot folder that holds a third of all file rows, merges, squashes and rebases, 400 changes, their
  reviews, comments, relations and releases. The rows are made up from scratch.
- **Each case asserts the answer and the plan's key columns**: the rows the question must return (Q2 asserts its
  order), and the `SEARCH` line of each table with the columns it must use, as
  `src/store/reported-relations.test.ts:160-185` matches `(kind=? AND from_type=? AND from_id=?`. "No `SCAN`" alone
  is not enough: `SEARCH … (from_type=?)` or `(commentable_type=?)` reads nearly the whole table and still says
  `SEARCH`. Q1 and Q7 run with and without `repo:`, Q1 also time-first, and `path:` without a slash checks the
  `UNION ALL` form.
- **Plans, not cost.** A 5,000-revision seed checks plans; what a plan costs at scale is measured in cli-testing on a
  store the size of the review's (`performance/code/indexes/`), never in the suite (WC-TEST-20).

## Search

**Word indexes, one per corpus.** Each text table gets a contentless word index over its `normalized_text`, rowid =
the row's id, the shape of `tracker_item_words` (`scripts/schema/tracker.mjs:31`): `code_change_words`,
`code_review_words`, `code_comment_words`, `code_revision_words`, `code_release_words`, `code_repository_words`, each
with its `_vocab`; and a trigram index over change titles and repository names (`code_change_titles_fts`,
`code_repository_names_fts`), as `tracker_item_titles_fts`. The schema's rule is one index per corpus; here each
table is a corpus. One index shared by the six tables would need one rowid space, and its 2,000-candidate cap would
fill with commit messages, which outnumber changes by tens to one. Six indexes give each kind its own candidates.

**Ranking across them.** `store.code.find` matches words as `store.tracker.find` does (`src/search/word-match.ts`;
same stems, prefix rule, `exact`, `capped`, `anyWord`) in each index, each list in its own index's order. Scores of two
indexes are never compared: the lists are merged by reciprocal rank, every kind with the same weight, as `oneList`
merges lanes (`src/services/search-all-rank.ts:78`). A query with `is:` reads only that kind's index. Hits of a
repository whose `status` is not `active`, and deleted rows, are dropped in the join.

**Chunks** (`chunks.chunkable_type`): `code_change` (title and body), `code_review` (body after its change's
`#<number> <title>`), `code_comment` (body after its parent's title, and the path for a line comment), `code_revision`
(the message, **only when it has a body** beyond its first line), `code_release` (name and notes). Repositories have
none: the README is a document. Revisions with a title only are found by their words; in the review's store revision
vectors were 62% of all vector bytes (about 714 MB at 384 dimensions), most of them one-line messages. As for tracker
comments, a text shorter than `SHORTEST_EMBEDDED_COMMENT` (`src/store/sqlite/tracker-chunks.ts:22`) has no chunk, and
only the embedded text has the parent in front. The chunk writer follows `trackerChunkWriter`
(`src/store/sqlite/tracker-chunks.ts:83`). Embedding runs local only, newest first, within the run's existing cap.

### The code lane in `search all`

A new resource `code` in `RESOURCES_SEARCHED` (`src/services/search-all.ts:73`) and a new kind `code` in `KINDS`
(`src/domain/providers.ts:6`). The lane reads every account whose provider entry holds `code` (`holdsKind`,
`src/domain/providers.ts:337`), so github-cli's entry (G9) must say `kinds: ["tracker", "documents", "code"]`; that is
one line in G9's PR, written by its owner.

- **Ranking** is the tracker lane's (`trackerLane`, `src/services/search-all-tracker.ts:85`): words as above, and
  meaning through `store.code.nearest` when the query allows it, fused by reciprocal rank (`fusedLane`,
  `src/services/search-all-rank.ts:47`). The fused list joins the other lanes in `oneList`, so an issue and the change
  that closes it can sit side by side. The lane answers `code: { by, meaningSkipped? }`. `nearest` reads only chunks
  of live rows of `active` repositories.
- **Folding**: with `globalItemIds: true`, two profiles' copies of one change fold into one hit, as issues do. The
  flag is per provider and a GitHub Enterprise host numbers its own ids, so the fold key carries the host:
  `[provider, host, type, repository external id, external id]`. `oneHitPerItem`
  (`src/services/search-all-tracker.ts:40`) is private today; it moves to `search-all-rank.ts` and both lanes call it.
- **Hit kinds**: `change`, `review`, `code_comment`, `revision`, `release`. A change is titled `org/app#431 <title>`,
  a revision `org/app@a1b2c3d <title>`. Title and excerpt are untrusted.
- **Refs** are `code:<provider>/<account>/<type>/<repository>/<id>`, each part URL-encoded as `chat:` does
  (`encoded`, `src/domain/references.ts:83`). `type` is `repository`, `revision`, `ref`, `change`, `review`,
  `release`, or a comment's kind with `-comment` (`conversation-comment`, `line-comment`, `revision-comment`,
  `release-comment`), so each type names one id space and the id is always the row's own `external_id`.
  `repository` is the repository's `external_id`; a repository's own ref has four parts. The repository part is always
  there because a sha means nothing without it. The kind is one row in `REF_KINDS` (`src/domain/references.ts:120`),
  added after G3's `tracker:` row lands and in its shape; the provider entry's `opens` names a command per type
  (`change` → `pulls show`, `revision` → `commits show`, a comment → its parent's `context`), in whatever shape G3
  settles for tracker refs, so every printed ref is accepted back (WC-CMD-31).
- **A query naming a field no code record has** (`from:`) skips the lane with the reason, as the tracker lane does.

### Query fields

On top of cli-core's grammar (`text`, `exact`, quotes, `OR`, `-`, dates), resolved by `queryFilter`
(`src/store/sqlite/query-filter.ts:151`) through a column map per kind, and declared with `termField` as
`ISSUES_QUERY` is (`src/tracker/cli/index.ts:98`):

| Field | Meaning | Reads |
|---|---|---|
| `repo:` | a repository by `org/app`, its name alone when one matches, or its id | `repository_id IN` |
| `author:` | an identity by login, e-mail or id; `me` is the sign-in's own | `author_identity_id IN` |
| `agent:` | `claude-code`, `codex`, `copilot`, `devin`, `cursor`, `other-bot`, `*` any, `none` unknown | `agent` (partial indexes) |
| `path:` | a file or a folder, as a range | the file tables |
| `is:` | the kind only: `change`, `revision`, `review`, `comment`, `release`, and `draft` for a change | which index; `draft` |
| `state:` | `open`, `closed`, `merged` for a change; the tracker's field name | `status` |
| `review:` | `approved`, `changes-requested`, `review-required`, `none` | `review_decision` |
| `review-requested:` | an identity or a team, `me` (with my teams) | `code_relations` kind `review-requested`, live |
| `merged:` | a date range, or `yes`/`no` | `merged_at` |
| `created:` | a date range | `external_created_at` |
| `updated:` | a date range, a change's last change | `external_updated_at` |
| `date:` | when it happened: a revision's `committed_at`, a change's or a comment's `external_created_at`, a review's `submitted_at`, a release's `published_at` | that column |
| `mentions:` | a value found in the text that resolves: `ENG-214`, `org/app#12`, a sha | `mentions` |
| `reverted:` | `yes`/`no` | `code_relations` kind `reverts`, to it or to the revision it landed as |
| `range:`, `contains:` | later, with the graph queries: `main..feature`, a revision | the graph |

A name no row has is refused with `code.reference` and the nearest names, never answered with an empty list (as
`tracker.reference`). A CLI maps its words to these: gthb's `pulls list` means `is:change`. Labels and milestones on
changes are left out of v1 (open question 7).

## The port

```ts
export type CodeStream =
  | "repositories" | "refs" | "revisions" | "changes" | "reviews" | "comments" | "releases" | "relations"
export type CodePart = "files" | "revisions" | "reviews" | "comments"

export interface CodeScope { repository: string | null }   // null: the account itself (repositories)

export interface CodeSource {
  readonly provider: string
  readonly traits: {
    streams: readonly CodeStream[]
    vcs: "git" | "hg" | "svn" | "p4"
    /** The provider's id pages hold still while rows are deleted (keyset or cursor paging, not offsets). */
    stablePaging?: boolean
    /** Parents form a graph the commit-graph queries may walk; false for a source without one (Perforce). */
    graph: boolean
  }
  scopes(stream: CodeStream, context?: CodeCallContext): Promise<CodeScope[]>
  /** What changed since `cursor`, as `TrackerSource.changes`: every stream but `revisions`. */
  changes<S extends CodeStream>(
    stream: S, scope: CodeScope, cursor: string | null, page?: string, context?: CodeCallContext,
  ): Promise<CodeChanges<CodeRecords[S]>>
  /**
   * Revisions reachable from `from` (a head or a parent) committed at or after `since`, newest first, a page at a
   * time, with their parents and no files (GitHub: `commits?sha=<from>&since=<since>`).
   */
  walk(scope: CodeScope, from: string, since: number, page?: string, context?: CodeCallContext):
    Promise<CodePage<CodeRevision>>
  /** One revision's files, without contents: one request a revision on GitHub (`commits/<sha>`). */
  files(scope: CodeScope, revision: string, page?: string, context?: CodeCallContext): Promise<CodePage<CodeFile>>
  /** One part of one change, read in full, a page at a time. */
  part(scope: CodeScope, change: string, part: CodePart, page?: string, context?: CodeCallContext):
    Promise<CodePage<CodePartRecord>>
  ids(stream: CodeStream, scope: CodeScope, page?: string, context?: CodeCallContext): Promise<CodeIdPage>
  /** One row by id, to confirm a deletion the id pass suspects. */
  exists?(stream: CodeStream, scope: CodeScope, id: string, context?: CodeCallContext): Promise<boolean>
  self?(context?: CodeCallContext): Promise<string>
}
```

`CodeChanges`, `CodePage`, `CodeIdPage` and `CodeCallContext` are `TrackerChanges`, `TrackerPage`, `TrackerIdPage`
and `TrackerCallContext` (`src/tracker/source.ts:8-39`) with a scope and a stream in place of the kind, and two more
calls on the context:

- `context.gap({ stream, scope, part?, message })`: what the sign-in could not read, as the tracker's. A 403 on one
  stream or part is a gap, and the records it would have filled leave that field **absent**, never `[]`.
- `context.truncated({ scope, record, part, cap })`: the provider capped a list (3,000 files, 250 commits). The engine
  writes the record's `files_status` / `revisions_status` as `truncated`, and `context` answers print it.
- The repository's own read (`changes("repositories", …)` or a `repos add`) is the only call that answers a
  repository as gone or unseen; the engine sets `status` from it ([Tables](#repositories-identities-refs)).

Records are in the domain's field names, one type per stream (`CodeRecords`). A change from `changes` is its card
only: files, revisions, reviews and comments come from `part`, so a list page never costs more than one request. A
revision from `walk` carries its `parents` and no files: on GitHub a revision's files cost one request each (plan
6.4), so a page of 100 with files would be 101 requests. Files come from the linked clone (`git log --numstat`, no
request) or, without one, from `files` through the queue, newest first, after everything else, within the budget.
`relations` carries only what the provider states and the streams above do not (a review request, a release's
contained revisions while the backfill is not done); relations by rule are derived at save.

**The watermark stays in the source** for every stream with `changes`, as `TrackerSource.changes` documents it
(`src/tracker/source.ts:51-56`): a source without a change feed reads by modified time less an overlap and gives
back, as the last page's cursor, the time the round's first page was read. **Revisions have no time watermark**: a
branch committed on January 5 and merged on January 10 lands below a cursor of January 8, so a time cursor loses it.
Their cursor is the set of ref heads ([syncCode](#synccodesource-store-account-options)).

## `syncCode(source, store, account, options)`

The rounds of `syncTracker` (`src/tracker/sync.ts:285`) per `(stream, scope)`, in the order `repositories`, `refs`,
`changes`, change parts, `revisions`, `reviews` and `comments` (repo-wide, where the provider has them), `releases`,
`relations`. Every save is one transaction with the state that moves past it, so a repeated page after a crash is
harmless.

- **Cursors** in the account's sync state, named `code:<stream>:<repository external id>` (`code:repositories` for
  the account), the shape of `TrackerCursor` (`src/tracker/sync.ts:25`) for streams read by `changes`.
- **Changes, then their parts.** A page of `changes` saves the cards and queues a `change` task for each change it
  holds, in the page's transaction: files, revisions, reviews and comments. The drain takes the oldest task of the
  lowest priority across all the account's repositories (`code_sync_queue_next`), so no repository waits behind
  another's backlog. Each `part` page is saved with the task's `part` and `page` moved on; the last page of the last
  part deletes the task and sets `read_at` and `reviews_read_at`. A budget stop inside a change leaves it where it was.
- **Re-queuing.** A change that changed again while its task waits gets its task reset to the first part (its earlier
  pages may be stale), at most 3 times (`resets`); after that it keeps its place and finishes, and its next change
  queues it afresh. Any other re-queue of a waiting task keeps its place. So a change that updates every round still
  gets read through.
- **Reviews on a clock.** A review need not move a pull request's `updatedAt` (RISK-2349), so "read since its last
  change" says nothing about reviews. Every round queues a `reviews` task (reviews and comments only) for each open
  change and each change merged or closed in the last 7 days whose `reviews_read_at` is older than `reviewsEvery`
  (6 hours by default), whatever its `updatedAt`. The cost, as an estimate for a busy organisation: about 200 open
  changes and 30 closed a day, so some 410 changes a cycle at about 3 requests each, some 1,200 requests every 6 hours,
  about 4% of GitHub's 5,000 an hour. So the re-reads are spread: a round queues at most `reviewsEvery`'s share of
  them (the due changes divided by the rounds expected in 6 hours, at least 20), the longest-unread first, and they
  sit at priority 1 after new changes, never as one burst that stalls the backfill.
- **A part read over pages** keeps the old list until its last page ([Tables](#tables)): the task keeps
  `part_started_at`, each page writes `read_at` (child lists) or `seen_at` (reviews, comments) at that time, and the
  last page removes the child rows, or marks deleted the reviews and comments, that are older. That is the deletion
  pass of one change; reviews and change comments get no repository-wide pass.
- **Failures and give-up.** A task whose read fails counts an attempt; at 3 it is given up: `given_up_at` and the
  error are set, the drain skips it, `status` names it as a gap, and `--rescan` clears it. A change that answers 404
  while its repository reads is confirmed with `exists`; when gone it is marked deleted and its tasks are dropped. A
  walk from a parent the provider no longer has (404) is given up at once, and its edge gets `boundary_at`: a boundary
  of the stored history, like one older than `backfill_from`.
- **Revisions walk from heads, down to a floor.** After `refs`, every ref whose current head is not stored queues a
  `walk` task. A walk reads `walk(scope, head, backfill_from)` page by page and saves each; it ends when a page holds
  only revisions already stored, or at the floor. The listing is date-ordered, not by graph, so one walk may stop
  early or skip a side branch; the closing step catches both: when no walk task is left, every stored revision with a
  parent not stored and not a boundary (`code_revision_parents_unresolved`) committed at or after `backfill_from`
  queues a walk from that parent. A merge M whose first parent K is stored still queues its second parent F2, and F2's
  walk reaches F1. **A walk that saves nothing** (its first page is empty: `commits?sha=P&since=<floor>` answers no
  revision when P is older than the floor) sets `boundary_at` on every edge to P in the repository, so P is never
  queued again. The backfill is **done** when no walk task is waiting (a given-up one does not count) and no unresolved
  edge without `boundary_at` is left; then `backfill_done_at` is set. A `--since-time` that lowers the floor clears
  `boundary_at` and `backfill_done_at` in the repository and the walks go on below. The first sync of a repository reads from its heads down
  to `backfill_from` (the CLI's `--since-time` or count, plan 7), never to the root unless asked. With a linked clone,
  `git log --numstat` over the same heads fills the same rows with files, for free (plan 6.4).
- **File stats without a clone.** Each revision saved without files queues a `files` task (priority last) and sets
  `files_queued`; the drain reads them newest first (by `order_at`, the revision's committed time, in
  `code_sync_queue_next`) after every other task, within the budget, so a backfill of
  100,000 commits reaches its newest files first and the rest over later runs.
- **Budget, partial, next**: one request from `options.budget` (`runBudget`, `src/background/budget.ts:53`) before
  each call, and `context.spend()` inside a call that pages; a stop answers `partial` with `stopped`, and
  `code:resume` keeps the `(stream, scope)` pairs done, as `tracker:resume` (`src/tracker/sync.ts:59`). Since a list
  page is one request and a change's part is saved per page, every request's result is saved before the next is
  asked: no page costs more than the smallest budget. A GitHub pacer's reserve (G8) stops the run through the same
  budget.
- **Deletion passes**: per `(stream, scope)`, on each stream's own `passEvery`: daily for `repositories`, `changes`
  and `releases`; weekly for commit comments; every refs round for `refs`; none for revisions (below) and for reviews
  and change comments (their change's full read is the pass). A pass is held as `passIds` holds one
  (`src/tracker/sync.ts:208`: more than half of ten or more, an empty list, or a gap during the pass;
  `--allow-deletions` lets a count through), **except for refs**: a busy repository deletes dozens of merged branches a
  day, and a ref marked deleted by mistake loses nothing (its head history stays, and the next refs round lists it
  again), so refs are never held and never confirmed one by one. A ref deleted by a pass runs no unreachable walk
  (below): only a ref the provider itself reports gone, or a head that moved, does. Its state is
  not a list of ids: each ids page sets `seen_at` on the rows it names, and the end of the pass marks deleted the
  scope's live rows with `seen_at` before the pass began; the state is only `{ started, page }`. Today `passIds`
  rewrites every id read so far as one JSON value per page (`src/tracker/sync.ts:232-239`), which grows with the
  square of the list. A source without `stablePaging` can skip a row when one before it is deleted mid-pass, so the
  rows such a pass finds unlisted are confirmed one by one with `exists` (budgeted, at most 50; more holds the pass).
- **The four removal cases** come apart by where they are found: a row missing from a full list of a readable
  repository is **deleted** (`deleted_at`); a repository whose own read answers 404/403 is **inaccessible**; one the
  user removed is **out of scope**; both are repository statuses, mark no row and get no passes; an item removed from a
  board is the tracker's business.
- **Force-pushes and deleted refs.** Revisions never leave GitHub's object store (it still serves a force-pushed or
  squashed branch's commits), so revisions get no id pass. When a ref's head moves to a revision that does not descend
  from the old head, the old head row gets `forced = 1`; when a ref is deleted, its head row ends. Then two bounded
  walks: one down from the old head, stopping where it meets what the new head reaches (the commits the push dropped),
  at most 1,000 revisions; one down from every other live head, only through revisions at or above the lowest
  generation among those candidates, at most 100,000 revisions in all, which clears the candidates it reaches. What
  is left gets `unreachable_at`; a second walk that hits its bound marks nothing. **Marks clear** whenever a ref
  appears or moves: its new head's walk down, bounded the same way, clears `unreachable_at` on every revision it
  reaches, whether the head was stored before or not. So a ref wrongly ended and listed again undoes its marks.
  Before the repository's backfill is
  done (no generations), when a walk hits its bound, or when the stored history ends first, `forced` stays `NULL` and
  nothing is marked: force-pushes are found only on a complete graph.
- **Gaps and failures**: as the tracker's, per `(stream, scope)` and part: one that fails is named and the others go
  on.
- **After each page**, in its transaction: identities upserted, unresolved parents, relations, ref heads and comment
  parents filled, revert and agent rules run, sha mentions resolved ([Mentions](#mentions)), chunks cut. **At the end
  of a revisions round that left the backfill done**: generations computed ([The commit graph](#the-commit-graph)),
  the merge method inferred and the rebase-match rule run for changes merged since the last round, and the revisions
  of new releases written. A budget-stopped round does none of these. None of it makes a request.
- **Status per scope** (WC-LIFE-14): `syncCode`'s report gives each `(stream, scope)` its progress in `progressOf`'s
  shape (`{ job, profile, done, total, remaining, state, updated_at, cursor_age_ms }`, cli-base lifecycle.md), the
  queue's length per repository as `remaining`, and the repository's `status`. Between runs and beside a running one,
  `codeStatus` (`src/code/status.ts`) reads the same from the store alone: per repository the changes held against the
  host's count a CLI saved with `saveCodeTotals`, the revisions held and the reads queued; `documentLibrary`'s `code`
  option puts it in `status` under `code`. `codeHistoryFrom` tells a CLI the floor the next run walks to, so it can
  count the commits ahead; `syncReading` and `syncNote` let it say in text what the run reads and why it is long.

### What is shared with `syncTracker`

Today `syncChanges`, `passIds`, `Mode`, `BudgetSpent`, `stopping` and the cursor helpers are private to
`src/tracker/sync.ts`. They move to `src/sync/rounds.ts`, keyed by a name and a scope instead of a `TrackerKind`:

| Moves to `src/sync/rounds.ts` | From |
|---|---|
| `syncRound(run, name, read, save)`: changes page by page, cursor saved with the page, reset, broken-page checks | `syncChanges`, `src/tracker/sync.ts:143` |
| `passRound(run, name, list, markListed, count, sweep)`: the id pass with `{ started, page }` state, its resume and the held-pass guard | `passIds`, `src/tracker/sync.ts:208` |
| `RoundCursor`, `Mode`, `BudgetSpent`, `stopping`, the `resume` and `gaps` state | `src/tracker/sync.ts:18-58`, `:122`, `:271` |

`syncTracker` becomes a caller of both with its kinds as names (`tracker:<kind>`, unchanged state names, so a store
synced before reads the same), and its tests stay as they are. The tracker keeps its id list until its own store
grows a `seen` mark; the shared `passRound` takes either. G2 (scoped tracker cursors, another builder) needs the same
scope parameter; whoever lands first extracts, the other rebases (open question 8).

**Done in G2 (2026-12-01).** `src/sync/rounds.ts` holds `syncRound`, `passRound`, `passDue`, `passedAt`, `Mode`,
`RoundCursor`, `BudgetSpent` and `stopping`, keyed by a state name; `syncTracker` calls them per kind, or per kind and
container for a scoped tracker. `passRound` takes the pass's calls (`list`, `unread`, `count`, `sweep`), so a code
pass gives a `sweep` over its `seen_at` mark. Without a mark, the tracker's pass keeps each page's ids under its own
name (`<pass>:<n>`), which grows with the list, not its square. The engine's own part for code
is the order of `(stream, scope)` pairs, the queue, the walks, the repository statuses and the after-page steps.

## The contract kit

`src/code/testing/`, exported from `/testing` (see the port and kit's implementation notes), modelled on the tracker kit (`src/tracker/testing/`):

- **`fakeCodeSource(rows, options)`**: an in-memory code host read the way a REST host is, as `fakeTrackerSource`
  (`src/tracker/testing/source.ts:46`): changes by updated time from the cursor less an overlap, pages by offset
  (`stablePaging` off) or keyset, `walk` from a head newest first by commit date with its `since`, `files` per
  revision, `review(change)` (a review that moves no `updatedAt`), `gc(revision)` (a parent that answers 404),
  `touch`, `remove`, `removeDuring(page)` (a row
  deleted between two pages), `forcePush(ref, head)`, `deleteRef`, `cap(record, part)`, `deny(scope)` (404s a
  repository), `denyPart(part)` (403s one part), `skewed(ms)`. `exampleCodeRows()` gives two repositories with a merge,
  a squash merge, a rebase merge, a branch committed before the cursor and merged after it, a merge whose first parent
  is known and whose second branch is not, a revert, a fork's change, a line comment, a review with no comment, a
  review after the merge, a release and an agent's commit.
- **`codeSourceContract(make)`**: every stream lists in the domain's shape; no field the domain forbids (`patch`,
  `diff_hunk`, `contents`, any key holding them) at any depth; a full list holds every held row; a cursor reads again;
  a dead cursor answers reset; a clock off by ten minutes either way loses nothing; `ids()` covers the full list; a
  removed row leaves `ids()`; a capped part calls `truncated`; a denied part calls `gap` and leaves the field absent,
  never `[]`; a denied repository answers on the repository read only; `walk` gives parents and no files, newest
  first, and reaches every revision behind a head; a spent budget ends a call that pages inside.
- **`codeSyncContract(make)`**: over the fake and a fresh store: a second sync saves 0; a run stopped by a budget of
  one request goes on and finishes; a run stopped inside a change's part goes on there; the late-merged branch and the
  second-parent branch are stored; a first sync stops at `backfill_from`; a review that moved no `updatedAt` is stored
  within `reviewsEvery`; a stop between two pages of a change's files keeps the old list; a parent answering 404 is
  given up and the round ends; a change deleted while queued drops its tasks; one repository's backlog does not hold
  back another's; files come after every other task; a review given after the merge is stored; a row removed mid-pass is not marked
  deleted while it exists, and a removed row is marked deleted only inside its repository; a denied part keeps the
  stored list; a denied repository marks nothing; a force-push sets `forced` and `unreachable_at`, and a ref that later
  reaches those revisions clears it; the store holds no forbidden field.
- **The strict REST fake lives in github-cli**, not here: it answers GitHub's own paths and refuses what GitHub
  refuses (WC-TEST-19), and github-cli runs both contracts over its adapter on that fake. cli-core has no REST
  manifest for code, so no manifest fake (open question 9).

**`cli-dev ready`** checks the contracts of the one category `docs/dev/DESIGN.md` names: `designCategory` reads the
`**Category:**` line (cli-base `src/dev/ready.ts:69-72`), and `contractsRow` looks it up in `CATEGORY_CONTRACTS`
(`:43-61`, `:205-213`); `tracker` names only `trackerSourceContract`. Adding the code contracts to that row would fail
linear-cli. So cli-base #778 (merged 2026-12-01) adds a second line: `ready` reads an optional
`- **Kinds:** tracker, documents, code` line in the CLI's `docs/dev/DESIGN.md` (`designKinds`, cli-base
`src/dev/ready.ts:78-105`, used at `:271`) and adds each kind's contracts to the category's. It reads DESIGN.md, not
the provider registry: cli-base cannot import cli-core, and a registry entry's `command` says which CLI opens a link,
not what a CLI syncs. For `code` it requires `codeSourceContract` and `codeSyncContract` once the installed cli-core
exports them from `@wirecat/cli-core/code/testing` or `/testing`, so a CLI built before the code domain is not held
back. github-cli's DESIGN.md says `- **Kinds:** tracker, documents, code`.

## Writes

A code host CLI that passes `writes` to `addCodeCommands` gets, for each write its `CodeWriter` takes
(`src/code/writer.ts`), a command under its word for a change: `<many> comments create <change> --text` (`comment`),
`<many> comments reply <change> <comment> --text` (`reply`) and `<many> update <change>` (`update`, with `--status open`
or `closed`, `--add-label`, `--remove-label`, `--add-assignee`, `--remove-assignee`, each repeatable). They run
`commentCodeChange`, `replyCodeComment` and `updateCodeChange` (`src/code/writes.ts`) over the `CodeWrites` the open
profile's `CodeRun.codeWrites(command)` builds: the writer, the app and the profile's levels. There is no merge, no
review verdict and no line comment that names a commit and a position: a CLI cannot mount them from here.

- **Off by default.** Each write checks its command path, `<many>.comments.create`, `<many>.comments.reply` or
  `<many>.update` (`codeWriteKeys`), through the profile's guard (`profileWrite` in `src/sends/profile-writes.ts`,
  shared with the tracker's writes). Each is `deny` built in (`codeWriteDefaults`): every one notifies the people on
  the change (WC-PERM-22). Built-in levels only tighten (WC-PERM-7), so a broad `pulls: allow` keeps them denied; the
  owner turns one on with its own key (`config set permissions.pulls.comments.create ask`). At `ask` a terminal asks
  once and a run without one needs `--yes`; over MCP `ask` goes ahead (WC-MCP-7), so `deny` is what stops an agent.
- **Targets from the copy only.** `<change>` is `owner/name#n` or the change's `code:` ref, found in the copy; a change
  the copy does not hold is refused with the hint to sync, so a write never reaches a repository the profile does not
  copy. A reply names the external id `<many> show` prints of the line comment that starts the thread; a reply to a
  reply is refused with the thread's first comment as `thread`, and a conversation comment, which has no thread, is
  refused too.
- **Refused before any request**, `validation_error` with `sent: false`: an empty comment, a status other than open or
  closed, a merged change's status, a name both added and taken away, an update with nothing to change. Whether a
  change is already open or closed is left to the host: the copy may be older than the host.
- **Journal and repeats.** The write's journal line carries the answer's `operation_id`. No write is retried: a lost
  answer is `outcome_unknown`, and the owner syncs and looks at the change before writing again. A writer error with
  `sent: true` (the host made the write in part, such as a label it dropped without saying) tells the owner to sync and
  not to write again.
- **The answer** is the change's repository, number, title and status (after an update, the labels and assignees the
  host answered), or the comment's external id, body and address, with the host's fields named in `untrusted`. The
  copy has it after the next sync.
- **`--dry-run`** finds the target in the copy as the write does, sends nothing, and shows `plan` with the target, the
  changes and `refused_by` when the profile's level refuses the key.

## Identities and people

Code authors are `code_identities`, scoped to the account, never `identities`: a row there gets an `identity_links`
row at once and enters the people graph, and the tracker's rule is that a sync writes nothing to it
([TRACKER.md](TRACKER.md#storetracker)). A provider user is `kind = 'user'` or `'bot'` by its id, a team (a review
request's target) `'team'`; a git signature that no provider user claims is `'signature'`, keyed `email:<address>`
(or `name:<name>` without one), so Q7 groups one address as one author. A signature joins a provider user only when
the provider says the revision is that user's, never by a matching address (WC-DATA-6).

- **To persons, when read**: `store.code.people(account, identities)` is `store.tracker.people`'s query
  (`src/store/sqlite/tracker.ts:674`) over `code_identities.email`: the one person an identity with that exact address
  is linked to, none when two are.
- **To the tracker's user**: GitHub's issues and pull requests name the same user id. A save writes a `same-user`
  relation (`method = 'provider'`, `confidence = 1`, `author = 'sync'`) from the code identity to the tracker item of
  kind `user` with the same account and provider id, so a reader goes from a change's author to the issues they hold
  without matching names. Each keeps its own fact.

### Agent attribution

`agent`, `agent_model` and `agent_evidence` on changes and revisions. **Empty means unknown, not human.** The rules
are data in one file, `src/code/agents.ts`, each with its source, as the plan's research found them (FIND-5), and a
version that is stored in the evidence so a changed rule can be run again:

```ts
export const AGENT_RULES: readonly AgentRule[] = [
  { agent: "claude-code", on: "trailer", match: /^Co-Authored-By: Claude\b.*<noreply@anthropic\.com>$/im,
    model: /Claude (Opus|Sonnet|Haiku)[\w. ]*/, source: "<docs URL>" },
  { agent: "copilot", on: "login", match: /^Copilot$|^copilot-swe-agent\[bot\]$/, source: "<docs URL>" },
  { agent: "codex", on: "branch", match: /^codex\//, source: "<docs URL>" },
  // …
]
```

`on` is one of `trailer`, `login` (author, committer or bot id), `branch` (a change's source ref), `body` (a change's
footer such as "Generated with"), `title`. The first rule that matches wins; every match is kept in `agent_evidence`
as `{ rule, on, value, version }`, so `context` shows why. A revision's agent comes from its own trailers; a change
takes its own signals, else the agent of all its revisions when they agree. The `Claude-Session` trailer is kept in
`metadata.trailers` as a join key for a later cost source; nothing reads it now. The exact patterns and their sources
are checked when slice 2 lands; the ones above show the shape only.

## Mentions

Two new kinds in `MENTION_KINDS` (`src/domain/mentions.ts:7`), each with a version in `MENTION_VERSIONS`, plus a
link rule for the existing `url` kind and a third kind, `tracker-key`:

- **Code texts have their own queue and their own kinds.** Triggers on the code tables and on `tracker_items` fill
  `code_mention_pending`; `store.code.save` and `store.tracker.save` drain it oldest first (by `id`) in their own
  transactions, at most 500 texts each, and `sync` drains the rest after its pages. It never joins `mention_pending`: `drainMentions` reads that
  queue `ORDER BY source_type` (`src/store/sqlite/mention-drain.ts:303`) inside every store write, and a backlog of
  100,000 `code_*` texts would sort before `message` and hold back every messenger's mentions. It also keeps an older
  build, which drops a pending row of a type it does not know unread (`mention-drain.ts:311-313`), away from code
  texts. On code texts and tracker items only `code-ref`, `revision`, `tracker-key` and `url` run: no `phone`,
  `email`, `place` or `person-name`, which would find version numbers, trailers' addresses and names in every
  commit. So a Linear user's existing mention kinds do not change; their issues gain only the code kinds.
- **`url` links by rule** (no new kind): a stored `url` mention whose value is an issue, pull, merge request or commit
  URL of a code host the store holds starts `linked` to that change, revision or tracker issue, as a `t.me` link
  starts linked to its chat (MENTIONS.md, "The original of a value"). Messages, mail and notes are already read for
  `url`, so a pull request's link in a Telegram chat finds it (Q5) without a second row.
- **`code-ref`**: written references without a URL: `org/app#123`, `group/sub/app!12` (GitLab's merge requests; a
  GitLab path may hold subgroups, so the value keeps the full path), and `#123` only inside a text of a known
  repository (a change's body, a comment). The value is `<host>/<full path>#<n>` or `!<n>`, lower case. It links by
  rule to what that number names: on GitHub issues and pull requests share one sequence, so `#n` is a change or a
  tracker issue; on GitLab `#n` is an issue and `!n` a merge request. The rule per host lives with the provider entry.
- **`revision`**: 7 to 40 hex characters with at least one digit and one letter, as a word on its own.
  - **In a code text or a tracker item** it is always written, as `found` with no target when no stored revision
    matches yet: changes and their comments are read before the revisions they name, so a rule that waited for the
    revision would never link them. Each revisions page, in its transaction, links the unlinked candidates that are a
    prefix of a revision it saved: `kind = 'revision' AND value >= substr(:sha, 1, 7) AND value <= :sha AND
    target_id IS NULL`, a range on the existing `mentions (kind, value)` index, then `:sha LIKE value || '%'`. A
    candidate links to the revision of the text's own repository when that repository has one (a fork and its
    upstream hold the same sha as two revisions); otherwise one that two revisions match stays unlinked (WC-DATA-6).
  - **In a message, mail or note** it is written only when it is already a unique prefix of a stored revision in an
    account of the same scope (`work` or `personal`) as the text's account; a hex word there that names nothing
    leaves no row. A sha in a Telegram message of a work chat links to the work account's revision (plan slice 5);
    one sent before the revision was synced links after `mentions rebuild revision`.
  - Numeric ids (Subversion, Perforce) are not found in prose.
- **`tracker-key`**: `ABC-123`, written only when `ABC` is the key of a team some tracker account of the same scope
  holds, so `UTF-8` and `ISO-8601` never make a row; resolved through `issueByKey` (`src/store/sqlite/tracker.ts:652`)
  over synced issues only, never by an API call. Two issues with one key in two accounts link to neither (WC-DATA-6).
  A team synced after the texts were read queues `mentions rebuild tracker-key` once (a `store_settings` mark per team
  key).
- **`issueByKey` scans the table today**: it reads `upper(json_extract(data, '$.key'))` with no index. Mentions call
  it once per candidate, and the index contract bans a full scan of `tracker_items`, so G5 adds a column
  `key_folded TEXT GENERATED ALWAYS AS (upper(json_extract(data, '$.key'))) VIRTUAL` with an index
  `(account_id, key_folded) WHERE kind = 'issue'`, and `issueByKey` reads it. A generated column is filled by SQLite
  itself, so rows an older build writes have it too, and the migration needs no backfill (SQLite allows `ADD COLUMN`
  of a `VIRTUAL` generated column; hedge, checked when G5 is built). The table is the tracker's and G3's builder is in
  it, so the change is agreed with them (open question 5).

`mentions:ENG-214` in any code query and in the tracker lane reads `mentions (kind, value)`, Q6.

## The commit graph

v1 stores the graph; the questions on top of it come in slice 7. Only ids, edges and names: no code. A source with
`traits.graph: false` (Perforce, see [Other providers](#other-providers)) stores no parents and answers no graph
question.

**Generations are corrected commit dates**, git's generation number v2: a revision's value is the larger of its own
committed time and one more than the largest value among its parents
([git's commit-graph format](https://git-scm.com/docs/commit-graph); the docs describe both versions). The plan asked
for topological levels (v1). Those need the history down to the root, and a sync bounded by `--since-time` never
reaches it: each older page would raise every newer revision's level. git itself refuses its commit-graph on a
shallow history for this reason (the docs say so).

- **Computed once the backfill is done, oldest first.** While a repository's backfill runs (`backfill_done_at` is
  `NULL`), every revision's `generation` stays `NULL`, which means "no pruning". When a round finishes it, one pass
  reads the repository's `NULL` rows with their stored parents, orders them parents first in memory and writes each
  value once (150,378 writes for a 150,000-revision repository in the second review's test). After that, each finished
  round computes only its new rows, which sit above the stored ones. Computing at every run's end instead rewrote
  429,843 more rows at 20,000 revisions a run and 1,524,309 at 3,000, for the same values; propagating at every page
  rewrote 560,868 (first review). The cost of waiting: during the backfill, graph walks do not prune and stop at their
  cap.
- **No cap on future dates.** A commit dated in the future raises every value after it. Capping its time at when it
  was first seen does nothing in a backfill, where every revision is first seen at the backfill's time (137,090 of
  137,144 rows of the second review's test were more than a day older than that), so the cap is dropped. A raised
  value costs pruning only, never a wrong answer.
- **The invariant, over stored edges only**: if revision A reaches revision B through stored parent edges, then
  `generation(A) > generation(B)`. A revision whose parents are not stored (the boundary) takes its own time, as git
  takes a root's.
- **An older round arrives** below a boundary: the old boundary revisions are recomputed from their new parents, and
  the walk goes down only through revisions whose value rose. Values only rise, and only where a parent is dated after
  its child, so with sane clocks the walk stops at once.
- **Not computed yet** (`NULL`): never prunes, on either side. A `NULL` on a revision met in the walk means it is not
  pruned, as git treats a commit outside its graph; a `NULL` on A means nothing is pruned at all. Without the second
  rule `generation >= NULL` is never true and every walk stops at once: 20 of 20 true ancestors read as "not an
  ancestor" in the second review's test.

**Ancestry** ("does B contain A", the base of "where did the fix land"), over row ids, never shas:

```sql
WITH RECURSIVE walk(id) AS (
  SELECT :b
  UNION
  SELECT p.parent_id FROM code_revision_parents p
  JOIN walk w ON p.revision_id = w.id
  JOIN code_revisions r ON r.id = p.parent_id
  WHERE :generation_of_a IS NULL OR r.generation IS NULL OR r.generation >= :generation_of_a
  LIMIT :cap
)
SELECT
  EXISTS (SELECT 1 FROM walk WHERE id = :a) AS found,
  (SELECT count(*) FROM walk) AS visited,
  (SELECT json_group_array(DISTINCT p.revision_id) FROM walk w
     JOIN code_revision_parents p ON p.revision_id = w.id WHERE p.parent_id IS NULL) AS boundary;
```

The CTE's rows are revision ids only, so `UNION` keeps each once and a merge's common history is visited once. An
earlier draft carried a depth column; the row was then (revision, path length) and the walk exploded with merges
(3,000 first-parent steps: 4,508 rows and 51 ms without depth, 5,228,446 rows and 32 s with it, second review). The
cap is a `LIMIT` on the recursive part, which SQLite applies to the rows the CTE yields (100,000 by default);
`visited = :cap` means capped, answered as `capped` rather than "not an ancestor". The walk does not stop when it finds
A (an `EXISTS` over a recursive CTE still runs it to the end, as the first review measured), so its cost is every
revision between A and B plus the side branches no older than A: 543 revisions and 1.1 ms for a week apart, 16,426
and 44 ms for a year, at most 73,268 and 82 ms (first review). **Every graph answer says where the stored history
ends**: `boundary` lists the revisions with an unstored parent that the walk met, and with any of them "A is not an
ancestor of B" is only "not within the stored history". The reverse edge index (`code_revision_parents_by_parent`)
serves the walk down (force-pushes).

**A release's revisions** (Q13) are written as `contains` relations for every release: by the walk below once the
repository's backfill is done; before that from the provider's compare (`listed`, `truncated` past its cap), and
walked again when the backfill completes. **The previous release** is the nearest release whose tag the new tag
reaches (the walk finds it: the first revision met that is another release's target), never the one before it by
date, so a maintenance branch's `v1.9.3` is compared with `v1.9.2`, not with `v2.0.0`. "Revisions the tag reaches
that the previous tag does not" is git's `prev..tag`. A walk from the tag
down to the root would read the whole history for every release (about 152,000 rows and 221 ms for the newest release
of the review's monorepo, growing with each). So it is a walk in TypeScript, as git paints `prev..tag`: both tags start
a frontier, the highest generation is taken next and marks its parents with its side, a revision reached from the
previous tag is not the release's, and the walk ends when every frontier revision is the previous tag's. It reads the
release's revisions plus the history between them and the previous tag's line, bounded at 100,000; a bounded walk
writes `truncated`. Each release is walked once, so the cost is paid at sync, not at every Q13.

**Later (slice 7)**, on these tables, each with its own contract test: merge-base and ahead/behind of two refs; the
refs and releases that contain a revision; revisions on a ref not yet released; `range:a..b` and `contains:`; files
that change together. Whether recursive SQL is fast enough or a reachability index is needed is measured in
cli-testing first (plan 5.3).

## The store

`store.code`, a new area (WC-STORE-2), built as `store.tracker` is (`src/store/store.ts:192`, `:343`):

| Method | What it does |
|---|---|
| `save(account, stream, scope, records, now, state?)` | upserts a page; a field a read leaves out keeps its stored value, a child list given replaces the stored one; resolves parents, heads, relations and comment parents; runs the revert and agent rules; cuts chunks; answers how many rows changed |
| `savePart(account, queued, items, end, now)`, `saveFiles(account, queued, files, end, now)` | one page of the part or the revision files a queued task reads; the task moves on with it |
| `queue`, `nextQueued`, `failQueued`, `dropQueued`, `finishRound(account, scope, now)` | the sync queue; generations and the rebase rule at a round's end |
| `markListed`, `sweepUnlisted(account, stream, scope, started, now, options?)` | the scoped deletion pass, dry run too; comments one `kind` at a time |
| `setStatus(account, repository, status, now)` | `active`, `inaccessible`, `out-of-scope` |
| `repository(account, lookup)`, `repositories(account, filter?)` | by id, `org/app` or a name alone |
| `revision(account, repository, idOrPrefix)`, `revisions(account, query)` | prefix lookups, the query fields ([lists](#implementation-notes-lists)) |
| `change(account, repository, numberOrId)`, `changes(account, query)` | the same for changes |
| `context(account, ref)` | one bounded pack: the card, reviews, threads (unresolved first), revisions, top folders, relations, mentions, `missing` and `truncated` |
| `releases`, `release`, `refs`, `identities` | lists and lookups |
| `people(account, identities)` | identities joined to persons when read |
| `stats(account, subject, query)` | `paths top`, `changes responses`, `changes evidence`: the shapes tg-cli's `stats` answers |
| `find`, `nearest`, `refreshChunks`, `chunksToEmbed`, `chunksLeft`, `embedded` | search, as the tracker's |
| `ancestry(account, repository, a, b)` | the walk above; the rest of the graph comes later |
| `count(account, stream, scope)` | live rows, for the guard |

No SQL in a CLI (WC-STORE-5). Every method is one transaction with no `await` inside (WC-STORE-6).

**The account purge** (`src/store/sqlite/account-purge.ts`, which deletes the tracker's rows at `:150` and lists no
code table) deletes the code rows in the same transaction: child lists first through their parents (`DELETE FROM
code_revision_files WHERE revision_id IN (SELECT id FROM code_revisions WHERE account_id = ?)`, and so on for the other
four), then the queue, the code mention queue's rows of the account's texts, chunks and mentions of `code_*` sources,
relations, then the record tables and the repositories. It ships in the schema PR, with a test that a purge leaves no
row of the account in any `code_*` table and none of another account's.

## Migration and slices

**One additive migration**, forward only (WC-STORE-7): the tables, indexes and word indexes above, and new values in
open-ended text columns (`chunks.chunkable_type`, `mentions.source_type`). It changes one existing table's behaviour,
not its columns: triggers on `tracker_items` queue changed issue and comment texts in `code_mention_pending`, and they
fire whichever build writes the row. Those triggers come with G5-1's migration, not with version 83. `minCompatible` stays where it is: an older build ignores tables it does not know,
the chunk reads checked (`note-search.ts`, `calendar-forget.ts`, `document-pictures.ts`) filter on `chunkable_type`,
and code texts never enter the shared mention queue. A hedge: not every vector read was checked; the schema PR's
upgrade test opens a store with code chunks in the previous release. The `tracker_items.key_folded` generated column
is G5's own migration, agreed with the tracker's builders.

**Schema tooling.** Every code table is a Drizzle table in `src/store/sqlite/schema.ts`, generated and checked as the
others are (`pnpm schema:check`, `src/store/sqlite/schema.test.ts`); only the word and trigram indexes and the
triggers are hand-written SQL, as the tracker's (`schema.ts:18-22` says which kinds Drizzle does not model). No code
table is `WITHOUT ROWID`, so `store recover` reads them as it reads every rowid table (`sourceTables` skips `wr = 1`
tables, `src/store/recover.ts:183-192`).

**Pull requests**, in order, each reviewed with `strict-review` before merge. They are numbered by the plan's gap
items, so G4 (with G14, the graph tables) and G5 stay apart, as in the plan's gap list:

- **G4-0, the migration number**: a pull request of its own that takes the next number in
  [COORDINATION.md](COORDINATION.md#store-migrations), merged before the migration is written (83 is next on
  2026-12-01): the runner skips every version at or below the file's, so two branches with one number leave one
  unapplied.
- **G4-1, schema** (built): the migration (G14's graph tables included), `scripts/schema/code.mjs` (beside
  `tracker.mjs`), the rendered `schema.md`, **the account purge**, recovery of the word indexes, the upgrade test and a
  changelog fragment (WC-STORE-9); the seeded store, the lookups' SQL builders and the index contract tests.
- **G4-2, the extraction**: `src/sync/rounds.ts` from `syncTracker`, its tests unchanged (or after G2, if it lands
  first).
- **G4-3, port, engine, kit**: `store.code`'s writes and lookups (`save`, `savePart`, the queue, the deletion pass,
  `setStatus`, `repository`, `revision`, `change`), moved here from G4-1; `CodeSource`, `syncCode` with the queue,
  walks and per-scope status, `fakeCodeSource`,
  `codeSourceContract`, `codeSyncContract`.
- **G4-4, reads and graph**: query fields, `context`, `stats`, the merge method and rebase rule, generations, the
  ancestry walk, release revisions and every Q's contract test.
- **G4-5, search**: word indexes in use, chunks, `find`/`nearest`, the `code` lane, `KINDS`, the `code:` ref kind with
  an `opens` command per type (after G3), `oneHitPerItem` moved; `src/code/agents.ts`.
- **G5-1, mentions**: the code mention queue, `code-ref`, `revision` with its unresolved candidates, `tracker-key`,
  the `url` link rule, and its own migration for `key_folded` (a second migration number, taken as G4-0's is). The
  generated column needs three tooling changes, none of which supports one today: the schema spec and its generator
  (`scripts/schema/spec.mjs`, `scripts/schema/codegen/gen-schema.mjs`) learn a generated column;
  `src/store/sqlite/schema.test.ts:97` runs `INSERT INTO t SELECT * FROM t WHERE 0` on tables with triggers, which
  fails with a hidden column ("4 columns but 5 values", verified by the merge-gate review), so it names the columns;
  and `repair.ts`'s `addable` (`src/store/repair.ts:115-119`) refuses a generated column, so repair learns to add it.
  Only a `VIRTUAL` generated column can be added by `ALTER TABLE` (SQLite 3.53.3 refuses `STORED`), and its partial
  index is used. "No backfill" means no `UPDATE`: `CREATE INDEX` still evaluates `json_extract` over every row once.
- **cli-base**: the `cli-dev ready` change is done (cli-base #778, merged); it needs a cli-base release before
  github-cli's first `cli-dev ready`.

github-cli's slice 2 starts after G4 and G5 have merged, as the plan says.

### Implementation notes (G4-1)

What G4-1 built differs from the text above in these points (2026-12-01):

- **Scope cut, not a design change.** G4-1 ships the schema, the purge, recovery and the index tests. `store.code`
  (`save`, `savePart`, the queue, the deletion pass, `setStatus`, the lookups as methods) moved to G4-3, the first PR
  that calls them, so the store and its engine are reviewed together. The lookups' SQL is already in
  `src/store/sqlite/code-queries.ts` (`repositoryByNameSql`, `repositoriesByShortNameSql`, `revisionSql`,
  `revisionsByPrefixSql`, `changeByNumberSql`, `changeByExternalIdSql`, `releaseByTagSql`, `changesOfRevisionSql`).
  The other questions' routes are written in `code-indexes.test.ts` until G4-4 and G4-5 give them builders.
- **`code_mention_pending` has no `AUTOINCREMENT` and no triggers yet.** The store's tooling treats a `_pending` table
  as derived (`scripts/schema/checks.mjs`, `rollback-copy.ts`): rebuilt, never copied, so it gets a plain rowid, which
  still drains oldest first. The triggers that fill it (code tables, `tracker_items`) come with G5-1's migration and
  its drain: added in version 83 they would queue every Linear issue with nothing to read the queue.
- **Unique constraints are SQLite's own indexes.** `UNIQUE (…)` in a table is `sqlite_autoindex_<table>_<n>`:
  `code_changes` `_1` is `(account_id, external_id)` and `_2` `(repository_id, number)`; `code_releases` `_2` is
  `(repository_id, tag_name)`. The tests name them so.
- **Two planner traps the tests found.** Q14's comments by time write `+path IS NOT NULL` (or no path filter):
  with a plain `path IS NOT NULL` SQLite takes `code_comments_by_path` keyed on `repository_id` alone and reads the
  repository's whole history. An `agent:*` read ordered `BY id` alone makes SQLite read every revision of the account by
  `code_revisions_by_account` to skip the sort; order by time, as the lane does.
- **Pointer types.** `ENTITY_TABLES` (`src/store/sqlite/entity-types.ts`) gains the eight `code_*` types and
  `tracker_item`, the types the code pointers hold.
- **Recovery** fills the six word indexes from the stored `normalized_text` (how it is made belongs to `save`); the
  two trigram indexes rebuild as every external-content index does.
- **The purge** deletes the mentions and queued texts whose source is a code row of the account. Mentions in other
  texts linked to a purged code row are left to G5-1, which first writes them.
- **Not tested yet:** an older build reading a store with code chunks, since nothing cuts them before G4-5; that test
  moves to G4-5.
- **Pointers that wait.** A code pointer keeps its `_type` and has no `_id` until its target is stored. `store check`'s
  orphan count (`orphanPointers`) now skips a pointer without an id, and an erase detaches such a pointer by clearing
  only its `_id` when its `_type` is `NOT NULL` (`erase-plan.ts`), so the row waits again instead of failing.
  Purging a tracker account sets `to_id` back to `NULL` on other accounts' relations that named its items.
- **What older builds do with version 83.** They open it (additive). Their `store recover` recreates the code word
  indexes empty (no filler): run recover again with this build. Their account purge does not know the code tables, so
  purging an account that holds code rows fails on a foreign key and changes nothing. Recovery does not refill
  `code_mention_pending`; G5-1, which fills it, adds that.
- **Read-only opens migrate a store at version 81 or 82.** Version 83 adds tables, so it is not a version a read goes
  without (`readsWithout`): the first read-only open of an older store migrates it through 83, as for versions 80 and
  81. The tests that pinned "a version 81 store is read as it is" now take that version from `readableThrough()`
  (`readsAsIs()` in `src/testing/older-store.ts`), and a unit test covers the read-without tail on a made-up list.
- **File-size ratchets.** `biome.json` raises the line limits of `schema.ts` (the 16 tables cannot move to a module
  without an import cycle through `accounts`) and `scripts/schema/spec.mjs` (two lines), as the content domain did.

### Implementation notes (port and kit)

The coordinator's G4-2 took the port and the source kit out of G4-3, since the extraction this file calls G4-2 was
done in G2 (2026-12-01):

- **Built.** `src/domain/code.ts` (the records, `CODE_STREAMS`, `CODE_PARTS`, `codeRecordId`, `forbiddenCodeField`
  and `withoutForbiddenCodeFields`, which an adapter runs its answers through; `serviceApiCall` removes only the
  `removedFields` of the `limits` it is given, the same object the CLI gives its `api` group), `src/code/source.ts` (`CodeSource` and its pages and context),
  `src/code/testing/` (`fakeCodeSource`, `exampleCodeRows`, `codeSourceContract`).
- **Exported from `/testing`, not `/code/testing`.** `cli-dev ready` reads both (cli-base `src/dev/ready.ts:94`) and
  requires each code contract only once it is exported, so `codeSourceContract` alone holds no CLI back. The kit is
  `@experimental`, as the tracker's, so the stable API report does not change.
- **Absent and empty.** A part's page has `items` absent when the read was refused (`CodeListPage`): the store keeps
  the old list. `[]` on the last page clears it. The source half is in the contract; the store half waits for
  `codeSyncContract`.
- **A refused repository.** It leaves the repository list, and every other stream in it calls `gap` and gives no rows.
- **Left to G4-3.** `store.code`, `syncCode` and `codeSyncContract`, and the fake's sync faults: `review`, `gc`,
  `removeDuring`, `forcePush`, `deleteRef` (built: [sync engine](#implementation-notes-sync-engine)).

### Implementation notes (store writer and reads)

G4-3 is split in two pull requests, as this file's order allows: `store.code`'s writer and reads first, then
`syncCode`, `finishRound` and `codeSyncContract` (2026-12-01).

- **Built.** `src/store/sqlite/code.ts` (the area and its reads), `code-save.ts` (`save`), `code-queue.ts` (the queue,
  `savePart`, `saveFiles` and the deletion pass), `code-rows.ts` (the upsert, the allow-list and identities).
- **The allow-list.** `save`, `savePart` and `saveFiles` refuse a key no domain type holds, such as a provider's raw
  `node_id`, with `validation_error` and reason `code.unknown-field` (`unknownCodeField`); the source contract checks
  the same. Before that they refuse a patch, a diff hunk or file contents at any depth, with reason
  `code.forbidden-field` (`forbiddenCodeField`), so an adapter that forgot its filter stores nothing.
- **`savePart` takes the queued task**, not a change and a part: the task names both, and its page. The store reads
  the task again and refuses a copy from before a reset (`code.queue`). The part's rows are written at the time its
  first page was read (`part_started_at`); the last page removes the older rows, so a stop between pages keeps the old
  list plus what was read. A refused part (`items` absent) is noted on the task (`error = 'part refused: <part>'`), and
  the task's end then leaves `read_at` and `reviews_read_at` alone. A page that saves clears the task's attempts.
- **Relations** spell their target as above; a comment as a source is `<kind>/<id>`. A relation whose source is not
  stored is skipped, and one the owner or a rule made is never rewritten by a sync. A comment's `review_id` is filled
  only when its review is stored first: a change task reads reviews before comments.
- **A release made again for its tag** is a new id; the old row is marked deleted and its tag becomes
  `<tag>@<its id>`, so `UNIQUE (repository_id, tag_name)` holds.
- **The queue skips** repositories that are not `active` or are deleted. A files task read again from its first page
  is dropped when the revision already has its files, and otherwise starts the list over.
- **A row read again as stored is not changed.** `seen_at` and `read_at` still move, so a second sync of the same
  pages answers 0.
- **Left out here.** The revert and agent rules, chunks, `context`, `stats`, `find`, `nearest`, `ancestry`, `people`
  and the list reads (G4-4, G4-5); forced and unreachable marks, generations and the walks (the second pull request,
  [sync engine](#implementation-notes-sync-engine)).

### Implementation notes (sync engine)

The second pull request of G4-3 (2026-12-01): `syncCode` (`src/code/sync.ts`), `store.code.finishRound` and the walks
(`src/store/sqlite/code-graph.ts`), `codeSyncContract` (`src/code/testing/sync-contract.ts`, exported from `/testing`
beside the source kit, `@experimental`), and the fake's sync faults `review`, `gc`, `removeDuring`, `forcePush` and
`deleteRef`. Where it departs from the text above, or settles what the text left open:

- **The run's order.** Repositories; per repository its refs and changes; the queue across every repository (reviews
  on the clock, change parts, walks and the closing step, then each repository's round end); per repository its
  reviews, comments, releases and relations; file lists last. Relations come after the walks because a relation whose
  source revision is not stored is skipped, and a cursor round never lists it again.
- **Walks start where a head is new.** A ref saved with a head the store lacks queues a walk in the same transaction,
  once per head, not every round: a tag older than the floor costs one request, once. A walk ends on its last page or
  on a page with no new revision; a first page without its start (the source keeps it below the floor), or a 404,
  makes every edge to that start a boundary, and the 404 gives the task up at once.
- **The backfill is done** when no walk waits and no edge above the floor is open; an edge whose parent has a given-up
  walk does not count, so a lost parent never holds the backfill. `--since-time` lower than the stored floor clears the
  boundaries and the done mark, and walks again from every live head the store lacks; a higher one keeps the stored
  floor. Without `--since-time` a first sync reaches 30 days back (`FIRST_FLOOR` in `sync.ts`), so it answers soon;
  each later run whose backfill is done lowers the stored floor by 30 days (`FLOOR_STEP`) through that same path, until
  it reaches 90 days back (`BACKFILL`; owner's ruling NEED-2963, 2026-12-01). The step is taken when a run first reads
  the floor, so one run reads one step; a run whose backfill is not done keeps its floor. A store already at 90 days or
  lower keeps it. `--since-time` replaces the steps. A ref head below the floor is walked again at each step, one
  request each.
- **Generations** are written by `finishRound` once the backfill is done, parents first, then raised upwards where an
  older round arrived below stored rows; a new row is raised too when its stored parent was. A lowered floor clears the
  done mark, so the rows a deeper step stores keep a `NULL` generation (no pruning) and force-pushes are not checked
  until that step is done. Then every head that moved since the last check is checked, also one that moved while the
  step ran (before, the new done mark hid it). A source with `traits.graph: false` gets none.
- **Force-pushes** are checked once per moved head after the backfill is done (the sync state
  `code:graph:<repository>` keeps when the last check ran), by painting both heads newest first by generation, as git
  paints `old..new`. What the old head reaches and no live ref does is marked `unreachable_at`; a head that appears
  or moves clears the marks on what it reaches. A walk past its bound, or an open edge, marks nothing and leaves
  `forced` `NULL`; such a move is not checked again.
- **A repository is never marked deleted.** A repositories pass marks an unlisted one `inaccessible`; a save or a pass
  that lists it again makes it `active` again, except one the owner took out of scope. A name lookup prefers the active
  row. The first pull request marked an unlisted repository deleted; that is changed here.
- **A refused repository** (a gap with no part) is skipped for the rest of the run: its rounds fail without moving a
  cursor, its tasks wait, its passes are held, its round does not end. Its next repositories pass makes it
  `inaccessible`.
- **Passes** run on `passRound`: each ids page marks its rows seen, and the sweep marks what the pass did not see.
  `passRound` still keeps each page's ids in the sync state, as the tracker's pass does, and now keeps the last page
  too (`listed`), so a pass whose end stopped goes on without listing again. A source without `stablePaging` has the
  unlisted rows confirmed with `exists`, at most 50, each from the budget and saved as it is answered (`markGone`);
  more holds the pass (as a pass the sign-in could not read). Nothing is confirmed when `passRound`'s guard will hold
  the pass anyway, or when `--allow-deletions` covers the count. `exists` answers `false` only for a row gone from a
  readable repository; a lost repository throws or calls `gap` (`codeSourceContract` checks it). Refs are never
  confirmed. A source without `exists` sweeps them unconfirmed. Commit and release comments share one weekly pass.
- **A change that answers 404** is not confirmed by the same read: its task notes the 404 and waits for the next run,
  whose read of the task is the `exists` call, so a run of one request still gets there. Gone: marked deleted, its tasks dropped. Still listed:
  an attempt.
- **A run of one request finishes.** A stream whose changes were read and whose pass stopped goes on next run with the
  pass alone (`rounded` in `code:resume`), else each run would spend its one request reading the changes again.
- **Reviews on the clock** take `roundEvery` (an hour by default) over `reviewsEvery` as their share, at least 20.
- **Status** is per repository (`report.repositories`): its status, whether the backfill is done, the queue's waiting
  tasks as `remaining` in `progressOf`'s shape, and the given-up tasks. Gaps are not kept between runs yet.
- **Parts with the card** (2026-12-05, gthb#18). A source that reads a change's parts in the card's request
  (GitHub's GraphQL: 25 pull requests with their parts in one request) sets `CodeChange.parts`, each a complete list.
  `store.code.save` saves them in the card page's transaction through `saveQueuedPart`, for a task that page queued or
  reset, in the task's order up to the first part left out; the drain reads the rest through `part`. A run stopped
  after the cards then leaves no change to read one request at a time.
- **Revision files outside changes.** With `traits.revisionFiles: "outside-changes"` the drain drops, before it takes
  a request from the budget, a files task whose revision a stored change lists or merged as (`dropCoveredFiles`).
  GitHub charges a request a commit for its files; a pull request's files already cover its commits (owner, 2026-12-05).
- **Left to G4-4**: the merge method and the rebase-match rule, release revisions as `contains` relations, and the
  ancestry read. **Left to a later change**: `git log --numstat` from a linked clone.

### Implementation notes (search by words)

The part of G4-5 that makes synced pull requests findable (github-cli issue #17, 2026-12-05): after a complete sync,
107 pull requests could not be found by any local search, since nothing read the word indexes.

- **Built.** `store.code.find` (`src/store/sqlite/code-find.ts`): words over changes (title and body), reviews (body),
  change comments (body) and releases (name and notes), matched as `store.tracker.find` matches (`wordQueryOf`,
  `src/store/sqlite/word-query.ts`, moved out of the tracker's store; respelling over `SOURCE_WORDS.code`). Each
  index is read by `codeWordHitsSql` (`code-queries.ts`, planned by the Q4 case in `code-indexes.test.ts`), its
  candidates checked word by word and ranked in its own order, and the lists merged by reciprocal rank. The `code`
  lane (`src/services/search-all-code.ts`), a `code` kind in `KINDS` and github's entry
  (`kinds: ["tracker", "documents", "code"]`, `opens.code: "pulls show"`), the `code:` ref kind, its summaries reader
  (`ref-summaries.ts`) and `codeReferenceOf` (`ref-arguments.ts`). `oneHitPerItem` moved to `search-all-rank.ts`.
- **The command kit.** `addCodeCommands(program, { app, open, words: { one, many } })` (`src/code/cli/index.ts`)
  mounts `<many> search <words…>` (paged as `issues search`) and `<many> show <owner/name#n | code: ref>`: the change,
  its live reviews and comments from the store, no diff; a review's or a change comment's ref opens its change, a
  release's ref the release. `open` takes a `TrackerRun`, so a CLI passes the one it has. Reads behind `show`:
  `store.code.discussion`, `parentChange`, `release` (`code-discussion.ts`).
- **Words only.** No chunks or vectors: the lane answers `code: { by: "words", meaningSkipped }`. No query fields
  beyond the words, `OR`, `-` and phrases; a field (`from:`, `repo:`) skips the lane with the reason.
- **Left out.** Revisions (their messages would fill each candidate cap, and no command opens one yet) and comments on
  a revision or a release (no command opens them): `find` reads only `commentable_type = 'code_change'`. The trigram
  title pieces (`code_change_titles_fts`) are not read. A comment of a deleted change is still summarised as available.
- **Older builds.** A build without the `code` kind refuses github's stored entry and keeps its own seeded one, so it
  reads github's issues and READMEs as before and no code lane.

### Implementation notes (lists)

The lists cli-core#3778 asks for (github-cli issue #17): in the 2026-12-03 usability study 7 of 14 questions went to the
live `api` group although `sync` had copied the rows.

- **Built.** `store.code.changes`, `revisions` and `releases` (`src/store/sqlite/code-lists.ts`), their SQL built by
  `changesListSql`, `revisionsListSql`, `releasesListSql` and `identitiesSql` (`code-queries.ts`), each planned in
  `code-indexes.test.ts` ("the lists' routes"). `addCodeCommands` mounts `<many> list`, and `revisions`/`releases`
  options mount the host's words for them (gthb: `commits list`, `releases list`); a host that names neither has no
  such command. Each row carries its `code:` ref; `<many> show` opens a change's and a release's.
- **Query terms, not flags.** The issue asked for `--state`, `--author`, `--since`, `--until` and `--repo`; WC-CMD-12
  and WC-CMD-20 filter a list by its query, so the fields are this page's: changes take `repo:`, `state:`
  (repeatable), `author:`, `created:`, `updated:` and `merged:`; revisions `repo:`, `author:`, `date:` (committed) and
  `path:`; releases `repo:` and `date:` (published). A time takes the query language's dates and ranges, and the
  answer's `meta.windows` gives each window in UTC (WC-TIME-5). `owner/name` and a path hold `/`, which starts a
  pattern, so they are written in quote marks; a repository's name alone needs none.
- **Every repository or one.** No `repo:` reads the account's live, active repositories, as `find` does; a named one
  is read whatever its status. A repository or an author no row has is refused with `code.reference` and the names
  the copy holds. An author is an identity by login in any letter case, the provider's id or an e-mail in any letter
  case (a signature's key is its address in lower case); a commit signed by no account of the host shows its
  signature's name. Changes come newest change first, or newest merge first with `merged:`.
- **No new index.** `code_changes_by_status` serves a repository and its states, `_by_author` an author (the
  repositories then a filter beside it, `+x.repository_id`: SQLite read the repositories' index first otherwise),
  `_by_merged` a merged window (the list names the account for it); `code_revisions_by_time` and `_by_author`, and
  `code_releases_by_time`, the account a filter there (`+x.account_id`: SQLite read the whole account's revisions
  otherwise). A list with no filter reads the repositories' rows and sorts them for the page; what that costs at the
  review's scale is not measured yet.
- **Paths as the sync keeps them.** `path:` reads a revision's own files and, for a revision with none, the files of a
  change that holds it or merged as it: a source with `revisionFiles: "outside-changes"` reads no files for those
  (`dropCoveredFiles`). Such a commit matches by its pull request's files, a superset of its own. A path is one range
  on the path indexes (`src/auth` to `src/auth0`) with `src/auth.ts` and the like filtered out after it; a file's
  `old_path` is not read.
- **What the copy does not reach.** A revisions list says in `missing` when a repository's history is still being
  read, and when its window starts before the oldest commit the walks reached (`backfill_from`; gthb's first sync
  walks 30 days back).
- **Left out.** `ref:` (a branch's commits needs the ancestry walk), `review:`, `agent:`, `mentions:` and the other
  fields above; `merged:yes|no` (`state:merged` says it); an author for releases.

## Other providers

What each system changes. Hedges: a review read the vendors' docs for these points; this page has not checked them
again, and each provider's CLI checks them before it is built.

- **GitLab**: project paths hold subgroups (up to 20 levels, hedge), so a repository's `full_name` and a `code-ref`
  value keep the full path. Merge requests are `!n`, issues `#n`: two sequences. Approvals have no id and can be
  withdrawn: an approval is a review with `external_id = approval:<user id>` and `status = 'approved'`, read in full
  with the merge request, and a withdrawn one is marked deleted by that full read. There is no project-wide "notes
  since" list, so a merge request's notes come only from its `part` read, which the queue already handles. A merge
  request's diff versions are not modelled in v1.
- **Gerrit**: a change has patch sets; each patch set is a commit, a revision of the change listed in
  `code_change_revisions`. A vote (`ApprovalInfo`) has no id, and one submission can set several labels, so a review
  row is a change message (`ChangeMessageInfo`, which has an id) and its votes go in `metadata`; `status` follows the
  `Code-Review` label. Change-level comments (`/PATCHSET_LEVEL`) store `path` `NULL`, outside the path index.
- **Mercurial**: a changeset has a 40-hex node id (the `external_id`) and a local number that differs between clones
  (`metadata`). Two parents at most. A named branch is a property of each changeset and can have several heads: each
  head is its own ref row (`branch:<name>:<head node>`, `name` the branch). Bookmarks and tags are refs. With the
  evolve extension a rewritten changeset becomes obsolete and hidden: it gets `unreachable_at`, as a force-pushed
  commit does.
- **Subversion**: a revision is a number, global to the repository; its `svn:log`, `svn:author` and `svn:date` can be
  changed later (revision properties), which `save` handles. A branch is a copy of a path, not a line in a graph:
  the parent of a revision on a branch is the branch's previous revision, a branch's first revision has its copy
  source as parent, and merges live in `svn:mergeinfo`, not in parents. So only the history inside one branch is a
  graph; "B contains A" across branches is not answered from parents. Numeric ids match exactly, never as a prefix.
- **Perforce**: a pending changelist gets a new number when it is submitted, so only submitted changelists are
  revisions, by their submitted number; `p4 change -f` can edit one after the fact. History is per file (`p4
  integrated`), with no parents between changelists: a Perforce source has `traits.graph: false`, stores no parents
  and answers no graph question. A Swarm review has its own id: the review is the change, and its votes are reviews.

## Open questions

Each with the answer this page assumes.

1. **The commit graph's generation**: corrected commit dates, computed once the backfill is done, with no cap on
   future dates, instead of the plan's topological levels.
2. **GitHub's external id**: REST id with `node_id` beside it. To check against GitHub's docs on global node ids
   before the schema PR. The search fold key carries the host either way.
3. **Comments' parents**: change, revision, release, with `kind` in the key and the ref, and a review linked by
   `review_id`, not a parent.
4. **A signature and a provider user**: joined only when the provider says so, never by address (WC-DATA-6); the
   `same-user` relation carries `method`, `confidence`, `author`.
5. **The `tracker-key` lookup**: a `key_folded` column on `tracker_items` with its index, agreed with the tracker's
   builders.
6. **Revisions' chunks**: only revisions with a body, measured in cli-testing before PR 5.
7. **Labels and milestones on changes**: left out of v1; a `code_change_labels` table if the vocabulary review keeps
   `label:` for pulls.
8. **The sync extraction's order with G2**: whoever lands first extracts `src/sync/rounds.ts`, with the id pass's
   state as `{ started, page }` plus a listed mark, not a growing JSON list.
9. **A code source from a manifest**: later, if a second code host could use it.
10. **`cli-dev ready`**: settled by cli-base #778: a `- **Kinds:**` line in DESIGN.md, not the provider registry.

11. **Refs**: `code:<provider>/<account>/<type>/<repository>/<id>`, a comment's kind in its type; checked against G3's
    final shape for `tracker:` so the two read alike.
12. **Hit kind names** in `search all`: G1's vocabulary review may rename them.
13. **Child lists without `account_id`**, replaced whole when read in full (multi-page ones kept until the last page),
    kept when absent, deleted through their parent in a purge.
14. **Rebase matching** by first-parent walk, title and author: a rule with WC-DATA-6's ambiguity guard; a provider
    that names each landed sha later replaces it.
15. **Subversion across branches**: whether `contains:` should read `svn:mergeinfo` later, or stay per branch.
16. **Defaults taken without the owner** (night mode, each a constant, reversible): `reviewsEvery` 6 hours, 3
    attempts before a task is given up, 1,000 revisions for a force-push walk, 100,000 rows for a graph walk and a
    release walk, refs passes never held.
17. **Graph answers during a backfill** do not prune, so a long backfill makes `contains:` and force-push detection
    unavailable until it is done. Assumed acceptable for v1; a partial computation is the alternative if the owner's
    repositories never finish a backfill.
18. **More defaults** (merge gate, night mode): at most 3 resets of a change's task, at least 20 review re-reads a
    round, and a walk that saves nothing marks its parent a boundary.


## Review answers

Two independent reviews of this page (2026-12-01) were applied: Review A against the standards, cli-core's code and
vendor docs (A1–A29), Review B by running the DDL on a synthetic store (B1–B10). Each claim about cli-core's code was
checked at `5c8c0fdf7` before the change. Not done as asked, and why:

- **A16, `code_relations` as `<noun>able_type`/`_id`.** A relation has two ends, and one noun cannot name both. The
  store's own convention allows `<name>_type`/`<name>_id` ([schema.md](../storage/schema.md#conventions)), and
  `links` and `mentions` already use `from_`/`to_` and `source_`/`target_`, so `from_type`/`to_type` stay. The rest
  of A16 (`status`, WC-DATA-6 fields, the host in the fold key) is done.
- **B10, stopping the ancestry walk early.** SQLite runs a recursive CTE to its end under `EXISTS`, as the review
  measured; the page now says so, adds the cap and the boundary to the SQL, and states the measured cost instead.
  An early stop needs the walk in TypeScript, step by step; it is left to slice 7's measurement.
- **A15 with a third index.** Not added: the time-first route over the existing indexes answers narrow windows (B9's
  0.6 ms), and the biggest table keeps one path index.
- **A28, A29** are notes, taken in the text (child-list practice cited; code mentions queued by triggers).

A re-review at `87b6feeb4` (C1–C19) was applied the same way. What was cut for simplicity, and what was not done as
asked:

- **`WITHOUT ROWID` is dropped (C16).** Its gain was modest and partly `VACUUM`; keeping it would need hand-written
  SQL outside Drizzle and a change to `store recover`. `revision_id` at the end of the path index gives the covering
  read it was for.
- **No staging table for multi-page parts (C8)**: the old rows stay until the last page, marked by `read_at`; a
  reader may see the old and the new list together for a while, never fewer rows.
- **No first-seen cap on generations (C11)**: dropped, as measured it did nothing.
- **Generations only after a done backfill (C10)**, instead of per run or per page: the fewest writes; the cost is
  no pruning until then (open question 17).
- **`key_folded` as a generated column (C14)**: no trigger, no backfill, nothing an older build can leave empty.
- **Q13 is stored, not walked at read (C18)**: the review asked for the v1 SQL. A recursive SQL set difference has no
  bound short of the root; the bounded form is git's two-sided paint, which needs a priority order SQL cannot keep, so
  it is TypeScript run once per release, and Q13 reads the stored relations by index. The SQL of the read is the
  route in the Q table.
- **The `revision` mention keeps two rules (C12)**: candidates are written in code texts only, where they are few and
  near their revisions; in messages they still need a stored revision first, so prose hex words make no rows.
- **Refs get no guard (C17)**, rather than another threshold: a wrong mark costs nothing.

