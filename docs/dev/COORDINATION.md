# Coordination between parallel sessions

Several sessions work on cli-core, tg-cli and max-cli at once. This page is what they share.

## Store migrations

- **A version is the pull request's own.** The schema pull request takes the next free version itself: the newest
  `version` of `MANIFEST` in [`src/store/sqlite/manifest.ts`](../../src/store/sqlite/manifest.ts) on `origin/main`,
  plus one. Nothing is reserved in a document or a pull request of its own (rule of 2026-12-01: reservations of
  versions 83, 84 and 85 in separate pull requests held a migration behind another for an hour, and 85 changed
  silently). What each version holds is in its migration folder under `drizzle/` and in the changelog
  (`store version N`).
- **Two pull requests with one version: the second renumbers.** The `standards` check (`scripts/store-versions.ts`)
  refuses a new manifest row whose version the `main` it lands on already holds, on the pull request and again in the
  merge queue. The runner skips every version at or below the store's, so two branches merged under one version would
  leave one migration unapplied on every store that ran the other's release. To renumber: the version in the
  `drizzle/` folder's name, the `MANIFEST` row, `wirecat.store` in `package.json`, then `pnpm db:bundle`.
- **Several migrations of one task.** One pull request may add several versions, or several folders under one
  version. Separate pull requests that run at once each take their version when they open, and the one that merges
  second renumbers; no one reserves for them ahead.
- **A CLI's test never writes a store version down.** It asks `readsAsIs()` for the version a read-only open reads
  as it is, and rolls a store back with `rollBackTo(database, version)`, both from `@wirecat/cli-core/testing`. A
  copy of the rollback in zoom-cli broke on version 83 and stopped the 3.8.7 release.

## Releases

- **Merge freely, release in batches** (owner's rule, 2026-11-09, in
  [issue #849](https://github.com/WireCatLabs/cli-core/issues/849); it reached GitHub's 2500-comment limit on 2026-11-19, and announcements continue in [issue #3157](https://github.com/WireCatLabs/cli-core/issues/3157)). Releasing one pull request at a time made every
  session wait hours.
  - **Merging needs no lock.** Queue your pull request as soon as it is ready: `gh pr merge <number> --squash --auto`.
    `main` takes changes only through GitHub's merge queue (since 2026-11-27). The queue checks the pull request
    again on the `main` it lands on, then squash merges it. A pull request whose head already holds that `main`
    reuses its own checks there, so keeping a branch current saves a full run but is not required. Once it has
    merged (`gh pr view <number> --json state`), comment one line on #3157: `merged #NNN`. Merge `main` into your
    branch only when GitHub reports a conflict. A failed queue run takes the pull request out of the queue: fix it
    and queue it again.
  - **No release per pull request.** Never release only for your own work; the next release carries everything
    merged by then.
  - **The lock is for running a release.** Before `bin/release`, read the latest comments on #3157, `git fetch` and
    check `gh run list --workflow release.yml`; merge every green pull request you know of; post
    `release X.Y.Z from <sha>`; run `bin/release`; then post `main free: X.Y.Z`. `bin/release` returns once npm shows
    both `X.Y.Z` and `X.Y.Z-dev` (`cli-dev adopt` installs the `-dev` one), so post it only after `bin/release`
    returns. Downstream CLIs bump cli-core once per release, not per pull request; when a release makes them change
    their code, bump all six the same day.
  - **Hold the lock only while the release is green** (#3157, rule 4): if its pull request or run turns red, post
    `main free` and queue again at the end. **A holder silent for 45 minutes without a merge or progress loses it**
    (rule 5, owner's rule 2026-11-08): the next session in the queue posts "taking main (stale: <holder> since HH:MM
    UTC)" and goes ahead, and the old holder queues again at the end.
- **Changelog entries are fragments.** A pull request adds `changes/<branch>.md` with the changelog's `###` headings
  and its entries, and never edits `CHANGELOG.md`: only `bin/release` does, on its `release/*` branches, and the
  `standards` check fails any other pull request that changes it. An edit there made the release pull request
  conflict, and `bin/release` waited on it forever. `bin/release` collects the fragments into the version's section and deletes
  them in its release pull request ([CLAUDE.md, "Committing"](../../CLAUDE.md#committing)).
  - **A release leaves no fragment behind.** A fragment that merges after the release pull request collected
    `changes/` would ship in that version with its entry in the next one (3.8.9 and #3575). The `standards` check
    (`scripts/release-fragments-left.sh`) fails a change that deletes fragments but leaves others, on the pull
    request and in the merge queue. Then, on the release branch: merge `origin/main`, run
    `node scripts/changelog-fragments.ts <version>`, commit, push, and run `bin/release` again once it is green.
- Release only through `bin/release`: `gh workflow run release.yml` started by hand skips the lock below.
  When you must start it by hand, pass the `main` you checked: `-f commit=<its full 40-character sha>`.
  The run refuses any other commit, so a merge that lands after your checks is not published.
- **The release reuses its pull request's checks when it can.** `release.yml` skips full validation when the
  release commit is the squash of a merged pull request whose head has the same git tree, contains the commit
  `main` was at before the merge, and is green on every check `main`'s ruleset requires plus the checks of
  `security.yml` (zizmor, gitleaks and CodeQL of the workflows; the other CodeQL languages it reports passed). It
  then only runs the release checks (CodeQL of every language, zizmor, gitleaks, the npm audits), Parity and the
  package build. Anything else (no pull request, a different tree, a check missing,
  skipped or red, a dry run, `--app-ref` other than `main`) runs the full validation. The run summary names the
  path and the reason; `scripts/release-reuse.sh` decides. A `chore: release` pull request that `main` moved past
  before the merge has a different tree and takes the full path.
- Once a publisher captures its checked commit, treat that dated changelog section as frozen,
  even before npm visibility and tagging finish. New work goes into `changes/`, never into that section.
  After rebasing, inspect the actual headings around every new note: a clean rebase or green PR
  does not prove the note belongs to the captured release. Keep the captured section identical to
  its checked source; when a tagged section needs historical correction, describe it in a `changes/`
  fragment (`bin/release` restores a tagged section that drifted). Never rewrite an immutable release tag.
- `bin/release` in every repository takes a lock per npm package
  (`$XDG_RUNTIME_DIR/leemour-release-<package>.lock`, e.g. `leemour-release-wirecat-cli-core.lock`), so two
  releases of one package never run at once on this machine, from any checkout; different packages release
  side by side. No package waits between releases.
- **A release is two packages:** `X.Y.Z` for users, without type files, and `X.Y.Z-dev` with them, published first.
  CLI repositories override cli-core to `X.Y.Z-dev` at their root
  ([ARCHITECTURE.md](ARCHITECTURE.md#the-two-packages-of-a-release)). `release.yml` tags the release only once npm
  shows both.
- To try an unreleased cli-core in tg-cli first, use `bin/try-messaging` in the tg worktree, never a
  committed `file:` path.

## Who owns what

Open pull requests are the source of truth for claimed work (`gh pr list` in each repository). A plan
for open work lives in `docs/dev/` beside this page; a plan whose work is merged is deleted.
