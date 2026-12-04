# Provider integration

The SDK exposes separate capabilities rather than a mandatory provider base class. Existing
`MeetingSource` defines ingestion; `MeetingStore` defines persistence and account ownership metadata. Zoom supplies the first
production adapter; the providers below are invented fixtures, not available Meet or Teams clients.

## Choose capabilities

| Capability | Shared orchestration | Host implementation |
|---|---|---|
| `MeetingManagementPorts` | `createMeetingManagement` validates the fields and settings each port declares and controls explicit writes | account-bound API list/get/invitation/create/update/cancel methods |
| `RecordingCatalog` | `syncRecordingArchive` bounds date windows, pagination and progress | provider recording discovery and opaque cursor handling |
| `RecordingTransferSource` | `transferRecording` validates byte limits, response ranges and strong validators | trusted HTTP endpoint, authentication, redirects and response streams |
| `RecordingTransferStorage` | transfer acknowledgement and resume coordination | safe partial files, prefix hashing, atomic publication and retained partial metadata |
| `RecordingSyncCheckpointStore` | exclusive lease and revision-based checkpoint writes | durable storage and cross-process ownership checks |
| `RecordingArchiveScheduler` | schedule validation, preview and explicit installation | OS timers or another host scheduler |
| `MeetingContextPorts` | validates notes, tags, memories and explicit event/person changes; previews by default | shared knowledge records, account ownership and durable evidence checks |
| `MeetingContextStore` | typed event and participant link receipts | atomic scoped ownership, compare-and-set and identity association audit |
| `MeetingReadCapabilities` / `MeetingContextReadCapabilities` | bounded metadata, transcript pages and atomic cue-centered snapshots | account ownership, read-byte preflight and revision-aware reads |
| `MeetingPreparationContextStore` | bounded context for a selected occurrence, without accepting findings | shared stored person/project links, accepted facts and directly sourced tasks |
| `MeetingRelatedHistoryStore` | bounded other-series history through explicit people/confirmed project links | same-account, dated live meeting metadata and independent lookahead |
| `createMeetingPreparationService` | selected upcoming proof, exact-series and related history with cited local context | bind the authorized numeric account, shared store and account-bound upcoming reader |
| `MeetingParticipantSearchStore` | shared CLI/MCP participant discovery and continuation steps | account/query-bound candidate pages, Unicode literal matching and read budgets |
| `readMeetingProjectDiscovery` | one bounded canonical/key/alias page with cited unconfirmed evidence | the existing vocabulary resolver and account-scoped `MeetingSearchStore`; no provider-specific project catalog |
| Project-evidence CLI/MCP adapters | query validation, complete registered entity and frozen continuation | an account-bound `MeetingProjectDiscoveryReader`; host owns lifetime and final output limits |
| `MeetingSearchStore` | bounded hit pages with opaque continuation and coverage | seek pagination, read budgets and account/query-bound cursors |
| `MeetingSearchIndexStore` | explicit bounded maintenance receipt | scoped pending rows and transactional byte-bounded indexing batches |
| `MeetingTranscriptReceiptStore` | exact append outcomes | counts and writes in one transaction, including historical replay |
| `MeetingTranscriptionSource` | bounded recognition segments, provenance and one explicit append | ordinary media files, decoding and an already installed local model |

No capability requires the others. A read-only assistant can expose `get` without recordings or
writes. A recording service can implement a catalog and transfers without managing meetings.
The SDK contains no filesystem, database, vendor client, credentials or automatic provider setup.
cli-core implements the durable meeting store and its evidence/context/semantic services.

## What a meetings tool reads live

Every meetings tool has the same `meetings` group. `meetings list` and `meetings show` read the service and the store
at once, so a meeting a sync has not kept yet still shows. A source declares what it can do; none of it is required:

| Capability | For | Zoom | Meet | Telemost | Phone calls |
| --- | --- | --- | --- | --- | --- |
| `finds` + `find(window, terms, cursor)` | the meetings that may match, for `list` | ✅ | ✅ | — (mail) | — |
| `get(id)` | one meeting with its people, transcript and documents, for `show` and `sync --meeting` | ✅ | ✅ | — | ✅ (Bitrix24) |
| `meetings(since)` and the parts | `sync` | ✅ | ✅ | via mail | ✅ |
| `documents(id)` | a meeting's Drive files | — | ✅ | — | — |
| `MeetingManagementPorts` | `meetings create`, `update`, `cancel`, `invitation` | ✅ | later | — | — |

**`find(window, terms, cursor)`.** `finds.fields` names the `meetings list` fields the service filters and the
operators it reads on each (`{ provider_id: ["term"] }`); `finds.negatable` the ones whose NOT it can send. Every
`find` takes `started_at` as `window` (`{ from?, to? }`, epoch ms, both ends inclusive; an open end is the source's own
default). `terms` are the other parts it declared, each `{ predicate, negated }`. It answers one page, `{ meetings:
[{ meeting, participants? }], next }`, `next` `null` on the last. `find` and `get` take the run's stop signal as their last
argument (`signal?`); pass it to the requests. A read the signal stopped ends the command, not a fallback to the
store.

**One meeting, one id.** Each `meeting.occurrence.id` that `find` and `get` return must be the external id
`meetings()` writes for that occurrence. The store keys a meeting by it, and a matching join link (`join_key`) does
not join two rows, so another id makes a list keep a second row beside the one `sync` writes. Zoom's live answer
carries the meeting number and the instance uuid, so the zoom slice proves with a test that `find`, `get` and
`meetings()` give one id. `show` does not look a meeting up by its join link (the store has no lookup by `join_key`
yet), so `show <meeting number>` offline finds the meeting only when that number is the id the store keeps.

A service that lists no meeting before it starts (Meet: scheduling is Google Calendar's) sets `finds.upcoming: false`.
Its calls are cut at now, and a query that reaches past now, a plain `meetings list` included, names that in
`missing` (`upcoming`).

**`get(id)`** answers one meeting by the service's id, `{ meeting, participants?, transcript?, documents? }`, or
`null` when the service has none.

**How `list` reads, `--backend archive|server|both`**, the words messages search uses, default `both`; `--offline`
reads the store. `serviceCallsOf` (`src/search/service-query.ts`, shared with messages server search) keeps the part
of the query the service can read and leaves out the rest, which only widens a call and never loses a meeting; each OR
branch is a call of its own, at most three (`MEETING_SERVER_BOUNDS`), each up to two pages. Then the whole query runs
once over the store: one result set, the store's order and paging. Each item says `found_in`: `archive` (only the
store), `server` (new from the service) or `both`. A later `--page` asks the service again: `found_in` of that page's
meetings comes from this read, so it cannot be skipped.

- **One zone.** The service's window and the store's query read the query's dates in the same zone and at the same
  instant: the host's `timezone` (the computer's without it) and `now`. `started_at:2026-11-10` is that day in that
  zone on both sides.
- **What is kept.** What `find` returns is kept with `saveSourceMeeting`, the writer `sync` uses (`show` also keeps the
  transcript and the Drive documents); it never moves the sync's cursor. A live read passes the stored row as `kept`:
  an empty field of the service's record (no end, no description) keeps the stored value, and the metadata merges, so
  a thinner list record never empties what sync stored. A list record that changes nothing is not written, so its
  `updated_at` stays.
- **`--backend server`** answers only the meetings this read found, as a bound id list (`MeetingFilter.ids`, one
  `json_each` parameter), however many there are.

A service that cannot be asked — no `find`/`get`, `--offline`, not signed in, refused, rate-limited, unreachable or
failing — leaves
the store's answer and a `missing` line that says why. A meeting the service returned that cannot be kept is counted,
and the answer says how many and why. Past the call or page cap the list may be short. Each of these sets
`meta.complete: false` with one issue, as below; a typed `--backend server` refuses instead of falling back.
`meetings show` takes the store number, the `meeting:` ref or the service's id (`provider_id`), in that order: a
number that is a stored meeting's is that meeting.

| Reason | Code | When |
| --- | --- | --- |
| `meetings.server-offline` | `permission_error` | `--offline` was given |
| `meetings.server-unreachable` | `network_error` | the service could not be reached |
| `meetings.server-signed-out` | `authentication_error` | the service needs a sign-in |
| `meetings.server-refused` | `permission_error` | the service refused the request |
| `meetings.server-rate-limited` | `rate_limited` | the service asked to wait (HTTP 429); a `show` of a meeting the store does not hold fails with that error, not `not_found` |
| `meetings.server-failed` | `provider_error`, or the error's own code | the service could not be read, or a meeting it returned could not be kept |
| `meetings.server-capped` | `outcome_unknown` | the call cap, the page cap or a query of more than 64 OR branches left matches unasked |

Both reads are `{ remote: read, local: read }` and `partial`: reading the service and keeping a copy counts as a read
(owner, 2026-10-27). So under `<PREFIX>_READ_ONLY` they ask the service and keep what it returns, as `meetings sync`
fetches under the lock (`isStoreChange` in `src/cli/effects.ts`). A custom `MeetingStore` implements
`meetingByExternalId(accountId, externalId)` so `found_in` and `show <provider id>` find the stored row; without it
the read asks the list query by `provider_id`. Every `meeting` item lists `untrusted: ["title", "description",
"location"]`, the service's text. `meetings show` adds the participants' names and emails, the chat, the series title
and the attachment and document names; a transcript lists `lines.text` and `lines.speaker`; a summary its text;
`meetings export` its `content`; `meetings people` each match's `display_name` and `email`; `meetings passage` each
cue's `speaker_name` and `text`; `events list` each event's title, description and location; `meetings invitation`
lists `untrusted: ["invitation"]`. `meetings projects evidence` hits are search hits and list theirs.
`meetings passage` marks its structured cues only: the text and Markdown `content` the reader formats carries no
marks. `meetings people` on a store without the bounded capability answers the bounded row without `person`.

**Writes.** Pass `management: createMeetingManagement(scope, ports)` to `addMeetingCommands` and the group mounts
`meetings create|update|cancel|invitation` for the ports given: a service that cannot delete a meeting (Meet) gives
no `cancel` and gets no `meetings cancel`. They mount only inside the group, which needs the store; a meetings tool
has one. Each write's permission key is its path
(`meetings.create`, `meetings.update`, `meetings.cancel`), `ask` by default. `deny` and `readonly` stop it before it
runs (`refuseByCommandPermissions`). The `ask` step is the host's `askFirst`, `askBeforeWrite` from
`@wirecat/cli-core`: it asks at a terminal, `--yes` answers, an agent goes ahead, and with nobody to answer it
refuses with `confirmation_required`. It comes after the change is validated, so a change the service cannot take is
refused without the question. A host that passes `management` without `askFirst` gets a refusal for every write.
The host's `signal` (the run's stop signal) reaches each port's `signal`, so `--timeout` and Ctrl-C end a write or an
`invitation` read.
`--dry-run` answers `applied: false` without asking or reaching the service. What `create` and `update` take is the
ports' declaration ([Remote management](#remote-management)).

## A meeting's Drive documents

A service that saves a meeting's transcript, recording or notes as Drive files (Google Meet) implements the optional
`MeetingSource.documents(occurrenceId)`: `{ fileId, role: "transcript" | "recording" | "notes", title? }[]`. `pull`
saves them as `MeetingSave.documents`. The store writes an `attached` link from the meeting, keyed by the Drive file
id and not by account, so it resolves when any Drive profile imports the file (`linkAttached` in
`src/store/sqlite/files.ts`), in either order; no migration.

- **Listed links only grow.** A file the service no longer lists, an empty list, `null` or a failed read keeps every
  listed link, since Meet forgets a meeting's files after 30 days while the Doc stays. A later listing of a file sets
  its role and title.
- **A transcript version's file** (`TranscriptInput.driveFileId`) is a `transcript` link of that transcript's source.
  A new version of the same source that names another file replaces the link the previous version of that source
  named; a replay of an old version replaces nothing. It never removes or changes a listed link, nor another source's.
- **Where it shows.** `meetings show` lists the links as `documents[]`. A `search all` document hit names its meeting
  (`meeting`) when the search read the meeting's account, and a transcript's hit is dropped when its meeting is among
  the hits. A file two Drive profiles imported
  links the older of its two documents.

## A participant's phone

A phone line's source gives the other side's number in `SourceParticipant.phone`, as the network reported it and
written with `+`, beside `identityExternalId: "phone:<E.164>"`. The store keeps it in `identities.phone`, and the
people matcher links the call to the CRM contact or messenger with that number
([MEETINGS.md](MEETINGS.md#calls-and-the-people-they-link-to)). Leave it out for anyone whose number is not their own
line, such as an operator's extension.

## Stored meeting reads

Import the read interfaces from `@wirecat/cli-core`. A provider using the shared SQLite
store already receives these capabilities; it should not implement another participant index or
transcript-window formatter. Existing store-entry imports of read contracts remain aliases.
A custom `MeetingStore` implements `account(id)` as well as meeting reads: return the provider
and account label for that stored account, or `null` when absent. List items use this metadata
for shared references and cannot be rendered with a guessed owner. Labels do not authenticate users.

Mount `addMeetingCommands` with an already authorized account ID. The host owns connection
lifetime, deadlines, output limits and run metadata. `meetings list [query...]` validates metadata
filters through the shared query registry and returns shared meeting entities in the list envelope; with a
`source` that has `find`, it reads the service too ([What a meetings tool reads live](#what-a-meetings-tool-reads-live)).
The generic MCP adapter accepts equivalent queries; a provider host fixes/removes `account_id`
from caller arguments before dispatch, as Zoom does. Never expose another account through a cursor.

The optional `participantCandidates(query, options)` port reads only observed IDs, names and emails, and the name
of the person each participant is linked to;
it never requires session history or transcript text. Enforce `limit`, `scanLimit`, `maxReadBytes`
and cancellation, and check stored text sizes before loading them. Cursors bind the selected
account and normalized literal query. An empty scan page may still have continuation; edits and
deletions between calls do not form an immutable archive snapshot.

The raw store packet reports `has_more` / `next_cursor`; `meetingPeople` and the shared CLI/MCP
adapters adapt it to `page.limit`, `page.has_more`, optional `page.cursor` and `page.next`.
Preserve that whole answer in JSONL so an empty page does not erase its cursor or coverage.
Page-local identity ambiguity is evidence to review, never speaker attribution or a person link.
A capable store requires an account; older stores retain default legacy reads and refuse explicit
paging options. Use the atomic cue-context port and shared passage formatter for cited context,
rather than reconstructing transcript windows in each provider.

## Exact stored series history

`MeetingSeriesHistoryStore` is an optional read capability, separate from `MeetingStore`. The shared
SQLite store implements it as `store.meetings.seriesHistory({ accountId, externalId, after, before,
limit?, maxReadBytes?, signal? })`. The host selects the authorized numeric store account; `externalId`
is the exact provider series key, not an occurrence ID, title, person name or account label.

The half-open `[after, before)` window uses absolute epoch milliseconds. Defaults are 20 rows and
256 KiB of stored text; hard limits are 100 rows and 4 MiB. The text budget includes the selected
series and occurrence titles/IDs, including one lookahead row, before values are loaded in the same
read snapshot. Returned metadata excludes descriptions, URLs, provider metadata and transcripts.
The row limit bounds hydration, not the database's work finding and ordering eligible occurrences.

Results contain a compact `series` or `null`, `items` ordered by start descending then internal ID
descending, `hasMore`, and `hasUndated`. Soft-deleted series and occurrences are excluded. An empty
window differs from a missing series. Undated occurrences are reported separately because they
cannot be assigned to the window. A full page is only stored history; it establishes neither archive
completeness nor attendee identity. Reads leave search queues untouched and perform no writes.

This capability supports preparation services; it adds no preparation CLI/MCP command. Reuse
bounded transcript evidence and explicit people/project links when composing a brief. Do not call
legacy full-detail hydration for every occurrence or derive membership from matching titles.

## Remote management

```ts
import { createMeetingManagement, type ManagedMeeting } from "@wirecat/cli-core"

const example: ManagedMeeting = {
  id: "opaque/meeting:a", title: "Alice Example planning", kind: "scheduled",
  startTime: "2026-10-11T10:00:00Z", durationMinutes: 30, timezone: "Europe/Madrid",
  agenda: "Bob Sample agenda", joinUrl: null,
}
const calendar = createMeetingManagement(
  { provider: "example-calendar", account: "Alice Example" },
  {
    get: async (id, context) => ({ ...example, id }),
    create: async (change, context) => ({
      ...example, id: "opaque/new:a", title: change.title ?? null,
      kind: change.kind ?? null, startTime: change.startTime ?? null,
    }),
  },
)
const assistant = createMeetingManagement(
  { provider: "sample-assistant", account: "Bob Sample workspace" },
  { get: async (id) => ({ ...example, id }) },
)
await assistant.get("{opaque-uuid}")
const preview = await calendar.create({ title: "Example now", kind: "instant" })
const receipt = await calendar.create({ title: "Example now", kind: "instant" }, { apply: true })
```

Only supplied ports appear in `capabilities`. An unsupported operation fails with
`provider_unavailable` before any provider work. Scope is a detached frozen `{ provider, account }`
snapshot, passed to every port through `context.scope`; caller options cannot replace it. Bind each
adapter's token manager to that account when constructing its ports. An account label alone does not
authenticate a user. IDs remain opaque; numeric ID rules belong to providers that require them.

### What create and update take

`meetings create` and `meetings update` have one shape in every meetings tool: `--title`, `--kind`, `--start-time`,
`--duration-minutes`, `--timezone`, `--agenda` and `--setting <name>=<value>` (repeat it for more), all optional. No
tool overrides them. The ports say which of these their service reads, in `ports.fields`:

| | Type | Says |
|---|---|---|
| `fields.create`, `fields.update` | `MeetingFields` | what one write port reads; absent, every portable field and no setting |
| `.fields` | `MeetingField[]` | the portable fields: `title`, `kind`, `startTime`, `durationMinutes`, `timezone`, `agenda` |
| `.settings` | `MeetingSetting[]` | the service's own settings: a snake_case `name`, a `description`, and `type` `choice` (with `values`), `boolean` or `text` (with `clearable`) |

The command takes only what is declared. Anything else, a portable field or a setting, is refused with
`validation_error` that names the options the service takes: `this service does not take --title on update; it takes
--setting access_type, --setting moderation`. A `choice` setting takes one of its values, a `boolean` takes `true` or
`false`. A `text` setting refuses blank text, unless it is declared `clearable`: then `--setting note=` sends `""`,
which clears it on the service. A setting's name in `--setting` is snake_case, and the value is everything after the
first `=`.
`--setting`'s description and the command's help list the settings with their values, so `commands --json` shows
them. `createMeetingManagement` checks the declaration when it is made: a setting name that is not snake_case (it is
a key of the receipt's `change.settings`), a setting declared twice, one with no description, a `choice` with no
values, or a create that declares `kind` without `startTime` (it could never schedule) is a `configuration_error`.
`management.fields` gives the declaration with its defaults filled in.

Every meeting has a time, and whether a create may start now depends on whether the service can schedule:

- **It cannot** (no `startTime` declared, Meet): every create is an instant meeting that starts now.
- **It can** (`startTime` declared, Zoom, or a port that declares nothing): a create needs `--start-time`, or
  `--kind instant` where `kind` is declared. A create with neither is refused. Over MCP an agent is not asked first,
  so a forgotten start must be an error, not a live meeting.

An instant meeting's `startTime` is "now" when it is sent, after the owner's question: the clock of
`createMeetingManagement(scope, ports, { now })`. A `--dry-run` receipt has `kind: "instant"` and no start. A create
with a start and no kind is scheduled. The answer keeps `id`, `join_url` and the rest of `meeting`, and lists
`untrusted: ["meeting.title", "meeting.agenda", "meeting.join_url"]`, the service's text; an update returns none.

Zoom takes the portable fields and no setting, so it declares nothing. Google Meet's space has no title or time, and
its changes are settings:

```ts
const MEET_SETTINGS: MeetingSetting[] = [
  { name: "access_type", type: "choice", values: ["open", "trusted", "restricted"], description: "who joins without asking" },
  { name: "moderation", type: "boolean", description: "only hosts share, chat and mute others" },
  { name: "auto_recording", type: "boolean", description: "record every call in the space" },
]
const meet = createMeetingManagement(scope, {
  create: async (change, context) => created(await spaces.create(meetConfig(change.settings), context)),
  update: async (id, change, context) => { await spaces.patch(id, meetConfig(change.settings), context) },
  fields: { create: { fields: [], settings: MEET_SETTINGS }, update: { fields: [], settings: MEET_SETTINGS } },
})
```

In a tool that mounts them (`<tool> <profile> meetings …`), a Zoom-like service and a Meet-like one take:

```sh
<tool> <profile> meetings create --title "Example planning" --start-time 2026-11-20T10:00:00+01:00 --duration-minutes 30
<tool> <profile> meetings create --kind instant
<tool> <profile> meetings create --setting access_type=trusted
<tool> <profile> meetings update spaces/abc --setting access_type=restricted --setting moderation=true
```

The third, on Meet, has no title and no start: it starts now, and its receipt has `change: { kind: "instant",
start_time: "<now>", settings: { access_type: "trusted" } }`. Meet has no `cancel`: `endActiveConference` ends a
call, not the space. `meetings update spaces/abc --title X` on Meet is refused.

Timestamps require an explicit offset or Z and normalize to UTC; invalid calendar dates are refused. Duration accepts
integer minutes from 1 through 1440. Timezone accepts an IANA zone. Adapters map these fields and settings into their
own API bodies and handle provider limits.

Mutations return `applied: false` by default and call no port. Literal `apply: true` dispatches once;
`dryRun: true` overrides it. `confirm`, when given, runs after validation and before the dispatch, only when the
write will go. Cancellation before dispatch prevents a write. After dispatch, the
adapter must distinguish confirmed success from `outcome_unknown`; the SDK preserves its error and
never retries. Common errors extend cli-base `CliError` and keep its codes. HTTP status translation
and provider-specific error details remain in the host adapter.

## Recording transfer and archive jobs

`RecordingAssetLocator` uses fixed provider/account scope and opaque occurrence/asset IDs, never a
download URL. The host source turns that locator into a trusted authenticated request. Transfer
enforces `maxBytes`, an optional expected size and validated range/length responses.

A partial is resumable only with a strong ETag, matching locator and valid prefix metadata. The host
must verify the prefix digest and file identity before returning it from `storage.load`. Weak ETags
and missing validators cannot authorize byte append. A changed representation or ignored range
starts a fresh transfer. The host must preserve an already verified final file and atomically publish
new bytes only after success. The shared SDK does not inspect paths or follow redirects itself.

`syncRecordingArchive(catalog, options)` takes an explicit `archive(occurrence, signal)` callback.
It partitions validated dates into monthly windows, bounds pages and entries, and yields completed
archive receipts. Optional checkpoints store pending windows and per-asset acknowledgement
fingerprints. The checkpoint store owns an exclusive job lease and compares revisions on save.
Its configuration key must identify the host's destination and relevant archive policy, so another
account or destination cannot silently reuse progress.

Checkpoint acknowledgement means an earlier archive callback completed; it does not recheck current
file integrity. Completed windows do not guarantee all provider recordings existed or were
available. A receipt deliberately reports `availability: "unknown"`. Use `recheckFrom` to revisit
recent windows for late recordings. Checkpoints hold identifiers and neutral metadata, not URLs,
tokens, transcript content or a claim of global archive completeness.

## Daily schedule planning

```ts
import {
  installRecordingArchiveSchedule, planRecordingArchiveSchedule,
  recordingArchiveScheduleWindow,
} from "@wirecat/cli-core"

const schedule = planRecordingArchiveSchedule({
  name: "Alice Example backup", scope: { provider: "example-video", account: "Alice Example" },
  destination: "/example/archive", from: "2026-10-01", dailyAt: "03:00",
  timeZone: "Europe/Madrid", lookbackDays: 7,
}, { now: Date.parse("2026-10-11T00:00:00Z") })
const window = recordingArchiveScheduleWindow(schedule, { now: Date.parse("2026-10-12T00:00:00Z") })
const preview = await installRecordingArchiveSchedule({
  backend: "example-scheduler", install: async () => {},
}, schedule)
```

Planning and window selection are pure and take the clock as an argument. A schedule stores the
selected scope, destination and limits without credentials or shell commands. Installation previews
by default; `{ apply: true }` calls the host scheduler once. The host persists the definition,
translates the daily local time into an OS timer, invokes archive jobs and handles uninstall/status.
The SDK neither installs a service nor chooses an OS scheduler. Daily time uses the selected IANA
zone; the discovery window uses UTC dates and a bounded recent lookback.

## Owner context and local transcription

`createMeetingContext(scope, accountId, ports)` captures the provider/account label and numeric
store account. Its `change` method previews by default; `apply: true` dispatches once and `dryRun`
overrides application. The store adapter checks ownership and evidence when writing. Scope labels
are not authorization. Participant association moves the chosen identity only; names never authorize
person merging. A target person observed in another account needs explicit selection of that account.

`transcribeMeeting` describes selected media on preview and runs recognition only on explicit apply.
Native hosts verify file identity and content, decode bounded chunks and use installed models without
implicit downloads. Coarse timestamps use `recognition.timing: "fixed-windows"`; they do not claim
word alignment or speaker recognition. Local sources are separate from provider transcripts and
retain model/media provenance. A failed or cancelled recognition never appends partial rows. The
existing target is appended atomically; no occurrence is created from guessed meeting metadata.

`indexSearch` maintains a bounded pending batch explicitly; raw `searchHits` paging never drains queues.
The higher-level `searchMeetingHits` service refreshes pending batches before reading. Hosts that
require reads without index writes should bind the raw port and state that coverage can be pending.
Hit continuation bounds rows inside one meeting. Its coverage reports pending indexing and unknown
archive completeness. It is a live view, not a snapshot across modifications between calls. Exact
append receipts do not imply bounded legacy meeting-history hydration in a producer adapter.

## Decoding a recording, and cloud speech

`decodeChannels(bytes)` from `@wirecat/cli-core` gives one `Pcm` per channel at 16 kHz. A stereo call keeps
one speaker per channel whatever the format: Opus, Vorbis, FLAC and MP3 by the bundled decoders, and WAV, GSM, AAC
and M4A by the machine's ffmpeg, which keeps a mono file one channel and mixes a file of more than two channels down
to two. `mixed` is true only when a host's own `Ffmpeg` seam answers one `Pcm`. Every channel stops at an hour of
audio. `decodeChannelsFile(path, { maxBytes })` hands a WAV or GSM file to ffmpeg by its path, so a recording of
gigabytes is never read into memory; only its samples are held. `decodeAudio` mixes the channels into one, for a
caller that wants one text.

Speech goes to an outside service only when the owner asks for it: for every tool at once with the shared speech
setting (`wcat models speech set openai …`, the `speech` section of the shared config, the owner's ruling
of 2026-12-03), or for one profile. A host that offers the profile level declares three profile settings in its own
schema, `transcribe_engine` (`local` or `openai`), `transcribe_model` and `transcribe_url` (checked with
`transcribeUrlAllowed`), and hands the profile's own section (never a CLI's shared defaults) to `transcriptionEngine`.
Each of the three the profile leaves unset comes from the shared speech setting, so a host with no such settings
(`configured: {}`) follows the shared one. `TRANSCRIBE_SETTINGS` lists the three for the host's owner-only guard: an
agent, by its markers or in a terminal (`agentOf`), changes none of them; `models speech set` and `unset` are owner
only too. The engine's `chosenIn` says where the engine came from (`profile`, `shared` or `default`), and each failure
names the level of the value at fault, with a fix at that level: `wcat models speech set local` for the shared one,
`<tool> <profile> config set transcribe_engine local` for a profile's.

```ts
const engine = await transcriptionEngine({ app, profile, env, keyring, configured, model, notify: renderer.warn, signal })
const recognize = (pcm: Pcm) => engine.recognize(pcm)
const recognition = engine.recognition
```

`local` uses the local speech model `model`. `openai` sends each channel to an OpenAI-compatible
`/audio/transcriptions` through `cloudSpeech`: the profile's `transcribe_url`, else the shared speech setting's
`--base-url`, else the address the shared AI model is set to (`wcat models ai set openai --base-url …`), else OpenAI's own. The key is the one kept for that address in the
shared keyring entry; `wcat models ai keys set <address>` stores it alone, without changing the shared AI model. The
model is `transcribe_model`, else the shared speech setting's `--model`, else `gpt-transcribe`. A refusal before any
audio, while the shared setting chose the service, adds that it did and names `wcat models speech set local`.

It refuses before any audio is read: a local model not downloaded, the voice detector missing (it comes with any local
speech model), a `transcribe_url` in plain http off this computer or with a user name, key or query in it
(`model.address-refused`), a read-only process, local only on, no key for an address off this computer
(`transcription.no-key`, naming `wcat models ai keys set <address>`). `notify` gets one line before the first request,
naming the host the audio goes to. Each stretch of speech the voice detector finds is one request of at most ten minutes, under the provider's
25 MB per file; `recognize(pcm, { bundle: true })` sends fewer, longer pieces when the turns do not matter. A host
that cuts the audio itself into pieces of at most ten minutes (Zoom's 30-second windows) passes `bundle: true` to
`transcriptionEngine`: each piece is one request, and no voice detector is needed.

`engine.failure(error, rerun)` is what the host lists for a recording that failed: the reason, a fixed message that
names the engine, the cause and the command that fixes it (`fix`), never the provider's own text, and `stopsRun` when
the same cause refuses every other recording too (a refused key, no credit left, the service unreachable). `rerun` is
the host's words that run that one recording again, such as `meetings transcribe id:12`. An error it does not know
answers `undefined`, and the host keeps its own wording.

## Native file and WAV helpers

Native connectors can import `openOrdinaryFile` and `syncDirectory` from
`@wirecat/cli-core`, and `preflightWavAudio` and `openWavAudio` from
`@wirecat/cli-core`. These host helpers sit outside the pure meeting module and
import no store, provider or speech engine.

WAV preflight takes explicit byte and duration budgets (at most 4 GiB and 24 hours), validates PCM16
mono/stereo at 16 or 48 kHz, and hashes the complete file. Its frozen plan omits the path and must
stay in the same process: reconstructing it from JSON is refused. Opening verifies file identity,
layout and content again; a single-use iterator produces at most 30 seconds of 16 kHz mono samples
per window. Consuming the entire iterator verifies the bytes read against the preflight hash.
Close the source in a `finally` block, and commit recognition only after successful completion.
Neither helper installs a model or converts compressed audio/video.

`openOrdinaryFile` rejects a symlink at the selected path and verifies ordinary-file identity before
returning its read handle; callers close that handle. Directory syncing persists POSIX publication
entries and propagates failures; Windows returns without directory syncing. Hosts remain responsible
for trusted parent directories, destination names and provider-specific publication journals.

## Verify adapters

The testing entry point exports runner-independent contracts using invented fixtures:

- `meetingStoreContract` and `meetingTranscriptStoreContract` verify durable ingestion and history.
- `meetingManagementContract` verifies previews, explicit single writes and cancellation. Its factory
  must supply invented meetings and injected transports because cases can apply writes.
- `recordingTransferStorageContract` verifies partial identity, acknowledgement and prefix behavior.
- `recordingSyncCheckpointStoreContract` verifies empty state, reopen, lease ownership and revision
  checks. The memory checkpoint store supports pure orchestration tests; it is not durable storage.

Each contract case exposes `{ name, run }`. Give each case a fresh fixture and keep filesystem tests
inside an isolated temporary home. Test the host's URL trust, token selection, filesystem races,
cross-process locks and OS scheduler separately; the pure SDK cannot establish those guarantees.

## Upcoming occurrence reads

`createUpcomingMeetingReader(scope, port)` is a read-only SDK foundation for one selected provider
meeting or recurring series. It does not discover the owner's next meeting across a calendar or
build a preparation brief. The provider/account scope and port are captured when the reader is
created. `next(meetingId, {after, until, limit?, maxReadBytes?, signal?})` uses absolute epoch
milliseconds and a half-open `[after, until)` window. Defaults are 100 normalized entries and
1 MiB; hard limits are 1000 entries and 4 MiB. Invalid requests fail before provider I/O.

The provider supplies a `MeetingOccurrenceSchedule`: its meeting ID, single/recurring/unscheduled/
unknown kind, optional IANA timezone, explicit occurrence entries and completeness/missing-capability
status. Recurring verified entries require occurrence IDs; a series start date alone is insufficient.
Keep provider date parsing and wire-response byte limits in the adapter. The shared reader validates
the detached normalized answer, its UTF-8 budget and row count, then selects the earliest active
candidate within the window. It never retries a provider failure or performs a write.

`candidate` can be useful even when `verifiedNext` is false. A verified-next claim requires a
verified candidate, a complete schedule for this selected series/window, no active unverified entries
and no simultaneous candidate ambiguity. Cancelled entries are excluded. Missing detail access is
represented by an incomplete schedule and `missing` capabilities; do not start login or change app
settings. Completeness here does not establish full calendar coverage or identify attendees.
The result retains inspection, cancellation, undated and unverified counts. `coverage.simultaneous`
counts candidates at the earliest eligible instant: zero for no candidate, one normally, and more
than one for an ambiguous selection. Late cancellation
refuses the result. Importing this SDK never opens a provider, database or model.

The SDK has normalized synthetic provider proofs. The
[preparation SDK](MEETING-PREPARATION.md) composes a selected upcoming series with bounded stored
context. Hosts can opt in to the registered answer entity and shared CLI/MCP preparation adapters
from `./cli`; see that guide for mounting and resource ownership. Broad calendar discovery and
reviewed findings intake remain separate work. Core does not mount provider commands automatically.

## Reverse project suggestions from supplied evidence

`createMeetingProjectCandidateReader` from `@wirecat/cli-core` captures a provider/account,
a numeric store account and a narrow `vocabulary` reader. Its input and output types are exported
from `/meetings` and `/services`. It suggests existing global projects from evidence already selected
by the host. It does not search all meeting history, infer membership or write a project link.

```ts
import { createMeetingProjectCandidateReader } from "@wirecat/cli-core"

const suggest = createMeetingProjectCandidateReader(
  { provider: "example-calendar", account: "AliceExample" },
  selectedAccountId,
  { vocabulary: store.knowledge },
)
const candidates = await suggest({
  reference: `meeting:${selectedAccountId}/${meetingId}`,
  title: "Harbour Example planning",
  cues: evidence.items.map(({ reference, fingerprint, text, revision }) => ({
    reference, fingerprint, text, revision,
  })),
})
```

The host authorizes and hydrates that source before calling the SDK. Supplied cue fingerprints and
revision markers are retained, not revalidated against stored transcripts. Evidence must belong
to the selected account and parent meeting. The reader detaches input before asynchronous I/O and
never broadens selection. No input changes the captured provider/account or vocabulary grant.

Defaults/hard maxima: one project vocabulary call, 128 projects, 64 KiB of catalog names/keys/aliases,
ten candidates, 100 supplied cues, 65,536 characters per cue, 8,192 per title and 64 KiB of supplied
text in total. References and fingerprints have separate fixed bounds. `limit`, `maxProjects` and
`maxVocabularyReadBytes` can lower these bounds; `bytes` defaults to 16 KiB and takes 1–64 KiB for
the serialized SDK packet. Catalog over-budget errors remain explicit refusals; they never become
an empty match result. Select a known project for existing project-evidence search when the
catalog exceeds the bounded grant; this SDK does not silently sample the first projects.

Matching uses NFKC, lowercase and collapsed whitespace, preserving accents and literal punctuation.
Unicode letters, numbers, combining marks and underscores define word boundaries. This is neither
stemming nor semantic similarity: `año` differs from `ano`, and `HAR` does not match `HARBOR`.
No model or download is needed. Candidates use stable numeric project-ID order, not confidence
ranking. The same normalized term belonging to multiple projects stays ambiguous, even when an
output limit hides one. Repeated cue references/normalized aliases do not multiply support;
conflicting data for the same cue reference is refused.

Each candidate retains its canonical project reference, matched term/alias ID and separate
`metadata-title` hints or transcript references/fingerprints/revisions. At most twenty matches
per project are returned, with `omittedMatches` counting additional matches. Coverage also retains
the total omitted-match count when output projection hides per-project details. `association` and
coverage retain unconfirmed status and unknown archive completeness. Input and vocabulary
fingerprints let a caller detect changed evidence or catalog versions; no continuation snapshot
or accepted finding is implied. Output trimming removes whole candidates, retaining mandatory
coverage, total candidates, `hasMore` and `outputLimited`; increase bytes or narrow explicit input
rather than treating omitted projects as absent. If mandatory provenance cannot fit, the reader
refuses the byte limit. This SDK is not added to preparation or exposed as a CLI/MCP tool by itself.


## Reverse project suggestions from stored meetings

`createStoredMeetingProjectCandidateReader` from `/services` adds authorized, bounded hydration over
the supplied-evidence SDK. Pass the captured provider/account, numeric account ID, bounded
`meetings` read capabilities (including `account`) and `vocabulary`. It verifies the stored owner
before reading metadata or transcripts. It never opens a provider connection or writes to the store.

The reader uses the existing meeting evidence service: one transcript page, up to twenty cues by
default (maximum one hundred), a 32 KiB cue packet and at most 64 KiB stored text per read. A fixed
eight-call store budget also bounds custom readers returning partial pages; the separate global
project catalog remains one read of at most 128 projects and 64 KiB. Exceeding a read bound refuses
explicitly. Metadata is read once; the title is captured before transcript I/O. Reads are live, not
one transaction or a frozen archive snapshot. The SDK result retains the evidence fingerprint,
read limits, skipped revisions, continuation and unknown archive completeness alongside candidate
provenance. Its output budget includes that metadata and removes whole candidates when needed.

`addMeetingProjectCandidatesCommand`, `readMeetingProjectCandidates`,
`meetingProjectCandidatesTool` and `callMeetingProjectCandidatesTool` are exported from `/cli`,
following the existing preparation adapters. The host injects the stored reader and owns resource
closure. The command mounts under an existing `meetings` group:

```text
example meetings projects scan meeting:1/2 --cues 20 --bytes 16384 --json
```

The raw MCP tool is `meeting_project_candidates`, with `ref`, `limit`, `cues`, `bytes`,
`max_read_bytes` and `cursor`. Both adapters validate unknown fields and name the field in a
`validation_error` before calling the host reader. Success is an item envelope with execution
`meta`; the registered `meeting_project_candidates` entity and every nested field use snake_case.
`meta.truncated` reports bounded candidate output or more evidence, while `meta.complete` reports
read issues; neither asserts a complete archive. `bytes` bounds the item JSON, separately from the
host's envelope/rendered-output budget. MCP errors preserve the host's supplied failure context.

Resume with `item.evidence.coverage.next_cursor` and the same parent `ref`. A cue cursor continues
within a revision; a transcript cursor continues after a fully read revision, including an empty
one. The next page rematches the title and selected evidence against the live project vocabulary;
project IDs may repeat between pages. Fingerprints can change between calls. Candidate omission
is separate from evidence continuation: increase `limit`/`bytes` to retain more matched projects,
and use the evidence cursor to examine more transcript cues. A null cursor with byte-truncated
zero cues means a single cue did not fit the fixed evidence budget; it is not proof of no match.

Provider hosts must opt in to the global vocabulary grant explicitly. Base registers
`--meeting-project-candidates`; it does not mount the tool on its own. The SDK and adapters add no
preparation default or remote provider transport. Confirm a suggested project link through the
existing reviewed finding workflow; a title match or alias collision never confirms membership.


## Bounded series inventory

`createMeetingSeriesInventoryReader` from `/meetings` captures a provider/account and a narrow
`MeetingSeriesInventoryPort`. The port reads exactly one bounded page; it must not call a full-array
management API and slice its result. The SDK validates the request before I/O, captures its values,
passes a frozen scope/window/read budget, validates and detaches the returned candidates, and never
loops over pages. No database, migration, credentials or provider implementation is added here.

Call `page({after, until, limit?, maxReadBytes?, bytes?, cursor?, signal?})`. Times are absolute
milliseconds, with an increasing window of at most 366 days. Defaults are one hundred candidates,
64 KiB normalized provider-page bytes and 64 KiB result JSON bytes. Hard maxima are one hundred
candidates and 1 MiB for either byte budget; the result budget has a 2 KiB minimum. Titles are
nullable and at most 8,192 characters; IDs and raw provider cursors are bounded identifiers. A
returned cursor must also fit the 4,096-character public cursor budget. Input bytes bound the
normalized DTO; transport adapters must separately bound HTTP response reading before JSON parsing.

Each candidate has an exact provider `meetingId`, nullable title, schedule kind and nullable
`scheduledStartAt` hint. No join URL or source permalink is accepted. Old recurring start dates,
undated entries and hints outside the requested window are retained and counted. Inventory hints
never prove the next occurrence: after selecting the exact ID, call `createUpcomingMeetingReader`
with the same captured scope and window. Do not choose a series by a similar title alone.

Coverage distinguishes a provider-window selection from a provider inventory, retains partial
source status and `hasMore`, and always says `calendarCompleteness: "unknown"` and
`occurrenceProof: "not-read"`. A terminal provider page does not prove that every calendar or
permission scope was searched. Empty pages with continuation remain resumable; permission errors
propagate and never become empty successful pages. Oversized input/output pages refuse without
silently dropping candidates or advancing a page; lower `limit` or raise the appropriate byte bound.

Continue with the returned opaque cursor and the same provider/account and absolute window.
The cursor binds this selection and carries only the provider continuation, not credentials or
an authorization grant. The adapter must enforce the captured scope on every request. Repeated
non-advancing provider cursors are rejected. Caps may be lowered on a later page. Pages are live;
IDs can repeat across pages and fingerprints describe only the returned packet. No snapshot or
whole-calendar completeness is implied. Optional shared CLI/MCP adapters are described below. Provider transports and an explicit host
grant remain required; the SDK does not widen an existing server's tools.


## Inventory CLI and MCP adapters

`addMeetingSeriesInventoryCommand`, `readMeetingSeriesInventory`, `meetingSeriesInventoryTool`
and `callMeetingSeriesInventoryTool` from `/cli` take an injected provider/account-bound reader.
The command mounts `meetings scheduled` under an existing meetings group. It is a remote read,
marked `offline: false`. Generic command routers offer it under the selected profile's permissions.
A host explicitly mounts the raw `meeting_series_inventory` tool and owns any credential, request
and resource lifetime. No provider or default server tool is mounted by Core.

The CLI accepts `--since-time`, `--before-time`, `--limit`, `--max-read-bytes`, `--bytes` and
`--cursor`. MCP accepts `after`, `until`, `limit`, `max_read_bytes`, `bytes` and `cursor`. ISO
windows default to now and seven days ahead. Syntax, absolute dates, the 366-day window bound,
unknown fields and cursor structure are checked before the host callback; errors name the field.
The selected account/window binding is checked again by the SDK before provider I/O. The public
`validateMeetingSeriesInventoryCursor` helper checks bounded structure and strict UTF-8 without
returning or authorizing a provider continuation.

Success is a registered `meeting_series_inventory` item envelope with execution metadata.
Provider series IDs stay strings in `items[].meeting_id`; they are not stored meeting references.
Start hints and the absolute window become zoned ISO timestamps. The standard cursor `page`,
source fingerprint, requested limits and mandatory coverage remain. A zero-row page can still
have `page.has_more: true`. `meta.complete` reflects partial-source status and `meta.truncated`
reflects continuation; neither is a claim of complete calendar discovery or a verified next call.
No join or evidence URLs are added.

Replay `page.next_cursor` with the returned absolute `after` and `until`; reusing a relative default
clock with an old cursor can change the selection. The page can repeat IDs because reads are live.
A provider response naming different window bounds, contradictory continuation, invalid
schema or oversized item fails explicitly. Wire-format bytes are checked again after ISO mapping
and MCP text escaping. The adapter never silently drops candidates or advances another provider
page to satisfy an output budget. Lower `limit` or increase the relevant bounded byte grant.

The shared command is included in command lint and the unchanged generic personal-MCP catalogue
proof. Synthetic CLI/MCP tests exercise two invented providers, identical wire items, strict raw
arguments, frozen continuations, unknown coverage, cancellation, invalid provider dates and budgets.
Native providers must separately prove bounded HTTP and selected-credential behavior.

## Provider answer contracts

Prefer an existing shared entity for a command's answer. When a provider must retain its own public wire fields,
call `answerEntity(command, "provider_recording", schema)` from `@wirecat/cli-core` with a Valibot object
schema. The shared command contract, help field reference and `--json` projection all use that schema.
The binding belongs to that command instance; it cannot replace a shared entity or alter another program.
Validate real synthetic command answers against the advertised contract, including preview and applied variants.

For a correlated batch whose `--json` fields belong to each nested answer, pass `{ project: payloadSchema }`
as the fourth `answerEntity` argument. The result contract still describes the complete correlated wrapper;
field validation uses the payload schema. The shared meeting batch command declares this itself.

Portable ingestion, export, association, transcription and embedding receipt schemas live in
`MEETING_RESULT_ENTITIES`. A host adapts the SDK's numeric IDs and camelCase records through
`meetingResultItem(entity, value)` before rendering the public answer. The SDK's internal types
remain unchanged; the host output boundary owns that conversion.
