# cli-core — working rules

The messenger-neutral half of tg-cli and max-cli, published as `@wirecat/cli-core`. Start with
the one page that covers what you are about to touch:

- [`docs/dev/ARCHITECTURE.md`](docs/dev/ARCHITECTURE.md) — the modules, the store and its migrations,
  the command skeleton, who consumes it.
- [`docs/dev/CONVENTIONS.md`](docs/dev/CONVENTIONS.md) — max-cli's conventions, and what differs here.
- [`docs/dev/TESTING.md`](docs/dev/TESTING.md) — the sandbox, the coverage floor, no real waits.
- [`docs/dev/BACKLOG.md`](docs/dev/BACKLOG.md) — open work; [`docs/dev/COORDINATION.md`](docs/dev/COORDINATION.md) — migration numbers and releases across sessions.

Security audits of this repository follow the shared
[security method](https://github.com/WireCatLabs/cli-testing/tree/main/docs/security) in cli-testing;
vulnerabilities are reported as the [security policy](SECURITY.md) says.

## The constraints that shape everything

1. **Nothing here knows a messenger.** No provider library, no adapter; `biome.json` refuses them.
2. **The store is the owner's system of record.** Migrations are forward-only and cannot be undone.
   No test and no branch build may open the real file (`~/.local/share/WireCat/wirecat.db`) — `MESSAGING_STORE` points elsewhere.
3. **Other sessions work here at the same time.** Work in a worktree off `origin/main`, rebase before
   pushing; a migration takes the next free version in its own pull request
   ([COORDINATION.md](docs/dev/COORDINATION.md#store-migrations)).
4. **A change reaches the CLIs only through a release.** Each pins an exact version
   ([`scripts/parity/downstream.json`](scripts/parity/downstream.json) lists them).
5. **Merge when green, release in batches** ([COORDINATION.md, "Releases"](docs/dev/COORDINATION.md#releases)).
   Queue your pull request yourself with `gh pr merge <number> --squash --auto` (`main` takes changes only through
   the merge queue) and, once it has merged, comment `merged #NNN` on
   [issue #3157](https://github.com/WireCatLabs/cli-core/issues/3157); never release only for your own pull request.
   `bin/release` publishes the next free version through GitHub; a change that may break a
   caller goes under "Changed — may break callers" in the changelog.

## Two packages per release

Every release publishes `X.Y.Z` (no `.d.ts`, maps or `src/`: what users install) and `X.Y.Z-dev` (the same
JavaScript with them), split from one pack by `scripts/release-pair.ts`, `-dev` first. Never publish the repository
directly with `npm publish`: that ships the full package as `latest`. A CLI gets the types through its root override
to `X.Y.Z-dev` ([ARCHITECTURE.md](docs/dev/ARCHITECTURE.md#the-two-packages-of-a-release)).

## Comments

Sparse, and only *why*. No comment restating the line, no banners, no narrating the change.

## Documents

They state the current facts only: rewrite a changed fact, delete a finished plan or done backlog
item; the changelog keeps history ([`CONVENTIONS.md`](docs/dev/CONVENTIONS.md)).

## Deletions

Never delete or clean up mid-task. Append a line to `CLEANUP.md` at the root — the path, why, the
date — and do the removals in one batch after the owner confirms. Never kill a process by name — find the PID, confirm it is yours, kill that PID.

## Committing

**Versions (owner's decisions 29.11.2026 and 01.12.2026, WC-REL-7).** A fix or an addition is a patch, a break
("Changed — may break callers", "Removed") is a minor, and a major only when the owner says so: never pass
`bin/release --major` or `--minor` on your own, and never raise the version in `package.json` to get a bigger number.
Run `bin/release` from a worktree with `pnpm install` done: it refuses a `node_modules` older than the cli-base pin.

Conventional commits. The pre-commit hook checks staged lint and secrets; no other local checks are required by default.

A branch off `main`, in a worktree, and a pull request. A user-visible change gets a changelog fragment: a new file
`changes/<branch>.md` (lower case, `/` as `-`) with one or more of the changelog's `###` headings and the entries
under them, written as they will read in [`CHANGELOG.md`](CHANGELOG.md), with links relative to `changes/`
(`../docs/…`). Only `bin/release` edits `CHANGELOG.md`, on its `release/*` branches: the `standards` check fails any
other pull request that changes it, because a hand edit made the release pull request conflict and `bin/release` then
waited forever. `pnpm docs:check` checks the fragments, and a breaking title (`feat!:`) fails the changelog
guard without one. `bin/release` collects them into the version's section, grouped by heading, and deletes them in
the release pull request; when the version is already taken it moves to the next free one and renames the changelog
heading with it.

```md
### Fixed

- **`store recover run` names what it could not check.** Why it matters and what a caller does about it.
```

## Development check budget

Local commits check only staged lint and secrets. There is no pre-push check.
Every pull request runs three checks. The fast standards job (`standards.yml`) checks that only a `release/*` branch edits
`CHANGELOG.md`, config integrity and Markdown. Lint and types run once, in `ci / check`, and the secret scan once, in
`security / secrets` (WC-CI-3).
The pull request validation (`pr.yml`) runs the full Linux validation, `ci.yml`: lint, typecheck, the tests
on two runners with the coverage floor checked on their merged report, build, `docs:check`, the schema and
dist checks, Bun, the old runtimes (old Node and the SQLite restart, one job) and parity, which builds cli-template and the CLIs marked `pr` in
`scripts/parity/downstream.json` against the branch (a release builds and tests all of them), checking the
manifests and wording of tg, max and wa on the same builds. The security checks (`security.yml`) run zizmor,
gitleaks and CodeQL of the workflows; CodeQL of the
code (javascript-typescript, python, java-kotlin) runs only in the release's `checks` and the monthly run, and
the pull request reports those checks as passed.
A pull request that changes only `CHANGELOG.md`, the `changes/` fragments, the version and the Markdown docs against a
`main` already proven green (bin/release's fold and version pull requests, docs-only pull requests) runs only the
checks that read those files, and reports the other `validation / ` checks as passed
([`docs/dev/TESTING.md`](docs/dev/TESTING.md)). The same `ci.yml`
runs again on a merge to `main` (no publishing), unless the squash commit has the tree of its pull request's head and
that head passed every required check on the `main` it landed on (`main.yml`, `scripts/release-reuse.sh`), or it
changes only the changelog, the version and the Markdown docs against a parent proven green.
Browser and platform suites run for releases, explicit manual validation, and monthly nonpublishing validation. See the
[shared policy](https://github.com/WireCatLabs/community/blob/main/standards/README.md#ci-and-hooks).
