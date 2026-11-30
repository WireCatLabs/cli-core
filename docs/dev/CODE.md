# Code

**Status: design, not built.** Nothing on this page exists in `src/` yet. It settles the provider-neutral code domain
that a code-host CLI (github-cli first, then GitLab, Gerrit, Mercurial, Subversion, Perforce) writes an adapter for:
the tables, the indexes, search, the port, the sync engine, the contract kit and the commit graph. It answers gap
items G4, G14 and the cli-core part of G5 of the
[GitHub CLI plan](https://github.com/WireCatLabs/cli-private/blob/main/plans/2026-12-01-github-cli/plan.md) (sections
5.1–5.4, 6.2, 7 and 10). The [owner's ruling NEED-2953](https://github.com/WireCatLabs/cli-private/blob/main/plans/2026-12-01-github-cli/plan.md#13-owners-decisions)
is fixed: code is its own domain, never tracker kinds.

Code references are `path:line` at cli-core `5c8c0fdf7` (3.8.1), always with the symbol's name, since lines move;
cli-base references are at `69f6243`.

## The domain

A repository holds revisions, refs, changes and releases. A change has its files, its revisions, reviews and
comments. The store uses these neutral nouns, so a GitLab merge request and a Gerrit change land in the same rows as a
GitHub pull request; each CLI keeps its service's own words in its commands (`pulls` in gthb).

| Store noun | GitHub | GitLab | Gerrit | Mercurial | Subversion | Perforce |
|---|---|---|---|---|---|---|
| repository | repository | project | project | repository | repository | depot or stream |
| revision | commit | commit | patch set | changeset | revision (a number) | changelist |
| ref | branch, tag | branch, tag | branch | bookmark, branch, tag | branch or tag path | stream, label |
| change | pull request | merge request | change | — | — | shelved changelist / review |
| review | review | approval, review | vote | — | — | review |
| comment | conversation, review, commit comment | note, discussion | comment | — | — | comment |
| release | release | release | — | tag | — | label |

Only GitHub's column is checked, against GitHub's REST docs, by the plan's research. Every other column is a hedge
from general knowledge, checked when that provider's CLI is built ([Other providers](#other-providers)).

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
`external_id` unique with `account_id` (or with its container), a second provider id in a named column, the
provider's times as `external_created_at`/`external_updated_at`, `seen_at` for the last sync that returned the row,
`deleted_at` only for "gone at the source", polymorphic pairs as `<noun>able_type`/`<noun>able_id` with singular
table names, every foreign key and pair indexed, `metadata` JSON only for what is never filtered. The tracker's
`source_created_at` and `synced_at` are its old names and are not copied (WC-DATA-4).

Every record a provider names (repository, identity, ref, revision, change, review, comment, release, relation)
carries `account_id`, so one profile's deletion pass and purge never touch another's rows (plan 4: the account is host
+ user + resource owner). **Child lists do not**, on purpose: `code_ref_heads`, `code_revision_parents`,
`code_revision_files`, `code_change_files` and `code_change_revisions` have no `account_id`, `external_id` or
`deleted_at`. They have no identity at the provider; they reach the account through their parent and go with it in a
purge. A revision's lists never change. A change's files and revisions are a snapshot of the change as last read,
replaced whole in the save of the change, the one place the code domain removes rows itself: the provider's own
current list is the fact, and a file a later push took out of a pull request is not "gone at the source". This
departs from plan 4 and 5.1, which put `account_id` and `deleted_at` on every row (open question 13).
`provider` is on the repository only: every other row reaches it through `repository_id`, and a column copied to each
row would be one more thing to keep in step.

### Repositories, identities, refs

```sql
CREATE TABLE code_repositories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  provider TEXT NOT NULL,                 -- github, gitlab, gerrit, hg, svn, p4: the registry name
  external_id TEXT NOT NULL,              -- GitHub: the REST numeric id, as text
  node_id TEXT,                           -- GitHub's GraphQL id; the second provider id (WC-DATA-3)
  host TEXT NOT NULL,                     -- github.com, a GitHub Enterprise or GitLab host
  full_name TEXT NOT NULL,                -- org/app as the provider names it now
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
  scope_state TEXT NOT NULL DEFAULT 'active', -- active, inaccessible, out-of-scope
  scope_changed_at INTEGER,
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
  external_id TEXT NOT NULL,              -- the provider's user id; email:<address> or name:<name> for a signature only
  kind TEXT NOT NULL,                     -- user, bot, signature
  login TEXT,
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
  external_id TEXT NOT NULL,              -- the full name: refs/heads/main, refs/tags/v2.4, a branch path, a stream
  kind TEXT NOT NULL,                     -- branch, tag, bookmark, stream, label
  name TEXT NOT NULL,                     -- main, v2.4
  head_revision_external_id TEXT,
  head_revision_id INTEGER REFERENCES code_revisions(id), -- null while that revision is not stored
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,                     -- the ref is gone at the source; its head history stays
  UNIQUE (repository_id, external_id)
);
CREATE INDEX code_refs_by_head ON code_refs (head_revision_id);

CREATE TABLE code_ref_heads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref_id INTEGER NOT NULL REFERENCES code_refs(id),
  revision_external_id TEXT NOT NULL,
  revision_id INTEGER REFERENCES code_revisions(id),
  observed_at INTEGER NOT NULL,           -- when a sync first saw this head; the provider has no such time
  ended_at INTEGER,                       -- when a sync saw the ref move on, or gone
  forced INTEGER,                         -- 1: the next head does not descend from this one; null: unknown yet
  created_at INTEGER NOT NULL
);
CREATE INDEX code_ref_heads_by_ref ON code_ref_heads (ref_id, observed_at DESC);
CREATE INDEX code_ref_heads_by_revision ON code_ref_heads (revision_id);
```

- **External ids.** GitHub's REST `id` is the `external_id` and `node_id` gets its own column. The REST id is what the
  REST-first sync reads on every row (plan 7), and GitHub has changed its GraphQL id format before (legacy to "next"
  global ids), so a node id is the less stable key. Hedge: from GitHub's docs as the plan's research read them, not
  re-checked here (open question 2).
- **Removal states.** `deleted_at` is set only when the provider says the repository is gone, which GitHub does not:
  a deleted and a no-longer-visible private repository both answer 404. So a 404 or 403 sets `scope_state =
  'inaccessible'`, `repos remove` sets `'out-of-scope'`, and neither marks a child row. Reads join the repository and
  keep `scope_state = 'active'` unless asked otherwise (`status` shows the others). A repository listed again is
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
  files_state TEXT NOT NULL DEFAULT 'none', -- none, complete, truncated (the provider's cap)
  files_source TEXT,                      -- clone, provider
  generation INTEGER,                     -- corrected commit date (The commit graph); null: not computed yet
  agent TEXT,                             -- claude-code, codex, copilot, devin, cursor, other-bot; null: unknown
  agent_model TEXT,
  agent_evidence TEXT CHECK (agent_evidence IS NULL OR json_valid(agent_evidence)),
  unreachable_at INTEGER,                 -- a reachability check found no ref holding it (force-push)
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)), -- trailers, signature state
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (repository_id, external_id)
);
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
  PRIMARY KEY (revision_id, position)
);
CREATE INDEX code_revision_parents_by_parent ON code_revision_parents (parent_id);
CREATE INDEX code_revision_parents_unresolved ON code_revision_parents (repository_id, parent_external_id)
  WHERE parent_id IS NULL;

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
  ON code_revision_files (repository_id, path, committed_at DESC, author_identity_id);
CREATE INDEX code_revision_files_by_author ON code_revision_files (author_identity_id);
```

- `committed_at` and `author_identity_id` are copied onto each file row so Q1, Q7, Q14 and Q19 are answered from the
  path index alone (a covering index), without reading a revision per file. A revision is immutable at the source, so
  the copies never drift; the only rewrite is an identity merge (open question 4), which updates both tables in one
  transaction.
- No `account_id` on file rows and no index that leads with it. Repositories are chosen one by one (`repos add`), so
  an account holds few; a query without `repo:` runs the same index once per live repository
  (`repository_id IN (…)`, which SQLite turns into one index search per value). One index instead of two on the
  biggest table.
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
  number INTEGER NOT NULL,                -- #431; Gerrit's change number
  title TEXT NOT NULL,
  title_folded TEXT NOT NULL,
  body TEXT,
  normalized_text TEXT NOT NULL,
  state TEXT NOT NULL,                    -- open, closed, merged
  draft INTEGER NOT NULL DEFAULT 0,
  review_decision TEXT,                   -- approved, changes-requested, review-required; null: none given
  author_identity_id INTEGER REFERENCES code_identities(id),
  source_ref TEXT,                        -- the branch it comes from
  source_repository_external_id TEXT,     -- a fork's repository
  source_revision_external_id TEXT,       -- the head revision
  target_ref TEXT,
  target_revision_external_id TEXT,       -- the base revision
  merge_revision_external_id TEXT,        -- the merge, squash or rebase result on the target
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
  files_state TEXT NOT NULL DEFAULT 'none',     -- none, complete, truncated (GitHub: 3,000 files)
  revisions_count INTEGER,
  revisions_state TEXT NOT NULL DEFAULT 'none', -- none, complete, truncated (GitHub: 250 commits)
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
CREATE INDEX code_changes_by_state ON code_changes (repository_id, state, external_updated_at DESC);
CREATE INDEX code_changes_by_author ON code_changes (author_identity_id, external_created_at);
CREATE INDEX code_changes_by_merger ON code_changes (merged_by_identity_id);
CREATE INDEX code_changes_by_agent ON code_changes (account_id, agent, external_created_at) WHERE agent IS NOT NULL;
CREATE INDEX code_changes_by_merged ON code_changes (account_id, merged_at) WHERE merged_at IS NOT NULL;
CREATE INDEX code_changes_by_merge_revision ON code_changes (repository_id, merge_revision_external_id)
  WHERE merge_revision_external_id IS NOT NULL;

CREATE TABLE code_change_files (
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  position INTEGER NOT NULL,
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  path TEXT NOT NULL,
  old_path TEXT,
  status TEXT NOT NULL,
  additions INTEGER,
  deletions INTEGER,
  PRIMARY KEY (change_id, position)
);
CREATE INDEX code_change_files_by_path ON code_change_files (repository_id, path, change_id);

CREATE TABLE code_change_revisions (
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  position INTEGER NOT NULL,              -- the change's order of its revisions
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
  revision_external_id TEXT NOT NULL,
  revision_id INTEGER REFERENCES code_revisions(id),
  PRIMARY KEY (change_id, position)
);
CREATE INDEX code_change_revisions_by_sha ON code_change_revisions (repository_id, revision_external_id);
CREATE INDEX code_change_revisions_by_revision ON code_change_revisions (revision_id);

CREATE TABLE code_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  change_id INTEGER NOT NULL REFERENCES code_changes(id),
  external_id TEXT NOT NULL,
  author_identity_id INTEGER REFERENCES code_identities(id),
  state TEXT NOT NULL,                    -- approved, changes-requested, commented, dismissed, pending
  body TEXT,
  normalized_text TEXT NOT NULL,
  revision_external_id TEXT,              -- the revision it was given on
  submitted_at INTEGER,
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, external_id)
);
CREATE INDEX code_reviews_by_change ON code_reviews (change_id, submitted_at);
CREATE INDEX code_reviews_by_author ON code_reviews (author_identity_id, submitted_at);
```

A change's three ways to its revisions stay apart (plan 5.1): `code_change_revisions` lists the revisions the change
holds; `merge_revision_external_id` is what landed on the target (a squash revision is a different sha); a revision's
own change is found through either. The `*_external_id` columns keep a revision that is not stored yet (slice 2
syncs changes before slice 3 syncs revisions), and `revision_id` fills in when it arrives.

### Comments, releases, relations

```sql
CREATE TABLE code_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  repository_id INTEGER NOT NULL REFERENCES code_repositories(id),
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
  path TEXT,                              -- a line comment's file; the rest of the anchor follows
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
  UNIQUE (account_id, commentable_type, external_id)
);
CREATE INDEX code_comments_by_parent ON code_comments (commentable_type, commentable_id, external_created_at);
CREATE INDEX code_comments_unresolved ON code_comments (account_id, commentable_type, commentable_external_id)
  WHERE commentable_id IS NULL;
CREATE INDEX code_comments_by_review ON code_comments (review_id);
CREATE INDEX code_comments_by_path ON code_comments (repository_id, path, external_created_at) WHERE path IS NOT NULL;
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
  draft INTEGER NOT NULL DEFAULT 0,
  prerelease INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER,
  external_created_at INTEGER,
  revisions_state TEXT NOT NULL DEFAULT 'none', -- none, complete, truncated: the compare with the release before
  url TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (account_id, external_id)
);
CREATE INDEX code_releases_by_tag ON code_releases (repository_id, tag_name);
CREATE INDEX code_releases_by_time ON code_releases (repository_id, published_at DESC);
CREATE INDEX code_releases_by_author ON code_releases (author_identity_id);

CREATE TABLE code_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,                     -- closes, duplicate-of, review-requested, contains, reverts, same-user
  from_type TEXT NOT NULL,                -- code_change, code_revision, code_release, code_comment, code_review
  from_id INTEGER NOT NULL,
  to_type TEXT NOT NULL,                  -- a code_* table, tracker_item, code_identity
  target_external_ref TEXT NOT NULL,      -- the target as the source named it (below)
  to_id INTEGER,                          -- null until the target is stored
  source TEXT NOT NULL,                   -- provider (the API said it), trailer, rule
  evidence TEXT,                          -- why a rule made it: "Revert \"…\"" title, This reverts commit <sha>
  external_created_at INTEGER,
  seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,                     -- the provider stopped reporting it: a review request withdrawn
  UNIQUE (from_type, from_id, kind, to_type, target_external_ref)
);
CREATE INDEX code_relations_by_target ON code_relations (to_type, to_id, kind) WHERE to_id IS NOT NULL;
CREATE INDEX code_relations_unresolved ON code_relations (account_id, to_type, target_external_ref)
  WHERE to_id IS NULL;
```

- **One comments table, one parent pair.** A comment hangs under the thing it is written on: a change (conversation
  and line comments alike), a revision (commit comments) or a release. A review is not a parent: a line comment
  submitted with a review points at it through `review_id`, and the review's own text is the review row. So "every
  comment of PR #431" is one index search on `code_comments_by_parent`, not two. The plan's list named `review` as a
  parent; this is narrower on purpose, and a provider whose comments truly hang under a vote (Gerrit, hedge) still
  fits through `review_id`. `commentable_external_id` keeps a comment that arrives before its parent (repo-wide
  `pulls/comments?since=` does that), and the pair fills in when the parent is saved.
- **Unique per parent type**: GitHub's issue comments, review comments and commit comments are three id spaces
  (hedge), so `external_id` is unique with the type.
- **`target_external_ref`** is the target in a fixed spelling per `to_type`: a code row by `<repository external
  id>/<external id>` (a revision: `<repository external id>/<sha>`), a tracker item by `<provider>/<account external
  id>/<kind>/<external id>` (the `tracker:` ref without its prefix, as G3 settles it), an identity by its
  `external_id`. A save resolves what it can at once, and every save of a code row or a tracker item fills `to_id` on
  the unresolved relations that name it (`code_relations_unresolved`), as `record_relations` does for records
  ([schema.md](../storage/schema.md#record_relations)).
- **Why not `links` or `record_relations`.** `links` is the owner's graph: `confirmed`, `author`, owner-wins rules,
  and ends that are entities (persons, tasks, projects). Code relations are a source's own facts, rewritten by every
  sync, removed by its deletion pass per account and repository, and numerous (a release `contains` thousands of
  revisions). `record_relations` points only at `records`. A table of its own keeps both untouched.
- **Kinds.** `closes` (change → tracker item: GitHub's `closingIssuesReferences`), `duplicate-of`,
  `review-requested` (change → identity), `contains` (release → revision, from the compare or the clone), `reverts`
  (revision or change → revision or change, from the provider or the rule below), `same-user` (code identity →
  tracker item of kind `user`, see [Identities and people](#identities-and-people)). A new kind is one value; the
  column is open-ended.
- **Reverts by rule.** A revision whose message holds `This reverts commit <sha>` (git's own text) or a change
  titled `Revert "<title>"` with its body naming `#<n>` gets a `reverts` relation with `source = 'rule'` and the
  matched text in `evidence`. `reverted:yes` reads it (Q10).

## Indexes and the questions they serve

Every index above exists for one or more of the plan's questions. The table names the query each serves; Q15, Q16 and
Q18 are answered by tables outside this domain and need no code index.

| Q | Query, in short | Index |
|---|---|---|
| Q1 | revisions touching `src/auth/` in 3 months | `code_revision_files_by_path` (range on path, then time) → revisions by id → `code_change_revisions_by_sha`, `code_changes_by_merge_revision` → `code_relations` from the change |
| Q2 | changes that may have brought in a bug | `code_change_files_by_path` for the paths the issue names; `code_changes_by_merged`; `code_relations_by_target` for later reverts |
| Q3 | agents' work this week | `code_changes_by_agent`, `code_revisions_by_agent` (partial: most rows have no agent) |
| Q4 | search | the word indexes and chunks ([Search](#search)) |
| Q5 | everything about one change | `UNIQUE (repository_id, number)`, `code_reviews_by_change`, `code_comments_by_parent`, the change revisions' primary key, `code_relations` both ways, `mentions (target_type, target_id)` |
| Q6 | what is in flight for `ENG-214` | `mentions (kind, value)` (exists) |
| Q7 | who knows `src/billing/` | `code_revision_files_by_path`, covering: path range, time, author, grouped by author |
| Q8, Q9 | shas from `git log -L` or `blame` → change | `UNIQUE (repository_id, external_id)` with a prefix range, `code_change_revisions_by_sha`, `code_changes_by_merge_revision` |
| Q10 | agent changes reverted within 7 days | `code_changes_by_agent` → `code_relations_by_target` kind `reverts` |
| Q11 | review latency and cycle time | `code_changes_by_merged`; the times are columns of the row |
| Q12 | open changes waiting for my review | `code_relations_by_target` (`to_type = 'code_identity'`, kind `review-requested`) → changes by id, `state = 'open'` |
| Q13 | what went into a release | `code_releases_by_tag` → `code_relations` from the release, kind `contains` → `code_change_revisions_by_revision` → `closes` |
| Q14 | hot files | `code_revisions_by_time` → file rows by their primary key; `code_comments_by_path` for review comments |
| Q15 | what a repository is | `code_repositories_by_name`; the README is a document |
| Q16 | why an issue was closed | tracker rows; the closing change by `code_relations_by_target` (`to_type = 'tracker_item'`) |
| Q17 | who proposed this in review | the comments' word index, then Q5 |
| Q18 | the board | tracker rows; a card's change by `UNIQUE (account_id, external_id)` |
| Q19 | which commit changed the setup docs | `code_revision_files_by_path` with `path = 'README.md'` |

**A path is a range.** `path:src/auth/` reads `path >= 'src/auth/' AND path < 'src/auth0'` (the last character plus
one), which the index serves as one range. A `GLOB` prefix would use the index too (`query-filter.ts` builds its
prefixes so), but a path may hold `*`, `?` or `[`, which a pattern must escape and a range never needs, so the range
is spelled out. `path:src/auth` without a slash
means the file and the folder: `path = 'src/auth' OR (path >= 'src/auth/' AND path < 'src/auth0')`, two ranges.
Paths compare as bytes (`BINARY`), as git stores them. A pattern with `*` inside is a later step.

**A revision prefix is a range too**: `a1b2c3d` reads `external_id >= 'a1b2c3d' AND external_id < 'a1b2c3e'` on
`UNIQUE (repository_id, external_id)`. Two matches are refused with both as `candidates`; a prefix shorter than 7
characters is refused.

### The index contract tests

`src/store/code-indexes.test.ts` holds one case per question. The SQL of every `store.code` read is built by exported
pure functions in `src/store/sqlite/code-queries.ts`, as `withQuerySelection` builds a selection's
(`src/store/query-selection.test.ts:145`), so the test plans the exact text the store runs.

- **A synthetic store, seeded once per file**: `seedCodeStore(context, shape)` writes two accounts, three
  repositories in one, 5,000 revisions with three files each over a folder tree, 400 changes, their reviews, comments,
  relations and releases, from a fixed seed, in the test sandbox ([TESTING.md](TESTING.md)), never the owner's store (WC-STORE-14). The rows
  are made up from scratch: no real repository's names or messages.
- **Each case asserts the answer and the plan**: the rows the question must return (Q2 asserts its order), and that
  `EXPLAIN QUERY PLAN` names the planned index with no `SCAN` of `code_revision_files`, `code_revisions`,
  `code_changes`, `code_comments` or `tracker_items`, the pattern `src/store/reported-relations.test.ts:160-185`
  uses. Q1 and Q7 run twice: with `repo:` and without (one search per repository).
- **Plans, not timings.** Timings on a bigger seeded store go to cli-testing under
  `performance/code/indexes/` (WC-TEST-20).

## Search

**Word indexes, one per corpus.** Each text table gets a contentless word index over its `normalized_text`, rowid =
the row's id, the shape of `tracker_item_words` (`scripts/schema/tracker.mjs:31`): `code_change_words`,
`code_review_words`, `code_comment_words`, `code_revision_words`, `code_release_words`, `code_repository_words`, each
with its `_vocab`; and a trigram index over change titles and repository names (`code_change_titles_fts`,
`code_repository_names_fts`), as `tracker_item_titles_fts`. The schema's rule is one index per corpus; here each
table is a corpus. One index shared by the six tables would need one rowid space (a side table of texts kept in step),
and its 2,000-candidate cap would fill with commit messages, which outnumber changes by tens to one, so a change that
holds the words would be cut. Six indexes give each kind its own candidates; the lane fuses them.

**`store.code.find`** matches words as `store.tracker.find` does (`src/search/word-match.ts`; same stems, prefix
rule, `exact`, `capped`, `anyWord`), per kind, then by rank across kinds.

**Chunks** (`chunks.chunkable_type`): `code_change` (title and body), `code_review` (body after its change's
`#<number> <title>`), `code_comment` (body after its parent's title, and the path for a line comment), `code_revision`
(the message), `code_release` (name and notes). Repositories have none: the README is a document and carries the
meaning. As for tracker comments, a text shorter than `SHORTEST_EMBEDDED_COMMENT`
(`src/store/sqlite/tracker-chunks.ts:22`) has no chunk (`LGTM`, `+1`), and only the embedded text has the parent
in front. The chunk writer follows `trackerChunkWriter` (`src/store/sqlite/tracker-chunks.ts:83`): rewrite on a
title or text change, drop vectors no other chunk holds after the new chunks are in. Embedding runs local only,
newest first, within the run's existing cap (`sync --embed`); revisions come last, since their count is the largest
(open question 6).

### The code lane in `search all`

A new resource `code` in `RESOURCES_SEARCHED` (`src/services/search-all.ts:73`) and a new kind `code` in `KINDS`
(`src/domain/providers.ts:6`). The lane reads every account whose provider entry holds `code` (`holdsKind`,
`src/domain/providers.ts:337`), so github-cli's entry (G9) must say `kinds: ["tracker", "documents", "code"]`; that is
one line in G9's PR, written by its owner.

- **Ranking** is the tracker lane's (`trackerLane`, `src/services/search-all-tracker.ts:85`): words, and meaning
  through `store.code.nearest` when the query allows it, fused by reciprocal rank (`fusedLane`,
  `src/services/search-all-rank.ts:47`). The fused list joins the other lanes in `oneList`
  (`src/services/search-all-rank.ts:78`) like any lane, so code and tracker hits interleave by rank, and an issue and
  the change that closes it can sit side by side. The lane answers `code: { by, meaningSkipped? }` as the tracker
  lane answers `tracker`.
- **Folding**: GitHub's ids name one row across accounts of a host, so with `globalItemIds: true` two profiles' copies
  of one change fold into one hit, as issues do. `oneHitPerItem` (`src/services/search-all-tracker.ts:40`) is private
  today; it moves to `search-all-rank.ts` and both lanes call it. The fold key is `[provider, type, repository
  external id, external id]`.
- **Hit kinds**: `change`, `review`, `code_comment`, `revision`, `release`. A change is titled `org/app#431 <title>`,
  a revision `org/app@a1b2c3d <title>`. Title and excerpt are untrusted.
- **Refs** are `code:<provider>/<account>/<type>/<repository>/<id>`, each part URL-encoded as `chat:` does
  (`encoded`, `src/domain/references.ts:83`): `type` one of `repository`, `revision`, `ref`, `change`, `review`,
  `comment`, `release`; `repository` the repository's `external_id`; `id` the row's `external_id` (a sha, a ref's
  full name). A repository's own ref has four parts. The repository part is always there because a sha means
  nothing without it, and one shape for every type is simpler to parse than a rule per type. The kind is one row in
  `REF_KINDS` (`src/domain/references.ts:120`), added after G3's `tracker:` row lands and in its shape; `opens`
  per type follows whatever G3 settles for tracker refs (WC-CMD-31: every printed ref is accepted back, by
  `show`, `context` and `search all`'s callers alike). A comment's ref takes its parent type into the id
  (`change:<id>`), since comment ids are unique per parent type.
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
| `is:` | the kind (`change`, `revision`, `review`, `comment`, `release`) and a change's `open`, `closed`, `merged`, `draft` | kind, `state`, `draft` |
| `review:` | `approved`, `changes-requested`, `review-required`, `none` | `review_decision` |
| `review-requested:` | an identity, `me` | `code_relations` kind `review-requested`, live |
| `merged:` | a date range, or `yes`/`no` | `merged_at` |
| `created:` | a date range | `external_created_at` |
| `date:` | when it happened: a revision's `committed_at`, a change's or a comment's `external_created_at`, a review's `submitted_at`, a release's `published_at` | that column |
| `mentions:` | a value found in the text that resolves: `ENG-214`, `org/app#12`, a sha | `mentions` |
| `reverted:` | `yes`/`no` | `code_relations` kind `reverts`, to it or to its merge revision |
| `state:` | the tracker field, for changes | `state` |
| `range:`, `contains:` | later, with the graph queries: `main..feature`, a revision | the graph |

A name no row has is refused with `code.reference` and the nearest names, never answered with an empty list (as
`tracker.reference`). A CLI maps its words to these: gthb's `pulls list` means `is:change`. Labels and milestones on
changes are left out of v1 (open question 7).

## The port

```ts
export type CodeStream =
  | "repositories" | "refs" | "revisions" | "changes" | "reviews" | "comments" | "releases" | "relations"

export interface CodeScope { repository: string | null }   // null: the account itself (repositories)

export interface CodeSource {
  readonly provider: string
  readonly traits: { streams: readonly CodeStream[]; vcs: "git" | "hg" | "svn" | "p4"; caps?: CodeCaps }
  /** The scopes of a stream: every chosen repository, or the account for `repositories`. */
  scopes(stream: CodeStream, context?: CodeCallContext): Promise<CodeScope[]>
  changes<S extends CodeStream>(
    stream: S, scope: CodeScope, cursor: string | null, page?: string, context?: CodeCallContext,
  ): Promise<CodeChanges<CodeRecords[S]>>
  ids(stream: CodeStream, scope: CodeScope, page?: string, context?: CodeCallContext): Promise<CodeIdPage>
  self?(context?: CodeCallContext): Promise<string>
}
```

`CodeChanges`, `CodeIdPage` and `CodeCallContext` are `TrackerChanges`, `TrackerIdPage` and `TrackerCallContext`
(`src/tracker/source.ts:8-39`) with a scope and a stream in place of the kind, and one more call on the context:

- `context.gap({ stream, scope, message })`: what the sign-in could not read, as the tracker's.
- `context.truncated({ stream, scope, record, field, cap })`: the provider capped a list (3,000 files, 250 commits).
  The engine writes the record's `files_state` / `revisions_state` as `truncated`, and `context` answers print it.
- `context.unreachable(scope, reason)`: the whole scope answered 404 or 403. The engine sets the repository's
  `scope_state` and skips the scope's id passes.

Records are in the domain's field names, one type per stream (`CodeRecords`), with their children inline where the
provider gives them so (a revision's `parents` and `files`, a change's `files` and `revisions`): one page is saved in
one transaction with its children, and a child is never orphaned by a page split. `relations` carries only what the
provider states and the streams above do not carry (a review request, a release's contained revisions); relations
found by rule are derived at save. The stream order is the one above: a page of comments finds its change stored
when both were read in one run.

**The watermark stays in the source**, as `TrackerSource.changes` documents it (`src/tracker/source.ts:51-56`): a
source without a change feed reads by modified time less an overlap and gives back, as the last page's cursor, the
time the round's first page was read. That is the plan's "upper bound fixed when the pass started, less an overlap",
already tested by the contract's skewed-clock cases; moving it into the engine would test it twice.

## `syncCode(source, store, account, options)`

The same loop as `syncTracker` (`src/tracker/sync.ts:285`), per `(stream, scope)` instead of per kind:

- **Cursors** in the account's sync state, named `code:<stream>:<repository external id>` (`code:repositories` for
  the account), the cursor shape `TrackerCursor` (`src/tracker/sync.ts:25`): the last finished round's token, a round
  in progress with its page, `passAt`. Each page and its cursor are one transaction (`store.code.save(…, state)`), so a
  repeated page after a crash is harmless.
- **Budget, partial, next**: one request from `options.budget` (`runBudget`, `src/background/budget.ts:53`) before each
  call; a stop answers `partial` with `stopped`, and `code:resume` keeps the `(stream, scope)` pairs done, so the next
  run goes on with the rest, as `tracker:resume` (`src/tracker/sync.ts:59`). The CLI turns it into the `next` step.
  A GitHub pacer's reserve (G8) stops the run through the same budget.
- **Deletion pass, scoped**: once `passEvery` per `(stream, scope)`, the ids of that scope, marked deleted only within
  that repository (`store.code.removeUnlisted(account, stream, scope, listed, before, now)`), with the held-pass guard
  of `passIds` (`src/tracker/sync.ts:208`; more than half of ten or more, an empty list, or a gap in the pass holds
  it; `--allow-deletions` lets a count through). The four removal cases come apart by where they are found: a row
  missing from a full list of a readable repository is **deleted** (`deleted_at`); a repository answering 404/403 is
  **inaccessible**; a repository the user removed is **out of scope**; both are repository states and mark no row; a
  board item removed from a board is the tracker's business. A scope with `scope_state` other than `active` gets no
  pass.
- **Not every stream has an id pass.** Revisions never vanish from a provider's object store, so `revisions` has no
  `ids()`; a force-push is found from the refs instead: a ref whose new head does not descend from the old (by the
  graph, once known) gets `forced = 1` on its head row, and the revisions no live ref reaches get `unreachable_at`
  after a reachability check bounded to the revisions between the old and new heads.
- **Gaps and failures**: as the tracker's, per `(stream, scope)`: one that fails is named and the others go on.
- **After the pages**, in the same transaction as each page: identities upserted, unresolved parents, relations and
  comment parents filled, generations computed ([The commit graph](#the-commit-graph)), revert rules run, agent rules
  run, chunks cut. No step makes a request.

### What is shared with `syncTracker`

Today `syncChanges`, `passIds`, `Mode`, `BudgetSpent`, `stopping` and the cursor helpers are private to
`src/tracker/sync.ts`. They move to `src/sync/rounds.ts`, keyed by a name and a scope instead of a `TrackerKind`:

| Moves to `src/sync/rounds.ts` | From |
|---|---|
| `syncRound(run, name, read, save)`: changes page by page, cursor saved with the page, reset, broken-page checks | `syncChanges`, `src/tracker/sync.ts:143` |
| `passRound(run, name, list, count, remove)`: the id pass, its resume and the held-pass guard | `passIds`, `src/tracker/sync.ts:208` |
| `RoundCursor`, `RoundPass`, `Mode`, `BudgetSpent`, `stopping`, the `resume` and `gaps` state | `src/tracker/sync.ts:18-58`, `:122`, `:271` |

`syncTracker` becomes a caller of both with its kinds as names (`tracker:<kind>`, unchanged state names, so a store
synced before reads the same), and its tests stay as they are. G2 (scoped tracker cursors, another builder) needs
the same scope parameter; whoever lands first extracts, the other rebases (open question 8). The engine's own part
for code is only the order of `(stream, scope)` pairs, the repository states and the after-page steps.

## The contract kit

`src/code/testing/`, exported as `/code/testing`, modelled on the tracker kit (`src/tracker/testing/`):

- **`fakeCodeSource(rows, options)`**: an in-memory code host read the way a REST host is, as `fakeTrackerSource`
  (`src/tracker/testing/source.ts:46`): changes by updated time from the cursor less an overlap, pages by offset,
  `touch`, `remove`, `forcePush(ref, head)`, `cap(record, field)` (answers a capped list and calls `truncated`),
  `deny(scope)` (404s a repository), `skewed(ms)`. `exampleCodeRows()` gives two repositories with a merge, a squash
  merge, a revert, a fork's change, a line comment, a review with no comment, a release and an agent's commit.
- **`codeSourceContract(make)`**: every stream lists in the domain's shape; no field the domain forbids (`patch`,
  `diff_hunk`, `contents`, any key holding them) at any depth; a full list holds every held row; a cursor reads again;
  a dead cursor answers reset; a clock off by ten minutes either way loses nothing; `ids()` covers the full list; a
  removed row leaves `ids()`; a capped list calls `truncated`; a denied scope calls `unreachable`, never an empty list;
  a revision's parents and files arrive with it; a spent budget ends a call that pages inside.
- **`codeSyncContract(make)`**: over `fakeCodeSource` and a fresh store: a second sync saves 0; a stopped run goes on;
  a removed row is marked deleted only inside its repository; a denied repository marks nothing; a force-push sets
  `forced` and `unreachable_at`; the store holds no forbidden field.
- **The strict REST fake lives in github-cli**, not here: it answers GitHub's own paths and refuses what GitHub
  refuses (WC-TEST-19), and github-cli runs `codeSourceContract` over its adapter on that fake. cli-core has no REST
  manifest for code, so no manifest fake (open question 9).

**`cli-dev ready`** checks the contracts a category names in `CATEGORY_CONTRACTS`
(cli-base `src/dev/ready.ts:43`); `tracker` names only `trackerSourceContract` (`:61`). Adding the code contracts to
that row would fail linear-cli, which has no code. So cli-base gets a row for the code domain that a CLI whose
provider holds `code` must run: `codeSourceContract` and `codeSyncContract` (open question 10).

## Identities and people

Code authors are `code_identities`, scoped to the account, never `identities`: a row there gets an `identity_links`
row at once and enters the people graph, and the tracker's rule is that a sync writes nothing to it
([TRACKER.md](TRACKER.md#storetracker)). A provider user is `kind = 'user'` or `'bot'` by its id; a git signature that
no provider user claims is `kind = 'signature'`, keyed `email:<address>` (or `name:<name>` without one), so Q7 groups
the same address as one author.

- **To persons, when read**: `store.code.people(account, identities)` is `store.tracker.people`'s query
  (`src/store/sqlite/tracker.ts:674`) over `code_identities.email`: the one person an identity with that exact
  address is linked to, none when two are.
- **To the tracker's user**: GitHub's issues and its pull requests name the same user id. The code identity and the
  tracker's `user` row keep one fact each; a save writes a `same-user` relation from the code identity to the tracker
  item when both share the account and the provider's user id, so a reader goes from a change's author to the
  issues they hold without matching names.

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
footer such as "Generated with"), `title`. The first rule that matches wins; every match is kept in
`agent_evidence` as `{ rule, on, value, version }`, so `context` shows why. A revision's agent comes from its own
trailers; a change takes its own signals, else the agent of all its revisions when they agree. The `Claude-Session`
trailer is kept in `metadata.trailers` as a join key for a later cost source; nothing reads it now. The exact
patterns and their sources come from the plan's research and are checked when slice 2 lands; the ones above show the
shape only.

## Mentions

Three new kinds in `MENTION_KINDS` (`src/domain/mentions.ts:7`), each with a version in `MENTION_VERSIONS`, and new
sources in `SOURCES` (`src/store/sqlite/mention-drain.ts:136`): `tracker_item` (an issue's and a comment's text),
`code_change`, `code_review`, `code_comment`, `code_revision`, `code_release`. A save queues each text it writes in
`mention_pending`, as messages are queued now.

- **`code-ref`**: `org/app#123`, an issue, pull or commit URL of a known host, and `#123` only inside a text of a
  known repository (a change's body, a comment), where it means that repository. A message has no repository, so a
  bare `#123` there is nothing. The value is `<host>/<org>/<app>#<n>` (lower-case owner and name) or
  `<host>/<org>/<app>@<sha>`. It links by rule to the change or the tracker issue of that number (GitHub numbers
  issues and pull requests in one sequence) when one is stored.
- **`revision`**: 7 to 40 hex characters with at least one digit and one letter, as a word on its own. It is written
  only when the same account stores a revision it is a unique prefix of, within the text's repository when the text
  has one: a hex word that names no stored revision (`deadbeef0`) leaves no row. A later sync of the revision does
  not reread old texts; `mentions rebuild revision` does.
- **`tracker-key`**: `ABC-123`, written only when `ABC` is the key of a team some tracker account holds, so `UTF-8`
  and `ISO-8601` never make a row; resolved through `issueByKey` (`src/store/sqlite/tracker.ts:652`) over synced
  issues only, never by an API call. A key resolves in every tracker account of the same scope (`work` or `personal`)
  as the text's account; two issues with one key in two accounts link to neither (WC-DATA-6). A team synced after the
  texts were read queues `mentions rebuild tracker-key` once (a `store_settings` mark per team key).
- **`issueByKey` scans the table today**: it reads `upper(json_extract(data, '$.key'))` with no index. Mentions call it
  once per candidate, and the index contract bans a full scan of `tracker_items`, so G5 adds an expression index
  `tracker_items (account_id, upper(json_extract(data, '$.key'))) WHERE kind = 'issue'` (or a key column). That table
  is the tracker's and G3's builder is in it, so the choice is theirs to agree (open question 5).

`mentions:ENG-214` in any code query and in the tracker lane reads `mentions (kind, value)`, Q6.

## The commit graph

v1 stores the graph; the questions on top of it come in slice 7. Only ids, edges and names: no code.

**Generations are corrected commit dates**, git's generation number v2: a revision's value is the larger of its own
committed time and one more than the largest value among its parents
([git's commit-graph format](https://git-scm.com/docs/commit-graph); the docs describe both versions). The plan asked
for topological levels (v1). Those need the history down to the root, and a sync bounded by `--since-time` never
reaches it: each older page would raise every newer revision's level, a rewrite of the whole stored history per page.
git itself refuses its commit-graph on a shallow history for this reason (the docs say so). Corrected dates depend on
the parents only through `max`, so an older page changes a value only where a parent's date is later than its child's
(clock skew).

- **The invariant, over stored edges only**: if revision A reaches revision B through stored parent edges, then
  `generation(A) > generation(B)`. A revision whose parents are not stored (the backfill's boundary) takes its own
  committed time, as git takes a root's.
- **An older page arrives**: its revisions get values from their own stored parents; then each revision it is a parent
  of is recomputed, and the walk goes on down only through revisions whose value rose. Values only ever rise, so the
  walk stops at the first one that did not change; with sane clocks it stops at once.
- **Not computed yet** (`NULL`, inside the save that writes it): treated as infinite, so a walk never prunes on it,
  as git treats a commit outside its graph.
- **Every graph answer says where the stored history ends**: `truncated: { boundary: [<revision>…] }` when the walk met
  a revision whose parent is not stored. "A is not an ancestor of B" is then "not within the stored history".

**Ancestry** ("does B contain A", the base of "where did the fix land"), over row ids, never shas:

```sql
WITH RECURSIVE walk(id) AS (
  SELECT :b
  UNION
  SELECT p.parent_id FROM code_revision_parents p
  JOIN walk w ON p.revision_id = w.id
  JOIN code_revisions r ON r.id = p.parent_id
  WHERE r.generation IS NULL OR r.generation >= :generation_of_a
)
SELECT EXISTS (SELECT 1 FROM walk WHERE id = :a);
```

Each step reads the parent edges by their primary key and the parent by its id; `UNION` (not `UNION ALL`) visits a
merge's common history once. The cost is the revisions between A and B, plus the side branches no older than A, not
the history. The reverse edge index (`code_revision_parents_by_parent`) serves the walk down: which revisions and refs
a revision reaches into (containment) starts from refs' heads, so it is the same walk from each head, bounded the same
way. A depth cap (10,000 by default) ends a walk that would read too much and says so in the answer.

**Later (slice 7)**, on these tables, each with its own contract test: merge-base and ahead/behind of two refs (two
walks by generation, the first common revision); the refs and releases that contain a revision; revisions on a ref
not yet released; `range:a..b` and `contains:` as query fields; files that change together (from
`code_revision_files`). Whether recursive SQL is fast enough or a reachability index is needed is measured in
cli-testing first (plan 5.3); nothing here assumes either.

## The store

`store.code`, a new area (WC-STORE-2), built as `store.tracker` is (`src/store/store.ts:192`, `:343`):

| Method | What it does |
|---|---|
| `save(account, stream, scope, records, now, state?)` | upserts a page with its children; a field a read leaves out keeps its stored value; resolves parents, relations and comment parents; computes generations; runs the revert and agent rules; cuts chunks; queues mentions; answers how many rows changed |
| `removeUnlisted(account, stream, scope, listed, before, now, options?)` | the scoped deletion pass, dry run too |
| `setScopeState(account, repository, state, now)` | `active`, `inaccessible`, `out-of-scope` |
| `repository(account, lookup)`, `repositories(account, filter?)` | by id, `org/app` or a name alone |
| `revision(account, repository, idOrPrefix)`, `revisions(account, query)` | prefix lookups, the query fields |
| `change(account, repository, numberOrId)`, `changes(account, query)` | the same for changes |
| `context(account, ref)` | one bounded pack: the card, reviews, threads (unresolved first), revisions, files' top folders, relations, mentions, `missing` and `truncated` |
| `releases`, `release`, `refs`, `identities` | lists and lookups |
| `people(account, identities)` | identities joined to persons when read |
| `stats(account, subject, query)` | `paths top`, `changes responses`, `changes evidence`: the shapes tg-cli's `stats` answers |
| `find`, `nearest`, `refreshChunks`, `chunksToEmbed`, `chunksLeft`, `embedded` | search, as the tracker's |
| `ancestry(account, repository, a, b)` | the walk above; the rest of the graph comes later |
| `count(account, stream, scope)` | live rows, for the guard |

No SQL in a CLI (WC-STORE-5). Every method is one transaction with no `await` inside (WC-STORE-6).

## Migration and slices

**One additive migration**, forward only (WC-STORE-7): the tables, indexes and word indexes above, and no change to
an existing table except new values in open-ended text columns (`chunks.chunkable_type`, `mentions.source_type`).
`minCompatible` stays where it is: an older build ignores tables it does not know, and the chunk reads checked
(`note-search.ts`, `calendar-forget.ts`, `document-pictures.ts`) filter on `chunkable_type`, so a `code_*` chunk is
not misread (a hedge: not every vector read was checked). One known cost: an older build's `drainMentions` dequeues a
`mention_pending` row of a source type it does not know without reading it (`src/store/sqlite/mention-drain.ts:310`),
so a code text queued while an older build wrote next lacks its mentions until `mentions rebuild` (open question
14). The number is taken in
[COORDINATION.md](COORDINATION.md#store-migrations) when the schema PR opens (83 is the next free one on
2026-12-01), with its schema spec (`scripts/schema/code.mjs`, beside `tracker.mjs`), an upgrade test and a changelog
fragment (WC-STORE-8, WC-STORE-9). The `tracker-key` expression index is its own migration in G5, agreed with the
tracker's builders.

**Pull requests**, each reviewed with `strict-review` before merge, one owner for G4 in cli-core:

1. **Schema**: the migration, `scripts/schema/code.mjs`, the rendered `schema.md`, `store.code.save`,
   `removeUnlisted`, `setScopeState` and the lookups; the seeded store and the index contract tests for the lookups.
2. **The extraction**: `src/sync/rounds.ts` from `syncTracker`, its tests unchanged (or after G2, if it lands first).
3. **Port, engine, kit**: `CodeSource`, `syncCode`, `fakeCodeSource`, `codeSourceContract`, `codeSyncContract`.
4. **Reads and graph**: query fields, `context`, `stats`, the ancestry walk and every Q's contract test.
5. **Search**: word indexes in use, chunks, `store.code.find`/`nearest`, the `code` lane, `KINDS`, the `code:` ref
   kind (after G3), `oneHitPerItem` moved.
6. **Agents and mentions (G5)**: `src/code/agents.ts`, the three mention kinds and their sources, the
   `issueByKey` index.

github-cli's slice 2 starts after 1–3 merge; its slice 3 after 4.

## Other providers

What each system changes, all hedges from general knowledge, checked against its vendor docs when its CLI is built:

- **GitLab**: the same shapes under other words (project, merge request, note, discussion). Approvals are separate from
  reviews: an approval is a review with `state = 'approved'` and no body. Ids are per instance; `globalItemIds` holds
  per host only.
- **Gerrit**: a change has patch sets, each a revision with its own sha: `code_change_revisions` lists them in order.
  A vote (`Code-Review +2`) is a review whose state maps from the label and score, the score kept in `metadata`.
  Comments belong to a patch set and a file: `review_id` stays null and `revision_external_id` names the patch set.
- **Mercurial**: a changeset has a 40-hex node id (the `external_id`) and a local number that differs between clones
  (`metadata`). Two parents at most. Bookmarks, named branches and tags are refs of kinds `bookmark`, `branch`,
  `tag`. No changes or reviews unless a host adds them.
- **Subversion**: a revision is a number, global to the repository, and history is linear: each revision has one
  parent, the number before it, and its generation is its own committed time. A branch or a tag is a path
  (`/branches/x`), a ref of that name whose head is the last revision touching it. A revision's files span every
  branch path, so `path:` must include the branch path.
- **Perforce**: a changelist number, global to the server, is the revision; a repository is a depot or a stream. A
  submitted changelist has one parent, the last submitted change in that stream (an assumption to check). A shelved
  changelist under review is a change; Helix Swarm reviews map to reviews.

## Open questions

Each with the answer this page assumes.

1. **The commit graph's generation.** The plan asked for topological levels; this page uses corrected commit dates
   because the stored history is bounded. Assumed: corrected dates. The owner or the G4 reviewer may overrule.
2. **GitHub's external id**: REST id with `node_id` beside it, or the node id. Assumed: REST id, since the sync is
   REST-first. To check against GitHub's docs on global node ids before the schema PR.
3. **Comments' parents**: change, revision, release, with a review linked by `review_id`, not a parent. Assumed so;
   the plan listed `review` as a parent.
4. **Code identities and tracker users**: separate rows joined by a `same-user` relation. Assumed so. And whether
   two signatures with one address, or a signature and a provider user with one public address, become one identity
   by rule (WC-DATA-6 says ambiguity makes no link). Assumed: only by the provider saying the commit is that user's.
5. **The `tracker-key` lookup** needs an index on `tracker_items` (expression index or a key column), and which tracker
   accounts a key resolves in (assumed: the same scope). The tracker's builders decide the index.
6. **Revisions' chunks**: every revision with 16+ characters, embedded last. A large monorepo makes this the biggest
   corpus; an alternative is to chunk only revisions with a body. Assumed: all, measured in cli-testing first.
7. **Labels and milestones on changes**: left out of v1. GitHub pull requests carry both; a `code_change_labels` table
   would serve `label:`. Assumed: added with slice 2 only if the vocabulary review keeps `label:` for pulls.
8. **The sync extraction's order with G2**: whoever lands first extracts `src/sync/rounds.ts`. Assumed: G2 if it is
   open when PR 2 starts.
9. **A code source from a manifest** (as `trackerSourceFromManifest`): not in v1; github-cli's adapter is
   hand-written because GitHub's `since` and paging do not fit the tracker manifest (plan research). Assumed: later,
   if a second code host could use it.
10. **`cli-dev ready`**: a code row in cli-base's `CATEGORY_CONTRACTS`, chosen by the provider's `kinds` or by a
    second category in `docs/dev/DESIGN.md`. Assumed: a second category line, `code`, which `new` writes for a
    code-host CLI. A cli-base change, outside this page.
11. **Refs**: `code:<provider>/<account>/<type>/<repository>/<id>` with the repository always present. To be checked
    against G3's final shape for `tracker:` so the two read alike.
12. **Hit kind names** in `search all` (`change`, `revision`, `review`, `code_comment`, `release`): new words for the
    output vocabulary; G1's vocabulary review may rename them.
13. **Child lists without `account_id`** and replaced whole on their parent's save (a change's files and revisions),
    against plan 4's "every `code_*` row carries `account_id`" and the store's "sync never hard-deletes". Assumed:
    allowed for lists with no provider identity, since the parent carries the account and the provider's current list
    is the fact. The alternative is `account_id` and `deleted_at` on each child row, more columns on the largest
    tables for no question the plan asks.
14. **Mentions queued by a newer build and drained by an older one** are dropped unread. Assumed: acceptable, with
    `mentions rebuild` as the repair and the code kinds' `MENTION_VERSIONS` marking what to redo; the alternative is a
    change to the drain so an unknown type stays queued, which helps only builds released after it.
