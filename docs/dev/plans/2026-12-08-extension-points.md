# Plan: extension points for CLIs

<!-- cspell:words findbycomm -->

Status: approved by the owner on 2026-12-08. The first case is
[#3840](https://github.com/WireCatLabs/cli-core/issues/3840). Code links are pinned to `main` at `eea9c0d37`.

## Decisions (owner, 2026-12-08)

1. **Typed extension points, not event hooks (A).** Core asks, the CLI answers with facts, core decides. No event
   bus, no filters.
2. **The choice among candidate records lives in core (A).** A CRM CLI only returns candidates with their status and
   dates; `subjectsOf` picks.
3. The `PREFIX` fix is done separately, as its own change.

## Why

The owner asked for "hooks in core on key events that CLIs can hook into", so that a CLI (b24, beeline, tg, mail,
zm …) can add its own behaviour to a core flow without a change in core each time.

The driving case: a recording rule with `deliver: crm` must find the CRM record a call belongs to. Today
[`subjectsOf`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/destinations.ts#L70) writes only
on the client's one contact in the local copy. In one live read of 50 b24 calls (totals in #3840), 26 calls carry the
portal's own binding (20 of them to a lead), and 24 have none. So most calls are skipped.

## What history shows

Method: the subjects of the 3,110 commits on `main` from 2026-10-08 to 2026-12-08, filtered for a tool name or "a
source / CLI / messenger may …" (60 hits; the exact command is in the pull request), sorted by hand, 8 checked with
`git show --stat`. It is a lower bound.

| Group | Count | What core changed | Examples |
|---|---|---|---|
| A. A typed optional field or method on a port the CLI already implements | 14 | core uses it when present | [#3302](https://github.com/WireCatLabs/cli-core/pull/3302), [#2789](https://github.com/WireCatLabs/cli-core/pull/2789), [#3403](https://github.com/WireCatLabs/cli-core/pull/3403) ¹ |
| B. Shared commands made general for a CLI with its own program (one-time) | 7 | a seam every later CLI reuses | [#2078](https://github.com/WireCatLabs/cli-core/pull/2078), [#3389](https://github.com/WireCatLabs/cli-core/pull/3389), [#3641](https://github.com/WireCatLabs/cli-core/pull/3641) ² |
| C. One provider's data in a shared parser or manifest | 7 | a fix in the shared reader | [#2929](https://github.com/WireCatLabs/cli-core/pull/2929), [#3114](https://github.com/WireCatLabs/cli-core/pull/3114), [#3113](https://github.com/WireCatLabs/cli-core/pull/3113) ³ |
| D. Core runs another CLI (recordings → CRM, transcription) | 4 + #3840 | a child process of the other CLI | [#3654](https://github.com/WireCatLabs/cli-core/pull/3654), [#3687](https://github.com/WireCatLabs/cli-core/pull/3687), [#3747](https://github.com/WireCatLabs/cli-core/pull/3747), [#3838](https://github.com/WireCatLabs/cli-core/pull/3838) |
| E. Core keeps a list of tool names | 2 commits + #3654 | a name added to a list | [#3706](https://github.com/WireCatLabs/cli-core/pull/3706) (b24 as a rule source), [#2930](https://github.com/WireCatLabs/cli-core/pull/2930) |

¹ Also [#3279](https://github.com/WireCatLabs/cli-core/pull/3279), [#2843](https://github.com/WireCatLabs/cli-core/pull/2843),
[#3240](https://github.com/WireCatLabs/cli-core/pull/3240), [#1829](https://github.com/WireCatLabs/cli-core/pull/1829),
[#1835](https://github.com/WireCatLabs/cli-core/pull/1835), [#2415](https://github.com/WireCatLabs/cli-core/pull/2415),
[#2303](https://github.com/WireCatLabs/cli-core/pull/2303), [d9f01b6b8](https://github.com/WireCatLabs/cli-core/commit/d9f01b6b8),
[f3bbd0116](https://github.com/WireCatLabs/cli-core/commit/f3bbd0116), [cc46255a9](https://github.com/WireCatLabs/cli-core/commit/cc46255a9),
[db77ff1b8](https://github.com/WireCatLabs/cli-core/commit/db77ff1b8).
² Also [#2307](https://github.com/WireCatLabs/cli-core/pull/2307), [#3098](https://github.com/WireCatLabs/cli-core/pull/3098),
[#1988](https://github.com/WireCatLabs/cli-core/pull/1988), [#1924](https://github.com/WireCatLabs/cli-core/pull/1924).
³ Also [#2280](https://github.com/WireCatLabs/cli-core/pull/2280), [#1691](https://github.com/WireCatLabs/cli-core/pull/1691),
[#2822](https://github.com/WireCatLabs/cli-core/pull/2822), [#3136](https://github.com/WireCatLabs/cli-core/pull/3136).
Left out: 9 entries in the tool catalogue `WIRECAT_TOOLS` and "Works with" (such as
[#3828](https://github.com/WireCatLabs/cli-core/pull/3828)), and parity chores. A catalogue entry is data, not behaviour.

What it shows:

- **No case needed "run my code when X happens".** Every case needed an answer from the CLI (a value, a list, "I
  cannot") at a known point in a core flow.
- **Group A is how core already extends, and it works.** An old CLI without the new field keeps the old behaviour.
- **Group E is the real smell, and it already has a bug.** Core keeps four lists of tool names:
  [`TRANSCRIBERS`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/source-cli.ts#L6),
  [`PREFIX`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/destinations.ts#L195),
  [`RECORDING_SOURCES` and `COMMENTING_CRMS`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/rule.ts#L11-L14).
  `PREFIX` says `ATTIO`, `NOTION`, `HUBSPOT`;
  [`WIRECAT_TOOLS`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/ports/wirecat-tools.ts#L98) says
  `WCATTIO`, `WCNOTION`, `WCHUBSPOT`. So a delivery to those three tools removes the wrong `*_PROFILE` variable
  from the child's environment
  ([destinations.ts:246](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/destinations.ts#L246)).
  `beeline` is in `TRANSCRIBERS` but not in `WIRECAT_TOOLS`.

## What core already has

1. **Ports with optional parts**: `Messenger` (reached with
   [`capability()`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/ports/messenger.ts#L895)),
   `MeetingSource`, `CrmSource`, `DocumentSource` and the others (optional fields checked directly). The cli-base
   standards ask for this:
   [WC-ARCH-5](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/architecture.md#wc-arch-5--build-a-feature-that-another-provider-could-have-as-a-shared-command-behind-a-capability),
   [WC-ARCH-18](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/architecture.md#wc-arch-18--an-optional-capability-that-is-missing-fails-out-loud).
2. **A probe of another CLI's command contract.**
   [`activityCreateOf`](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/destinations.ts#L239)
   runs `<tool> commands info activities create --json`. An older CLI answers "unknown command path", so core knows
   it cannot. This is how one process asks another CLI what it can do.
3. **Shared CRM manifests** (`crmSourceFromManifest`, [#3074](https://github.com/WireCatLabs/cli-core/pull/3074)).
4. **System events and notification rules** ([#3618](https://github.com/WireCatLabs/cli-core/pull/3618),
   [#3648](https://github.com/WireCatLabs/cli-core/pull/3648)): a typed log in the store, read by the owner's rules.
   A record of what happened, not a call into a CLI.

## Options

| | (a) Event hooks: on `call.synced`, `record.written` …, core calls each CLI that registered | (b) Typed extension points on the ports and command contracts |
|---|---|---|
| Fits the cases | No case above is "after X, also do Y". #3840 needs an answer before the write | All groups A–E |
| Ordering | Many listeners: core needs an order and a rule for conflicts | One implementer: the meeting's source, or the CRM tool the rule names |
| Partial failure | A listener that fails after a write leaves half a result | A failed call is a skip with `why` and `fix` in the run log |
| Timeouts | One per listener | One per point, set for what it does |
| What the user sees | Each listener must be logged, or it is invisible | The run log already shows each write and skip |
| Testing | A bus, fakes per event, order tests | A contract case per point, as ports have now |
| Versioning | Each event payload is one more contract to keep stable | An optional field or command; an old CLI is told apart by the probe |
| Security | Invites owner scripts: arbitrary code in a privacy tool | No user code; only declared WireCat commands, argv, no shell |

A hook can also cross processes (core runs `<tool> hooks <event>`), so (a) is not ruled out by mechanics. It loses
on the rows above: it runs after the fact, has many listeners, and returns nothing core can use.
(c) A plugin that core loads from another package at run time: the problems of (a), plus foreign code in-process.

## Recommendation

**No event bus. Keep the two mechanisms core already has, and name them as the rule.**

1. **In-process point:** an optional field or method on the port the CLI already implements.
2. **Cross-process point:** a shared command behind a capability (WC-ARCH-5). Core reads the tool's identity from
   `WIRECAT_TOOLS` and probes `commands info <path>`, as `activityCreateOf` does. One helper, not a probe per feature.
3. **A missing point fails out loud (WC-ARCH-18):** core may use its older behaviour, but the run log names the
   missing point, such as "b24 1.x has no phone lookup; used the one contact in the copy".
4. A short table of points in [ARCHITECTURE.md](../ARCHITECTURE.md): name, port or command, implementer, fallback.

### #3840 as the first two points

- **Point 1, `SourceMeeting.crmRecord?: { kind: "lead" | "deal" | "person"; externalId: string }`.** The provider's
  own binding, not an identity join. b24 fills it at sync from `CRM_ENTITY_TYPE` and `CRM_ENTITY_ID`. The owner of
  `CRM_ACTIVITY_ID` may fill the rest; not verified (the profile in #3840 could not read activities). A COMPANY
  binding is not used yet. A typed field, not b24's `metadata`, so core reads it the same way for every source.
- **Point 2, a shared CRM read by phone** (command name decided when built), backed by optional
  `CrmSource.findByPhone(phone)`. It returns facts only: candidates with `kind`, `externalId`, `createdAt`, `updatedAt` and
  a status class (`open` or `closed`). b24 answers with `crm.duplicate.findbycomm`, the leads' and deals' status, and
  the deal and contact a converted lead became. The phone goes on stdin: a command line is visible to every program
  on the computer.
- **The choice is made in core, in `chosenRecord`.** #3840 put it in the provider. In core it is tested once and amo
  or HubSpot reuse it. Owner's ruling of 2026-12-08, replacing the first draft (binding, else latest open lead, else
  one contact, else "ambiguous"): one fixed order, no "ambiguous".
  1. Candidates: the call's `crmRecord` and the records under the number. The lookup gets the bound record as
     `--target`, so the CRM says whether it is open or closed.
  2. The first level with any candidate wins: open deal → open lead (one made later than 1 h after the call's start
     counts only when bound) → contact → closed deal → closed lead (any closed status). An open deal whose
     `updatedAt` is over 90 days before the call's start counts as a closed deal (owner's ruling 2026-12-08, NEED-279
     = A): a portal leaves abandoned deals open, and one picked a deal last changed 16 months earlier over two fresh
     open leads. `records lookup` answers `updated_at`; with none, the deal stays open.
  3. Inside a level the binding first, else the newest by creation time.
  4. Skip only with no candidate at all: "no CRM record".

  The run log shows the chosen record's level and the other candidates (kind, id, level), so the owner or an agent
  can send the note elsewhere. A CRM CLI without the lookup (or without `--target`) leaves the binding as the only
  candidate; with no binding, core falls back to the client's one contact in WireCat's copy and says so.
- **Planning now calls the CRM.** `planned()` is pure today, and a skipped delivery is planned again on each run
  ([runner.ts:595](https://github.com/WireCatLabs/cli-core/blob/eea9c0d37/src/recordings/runner.ts#L595)). The
  lookup runs for every call with a phone, bound or not, at most once per number and target in a run. A skipped call
  asks again on the next run, so a rule over many unmatched calls spends CRM requests each run. Its timeout is its
  own, not the 20 s probe.
- **The write** uses `lead:crm:<id>`, `deal:crm:<id>` or `person:crm:<id>`, taken since
  [#3838](https://github.com/WireCatLabs/cli-core/pull/3838). With `on: "contact+deal"`, a lead gets no deal write.
  The run log says which step chose the record.

### Next points it covers

1. **Fix `PREFIX`** by reading `WIRECAT_TOOLS.envPrefix`; beeline joins `WIRECAT_TOOLS`.
2. **Transcription at the source:** probe `meetings transcribe` instead of `TRANSCRIBERS`.
3. **Recording sources and commenting CRMs:** the probe of `meetings` and `activities create` instead of
   `RECORDING_SOURCES` and `COMMENTING_CRMS`. After 1–3, a new telephony or CRM CLI needs no change in core.

### Where hooks are the wrong tool

- Core needs an answer before it acts (which record, can you do this): use a point.
- The result changes what a command prints or writes: use a point, so it is in the contract and tested.
- Something should happen for the owner after an event (a message, a follow-up run): that exists as the owner's
  rules on system events and recording rules, owned by core, not by a CLI.

## Not decided here

- Whether point 2 searches the local copy first.

Built in [#3840](https://github.com/WireCatLabs/cli-core/issues/3840): `crmRecord` is kept in the meeting's metadata
under that key, written by core from the typed field, so no store version was needed. The points are listed in
[ARCHITECTURE.md](../ARCHITECTURE.md#extension-points).
