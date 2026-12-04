# Plan: events, notifications and webhooks

<!-- cspell:words dont HMAC rowid -->

Status: design, rewritten after the owner's direction of 2026-12-01. Decided by the owner on 2026-12-03: NEED-9 A,
NEED-10 A, NEED-11 A, NEED-12 B, NEED-13 A, NEED-14 A, NEED-15 A, each as this plan picked. Slice 1 (events) is
built, with the differences listed under [Built in slice 1](#built-in-slice-1); slices 2–5 are not. It replaces the
2026-11-01 "events and push" design of this PR; what carried over and what was dropped is under
[What changed from the first design](#what-changed-from-the-first-design).

## Why

The owner (2026-12-01): "separate notifications and events. events can be very different - they can be audit trail,
important actions eg sync started/ended etc. I'd build a detailed events system with different types so they can be
filtered. for now I'd just build a foundation and use events only for important stuff so we dont drown in events logs
that takes time and space. And notifications are actually to notify user, they also can have different media - eg
desktop app, os native, email, messenger etc, I'd think through how we can route them and react to events with
notifications. so notification is what user sees, event is technical - what happened in the system. webhooks are not
events, they are webhooks, we can generate events optionally based on them (dont want to spam events, only important
stuff) but in general they just send in some data that should be processed. It's important to have retention on
webhooks and notifications".

So there are three separate parts:

| Part | What it is | Who reads it | Example |
|---|---|---|---|
| **Event** | A technical record that something happened in the system. Typed, filterable, few. | agents, CLIs, Desktop, the notification rules | `sync.finished`, `auth.expired`, `schedule.failed` |
| **Notification** | A message the person sees, on one or more channels. | the person | "tg work: sign-in expired, run `tg work auth login`" on the desktop and in Telegram |
| **Webhook** | Data a provider sends in. Received, checked, kept for a while, processed into the store. | the processor of that provider | a GitHub push, a Telegram bot update, a Gmail change signal |

A webhook may cause an event (only an important one), and an event may cause a notification (only through a rule).
Neither is automatic.

## Words

"Event" already means five things in cli-core. This plan names its own record a **system event** and its table
`system_events`, so none of these change:

- `events` and `event_series`: calendar events (`src/store/sqlite/schema.ts:1402`, `src/store/sqlite/events.ts`).
- `chat_events`: a chat's service messages, such as a member who joined (`schema.ts:709`).
- `task_events`: a task's own history with before and after values (`schema.ts:1803`).
- Run record events: the lines of a run's trace file (`src/runs/events.ts`).
- `watch --events`: the messenger stream with edits and receipts (`src/cli/messenger/watch-command.ts:30`).

"Notification" also already means WireCat news in Desktop: `src-tauri/src/notifications.rs` reads product notices
(info, update, security) from `api.wirecat.dev` (wirecat-desktop `docs/dev/notifications-api.md`). That feed stays as
it is. In the interface it should be called "News" once this plan's notifications appear, so the two lists are not
confused.

## What we already have, and how it maps

Paths are relative to cli-core `main` at `97bcf978` (3.8.10) unless named.

| What exists | Where | What it is in this plan |
|---|---|---|
| Run records: one folder per command run, trace lines with no content, kept 30 days (failures), 7 days (successes), 3 days (successes that wrote the store) | `src/runs/run.ts:120-122`, `src/runs/events.ts:1-12` | **Not events.** A debug trace. A system event may carry the `run` id that produced it, so a reader can open the trace |
| Provider logs: the messenger library's warnings per profile, a capped file | `src/runs/provider-log.ts:16-21` | Not events. A source for one later event type (decrypt failures over a threshold) |
| `agent_actions`: every MCP tool call, actor, target and status, never arguments; kept 90 days | `schema.ts:2743`, `src/store/sqlite/log-pruning.ts:8` | **The audit trail of agent calls already.** Not copied into `system_events`. `events list --category audit` can show it later as a view (slice 5) |
| `task_events`: task history with values | `schema.ts:1803` | Stays the task history. Not system events |
| `syncs` table: account, kind, start, finish, status, counts, error | `schema.ts:111` | Exists in the schema, but no code in `src` inserts into it; only `account-purge.ts:81` deletes from it (searched for inserts, inferred unused). The owner's "sync started/ended" becomes the `sync.*` event types; `syncs` goes to CLEANUP in a later migration |
| `serve`: the messenger sync, one per profile under a lock | `src/cli/messenger/serve-command.ts:40-45`, `src/background/lock.ts:8` | Emits `server.started` / `server.stopped` and its catch-up as `sync.*` |
| Schedules: `--notify-on always\|failures\|never`, a desktop notice through `notify-send`, `osascript` or a Windows toast, and `--deliver-to` routes | `src/background/schedules.ts:97-102,425-460,665-691` | **The first notifications.** The OS sender becomes the `os` channel; `notifyOn` becomes a default rule |
| Delivery routes: `telegram-bot:<profile>/<chat>` and `email:<profile>/<address>`, run through the owner's own `tg` or `mail` | `src/background/deliver.ts:13-15,240` | **The channel model.** Each route names its profile; new channels are new route kinds |
| Message templates per key, channel (`telegram`, `email`, `text`) and language, editable, an agent may not change them | `src/background/report/templates/`, `src/background/report/stored-templates.ts:12`, `src/cli/templates-command.ts:143` | Notification text. Each notifiable event type gets a template key `event/<type>` |
| `decision_requests`: a bot message with buttons that asks the owner to decide | `src/store/sqlite/schema/decision-requests.ts` | The pattern for a notification that asks for an answer (later) |
| `inbox` / `review --new`: per-chat points of what was already shown | `src/cli/messenger/inbox.ts`, `points.ts` | A reader's own cursor. Unchanged; `events list --since` uses a sequence number instead |
| Bot webhooks: a receiver on local port 9466 behind a tunnel, 3 MB cap, secret check | `src/cli/bot/webhook-receiver.ts:2-6`, `src/cli/bot/port.ts` | **The first inbound webhook.** Its pattern becomes the general receiver |
| `bot_updates`: raw updates deduplicated on `(account_id, external_id)`; payload nulled 30 days after handling | `schema.ts:88`, `src/store/sqlite/bot-updates.ts:54`, `log-pruning.ts:8-22` | **The retention pattern for webhooks.** Kept as it is in v1 (NEED-14) |
| Desktop digest notice: `notify-rust`, which reports a click (Tauri's notification plugin has none on desktop) | wirecat-desktop `src-tauri/Cargo.toml:37-38`, `src-tauri/src/commands/digests.rs:176-185` | The `desktop` channel's OS notice while the app is open |
| Desktop digest routes: bots, own Telegram users and mailboxes read from the tools | wirecat-desktop `src-tauri/src/digest_routes.rs:1-5` | The route picker the notification rules reuse |
| Daily log pruning in any process | `log-pruning.ts:30-45` | Where every retention below runs |

## Part 1. Events

### What an event is

A short typed record: what happened, in which tool and profile, about what, at what level. **No content**: no
message text, titles, names, addresses or URLs, the rule run records already follow (`src/runs/events.ts:4-11`). A
reader that wants more follows the ref with the command it already has.

```json
{"seq":812,"type":"sync.failed","category":"sync","level":"error","tool":"tg","profile":"work",
 "subject":"account:3","run":"20261201T084431Z-sync-a81f2c","data":{"code":"auth_expired","messages":0},
 "count":1,"at":"2026-12-01T08:44:31.120Z"}
```

### The type registry

One file in cli-core, `src/events/types.ts`, lists every type. `emit` refuses a type that is not in it, so the list
stays the whole truth. Each entry:

| Field | Meaning |
|---|---|
| `type` | `<area>.<what>`, such as `sync.finished` |
| `category` | `sync` · `schedule` · `auth` · `server` · `store` · `webhook` · `notification` · `audit` |
| `level` | `info` · `notice` · `warning` · `error` |
| `data` | the allowed keys and their kinds (codes, counts, durations, ids); anything else is dropped at `emit` |
| `collapse` | seconds within which the same type and subject only adds 1 to `count` on the last row |
| `notifiable` | whether a rule may turn it into a notification; it then has a template `event/<type>` |

A CLI adds its own types to the same registry through cli-core (`tg.session.revoked`), never at run time.
`<tool> system-events types --json` prints the registry, so agents and Desktop learn the types without reading code.

### Which events v1 emits, and why

Only what a person or an agent would act on, or what explains a later problem. About 12 types:

| Type | Level | Why it is worth a row |
|---|---|---|
| `sync.started` / `sync.finished` | info | The owner's own example. One pair per `sync` command and per `serve` catch-up, never per message. `data`: counts, duration |
| `sync.failed` | error | What broke and its code. The most common reason to tell the person |
| `auth.expired` | error | A sign-in or token was refused; nothing syncs until the person signs in again |
| `schedule.finished` / `schedule.failed` | info / error | Replaces the result the schedule now only shows as a notice. `data`: schedule name, exit code, cost |
| `server.started` / `server.stopped` | notice | A `serve` (and later the one background server) came or went, with the version |
| `store.migrated` / `store.reset` / `store.restored` | notice | Explains why a reader must reload in full |
| `permission.changed` | notice, category `audit` | `config set permissions.*`, `mcp.authority`, a webhook or a rule added. Rare and worth keeping longer |
| `webhook.failed` | warning | A received webhook could not be processed after its retries (Part 3) |
| `notification.failed` | warning | A notification reached none of its channels (Part 2) |

Not in v1: memory, fact and task changes, messages, MCP calls (already in `agent_actions`), every webhook received.
Each can be added later with its own volume budget.

### How events are written

An app call, `emit(store, type, fields)`, at the points the table lists, inside the same `write()` when the change
itself is a store write. **Not SQL triggers.** The first design used triggers so that every write by every CLI build
emitted; with only about 12 important types at known points, a trigger would mean noise or a trigger per type. The
cost: a CLI built before the release that adds `emit` writes no events. Nothing depends on the log being complete,
and each CLI bumps cli-core within a release.

### Volume budget and retention

- **Budget:** a normal day stays under about 200 rows. `collapse` keeps a loop from writing more: a `sync.failed`
  every minute for an hour is one row with `count: 60`. A type that goes over 1,000 rows a day writes one
  `events.flooded` warning a day and keeps collapsing, so a bug cannot fill the disk.
- **Retention** (NEED-13), in the daily pruner: `info` 14 days, `notice` and `warning` 30 days, `error` and the
  `audit` category 90 days. Also a cap of 50,000 rows, oldest `info` first.
- **Size** (inferred, not measured): about 300 bytes per row with its indexes, so the cap is about 15 MB.

### Where it is stored

`wirecat.db`, the one store every tool shares: Desktop and agents read one place, backups carry it, and `store reset`
starts it again. The migration is version 87 (86 went to organization merges), taken by the slice 1 PR itself as
COORDINATION.md's rule of 2026-12-01 says (no reservation PR); it is additive and keeps `minCompatible`.

```sql
CREATE TABLE system_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,  -- never reused, so a reader's cursor never points at another event
  type TEXT NOT NULL,
  category TEXT NOT NULL,
  level TEXT NOT NULL,
  tool TEXT NOT NULL,                     -- 'tg', 'mail', 'wcat'
  profile TEXT,                           -- the profile name a person knows; null for store-wide events
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,  -- when the event is about one account
  subject TEXT,                           -- a ref: 'account:3', 'schedule:morning'
  run TEXT,                               -- the run record's id, when one exists
  data TEXT,                              -- JSON, only the keys the registry allows
  count INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL,                    -- first occurrence, ms
  last_at INTEGER NOT NULL                -- last collapsed occurrence, ms
);
CREATE INDEX system_events_by_type_at ON system_events (type, at);
CREATE INDEX system_events_by_level_at ON system_events (level, at);
```

`AUTOINCREMENT` matters: without it the rowid of a deleted newest row may be reused
([AUTOINCREMENT](https://www.sqlite.org/autoinc.html)). One writer at a time means `seq` order is commit order.
`store_settings` gets an `events_store_id` so a reader can tell a replaced file from the same one.

**Code layout, as every store table has it.** The SQL blocks in this plan only illustrate; the tables are Drizzle
tables in `src/store/sqlite/schema.ts` (or a file under `schema/`), the migration is generated and listed in
`src/store/sqlite/manifest.ts` with the tables it adds, and each table gets one adapter in `src/store/sqlite/`
behind a store interface, as `MailRulesStore` is for `mail_rules` (`src/store/sqlite/mail-rules.ts:45`). Account
data keys on `account_id` with a foreign key to `accounts`, as `bot_updates`, `syncs` and `mail_rules` do. Commands
reach the store only through these interfaces.

### How agents, CLIs and Desktop read them

| Command | What it does |
|---|---|
| `<tool> system-events list [--since <seq>] [--type sync.*] [--category auth] [--level warning] [--tool tg] [--profile work] [--limit 100] --json` | One page: `{ store, head, floor, profiles: "all", events: [...] }`. With no `--profile` it reads every profile and says so; it never picks one |
| `<tool> system-events watch --since <seq\|now> [filters] --json` | NDJSON until stopped. Polls `PRAGMA data_version` every 250 ms (1.3 µs a check, no commit missed: [cli-testing#281](https://github.com/WireCatLabs/cli-testing/pull/281)) and reads new rows by `seq`. `{"kind":"reset"}` when the file was replaced |
| `<tool> system-events types --json` | The registry |

- `--since` below `floor` fails with `system-events.truncated` and `{ since, floor, head }`; the reader starts again from
  `head`.
- MCP: a read-only `events_list` tool with the same filters (slice 5). Agents that can run a command use the CLI.
- Desktop: an **Activity** view (filters by category and level) and the Tools page's per-tool "last sync" and "needs
  sign-in" read from `events list`.

### Live pages in Desktop are not an event feature

The first design's slice 1 was a live Memory page built on one event per changed row. That is the volume the owner
does not want. A page learns that its data changed without event rows (NEED-10): `<tool> store watch --tables
memories,facts,tasks --json` polls `data_version`, and when it moves runs one cheap query per named table
(`count(*)` and `max(updated_at)`) and prints only the tables whose answer changed. The page re-reads that list. No
rows are written. During a sync `data_version` moves on most checks (228 of 405 in the measurement), but the
per-table query filters those out.

## Part 2. Notifications

### What a notification is

What the person sees. It is made in two ways:

1. **From an event, by a rule.** `auth.expired` → "tg work: sign in again".
2. **Directly by a feature that is already about telling the person:** a schedule result, a digest, later a decision
   request. These keep working as today and move onto the same channels and delivery records.

### Channels

A channel is a route kind, as `--deliver-to` routes are today (`src/background/deliver.ts:13-15`). Every route that
leaves the computer names its profile; there is no default account.

| Channel | Route | Status | Notes |
|---|---|---|---|
| `os` | `os` | exists as `notify()` (`schedules.ts:425-460`) | `notify-send`, `osascript`, a Windows toast. No profile. Lost when no notification service runs; never fails the run |
| `desktop` | `desktop` | new | Stored for WireCat Desktop: a bell with the unread list, and an OS notice through `notify-rust` (it reports a click) while the app is open. Read on open when it was closed |
| `email` | `email:<profile>/<address>` | exists | through `mail <profile> messages send` |
| `telegram-bot` | `telegram-bot:<profile>/<chat id>` | exists | through `tg <profile> bot messages send` |
| `saved-messages` | `saved-messages:<tool>/<profile>` | new | The owner's own "Saved messages" through the user session. Needs no bot. tg already takes `me` as the chat (`tg <profile> messages send me …`; tg-cli `src/telegram/chats.ts:7,60`); max not checked, may need the same target |
| later | `webhook-out`, Slack, mobile push, WhatsApp bot | — | `webhook-out` is the first design's signed outbound webhook (Standard Webhooks), now a channel |

### Rules: from events to notifications

A rule says which events become a notification, and where it goes. Rules live in the store (NEED-12), in
`notification_rules`, like `mail_rules` already do (`src/store/sqlite/mail-rules.ts`): one place for every tool,
carried by backups, changed only through commands.

```json
{"name":"sign-in","match":{"type":["auth.expired","sync.failed"],"level":"error","tool":"*","profile":"*"},
 "to":["os","desktop","telegram-bot:me-bot/123456"],"quiet":"22:00-08:00","bypassQuiet":false,"dedupe":"6h",
 "enabled":true}
```

- **Match** on type patterns, category, minimum level, tool and profile. `profile: "work"` makes a rule per profile.
- **Shipped defaults** use only `os` and `desktop`, which need no profile: `auth.expired`, `sync.failed`,
  `schedule.failed`, `notification.failed`. A schedule's `--notify-on` and `--deliver-to` keep their meaning and are
  read as that schedule's own rule.
- **Quiet hours** in local time, per rule or one global value. During them a notification is held and sent as one
  summary when they end. `bypassQuiet` lets one rule through, for example `auth.expired` before a morning digest.
- **Dedupe:** one notification per rule, type and subject within `dedupe` (default 1 hour). The event's `count`
  goes up; the person is not told again.
- **Rate limit** per channel: at most 10 an hour. The rest wait and go as one "and 7 more" message.
- **Text:** the template `event/<type>` per channel and language, the system the digest already uses. The text is
  built on this computer.
- **Only the owner adds or changes a rule.** A rule can send activity to a chat or an address, so an agent caller is
  refused, as for templates (`templates-command.ts:143`) and `mcp.authority`.

### Who sends them

Two rules from today's schedules hold: **a run never sends on its own behalf** (only the schedule file names a
route, "the run itself never sends", `src/background/deliver.ts:7-11`), and **a read-only run cannot send** (scheduled
agents run with `<PREFIX>_READ_ONLY=1`, "so it reads and drafts and cannot send", `src/cli/schedule/schedule-command.ts:726`).
So in v1 (NEED-11):

- **`os` and `desktop` are shown by the command that wrote the event, at its end.** They stay on this computer.
- **Channels that leave the computer** (`email`, `telegram-bot`, `saved-messages`) are sent only by a process that
  is neither an agent caller nor read-only: the schedule host after a run (as `schedules.ts:665-691` does today), or
  the next command the owner runs in any tool, which sends what is due, a few per command. Inside an agent call or a
  read-only run the delivery stays `pending`.
- When the one background server exists (the first design's NEED-5 and NEED-6: it never stops on its own, "Start at
  login"), it sends everything, and commands stop doing it.

### Delivery state

```sql
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule TEXT,                -- null when a feature sent it directly
  event_seq INTEGER,        -- the event it came from, when one did
  key TEXT NOT NULL,        -- template key, 'event/auth.expired', 'report/morning-digest'
  level TEXT NOT NULL,
  title TEXT, body TEXT,    -- rendered text; nulled by retention
  created_at INTEGER NOT NULL, read_at INTEGER
);
CREATE TABLE notification_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  route TEXT NOT NULL,      -- 'os', 'telegram-bot:me-bot/123456'
  status TEXT NOT NULL,     -- pending | sent | failed | held (quiet hours) | suppressed (dedupe, rate)
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER, error_code TEXT, sent_at INTEGER
);
```

- Retries: 1 minute, 10 minutes, 1 hour, 6 hours, then `failed` and one `notification.failed` event.
- `error_code` is the cli-base code, never the message, as schedules keep it (`schedules.ts:232-237`).
- **Retention:** the text (`title`, `body`) is nulled after 7 days; rows and deliveries go after 30 days.
- **Privacy:** the text stays on this computer for `os` and `desktop`. For `email`, `telegram-bot` and
  `saved-messages` it leaves the computer, so event templates say refs and codes only by default ("tg work: sign-in
  expired"). A title or a name in the text needs an opt-in per rule (the first design's NEED-4, still open).

### Commands

| Command | What it does |
|---|---|
| `<tool> notifications list [--unread] [--status failed] --json` | Recent notifications and their deliveries |
| `<tool> notifications read <id\|all>` | Marks read; Desktop's bell uses it |
| `<tool> notifications rules list\|add\|set\|remove\|test <name>` | `test` sends a sample through each route of the rule |
| `<tool> notifications quiet set 22:00-08:00` | The global quiet hours |
| `<tool> notifications retry <id>` | Sends a failed delivery again |

## Part 3. Webhooks (inbound)

### What a webhook is

Data a provider pushes to us: a Telegram or WhatsApp bot update, a GitHub push, a Gmail or Drive change signal. It
is **not** an event. It is received, checked, kept raw for a while, and processed into the store by that provider's
code. Only an important outcome writes an event.

### Today

Only bots: `bot watch --public-url` listens on local port 9466 behind the owner's tunnel, refuses a body over 3 MB,
checks the secret header, and keeps each update in `bot_updates`, deduplicated, with its payload nulled 30 days after
handling (`webhook-receiver.ts:2-6`, `bot-updates.ts:54`, `log-pruning.ts:8-22`).

### The pipeline

1. **Receive.** One local listener, the one the bot receiver already is, with a path per source:
   `POST /hooks/<tool>/<profile>/<source>`. The profile is in the path the owner registered with the provider; the
   receiver never guesses it. Size cap per source.
2. **Verify** per source, before anything is stored: Telegram's secret token header, an HMAC signature (GitHub
   `X-Hub-Signature-256`, Standard Webhooks), Google's signed token for Pub/Sub push, a channel token for Drive.
   A failed check is answered `401` and **not stored**; only a counter per source and hour is kept.
3. **Store raw**, in the same transaction as the dedupe check, then answer `2xx` at once. Providers retry a slow
   answer, and processing must not hold the request.
4. **Process** by the source's processor into the store, outside the request: a bot update becomes a message, a
   GitHub push updates the code domain, a Gmail or Drive signal starts the sync that exists. Failures retry with
   backoff; after the last try the webhook is `failed`.
5. **Emit an event only when it matters:** `webhook.failed` (processing gave up), `webhook.rejected` (more than 10
   failed checks from one source in an hour: one event, not one per request), `webhook.expiring` (a Gmail watch or a
   Drive channel must be renewed within a day). A received or processed webhook writes no event.

### Storage and retention

```sql
CREATE TABLE inbound_webhooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),  -- resolved from the URL's tool and profile when received
  source TEXT NOT NULL,                                 -- 'github', 'gmail', 'telegram-bot'
  external_id TEXT NOT NULL,                            -- the provider's delivery id
  headers TEXT,                                                     -- only the headers the processor needs
  payload TEXT,                                                     -- nulled by retention
  status TEXT NOT NULL,       -- received | processed | ignored | failed
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER, error_code TEXT,
  received_at INTEGER NOT NULL, processed_at INTEGER,
  UNIQUE (account_id, source, external_id)            -- the dedupe, as bot_updates has it
);
```

- **Retention** (NEED-13): the payload is nulled 7 days after `processed` or `ignored`, and 30 days after `failed`
  (time to replay it after a fix). The row, which keeps the dedupe, goes after 90 days. Rejected requests are never
  stored.
- `bot_updates` stays as it is in v1 and keeps its own 30 days (NEED-14). New sources use `inbound_webhooks`.

### Commands

| Command | What it does |
|---|---|
| `<tool> <profile> webhooks list [--status failed] --json` | Received webhooks: source, status, times, error code; never the payload |
| `<tool> <profile> webhooks show <id> --json` | One, with the payload while it is kept |
| `<tool> <profile> webhooks replay <id>` | Processes it again |
| `<tool> <profile> webhooks receive [--public-url …]` | The listener, as `bot watch --public-url` runs it today; later hosted by the background server |
| `<tool> <profile> webhooks register <source>` | Registers the URL and secret with the provider; the secret goes to that tool's keyring entry and is never printed |

## Rollout

Each slice ships on its own and is useful alone.

| Slice | What ships | Estimate |
|---|---|---|
| **1. Events foundation** | Reserve the migration version (own PR). `system_events`, the registry, `emit` with `collapse` and the flood guard, pruning, `events list`, `events types`, `events watch`. Emitters: `sync.*` (the `sync` command and `serve` catch-up), `auth.expired`, `schedule.*`, `server.*`, `store.*`. Tests: an unknown type is refused, unknown `data` keys are dropped, a loop collapses into one row, pruning keeps `error` longer than `info`, `watch` sees another process's `emit`, a replaced file prints `reset`. Release and bump the CLIs | cli-core 2–3 days |
| 2. Notifications v1 | `notifications`, `notification_deliveries`, `notification_rules`, shipped default rules; channels `os`, `email`, `telegram-bot`; quiet hours, dedupe, rate limit, retries; `event/<type>` templates; schedules move onto it; `notifications` commands with the agent guard. Desktop: the bell and the `desktop` channel's OS notice | cli-core 3–4 days, desktop 1.5 days |
| 3. Inbound webhooks v1 | `inbound_webhooks`, its retention, the general receiver on the bot listener, `webhooks list/show/replay/receive`, the first new source (NEED-15) | cli-core 3 days |
| 4. More channels | `saved-messages` in tg and max; Desktop's rule editor with the digest route picker | 2 days, desktop 1.5 days |
| 5. Reading more | Desktop Activity view; MCP `events_list`; `events list --category audit` over `agent_actions`; `store watch` for live pages (NEED-10) | 2–3 days |
| 6. The background server | The first design's server (one per user, started by commands, never stops on its own, Start at login): it sends notifications, hosts the webhook listener and renews Gmail and Drive watches | 4–5 days, desktop 1 day |
| 7. Later | `webhook-out` channel (signed, Standard Webhooks); `bot_updates` folded into `inbound_webhooks`; events for memory, task and message changes, each with its own budget; notifications that ask for a decision, on the `decision_requests` pattern | — |

## Built in slice 1

- **The command is `system-events`, not `events`.** `events` is already the calendar command in wcat, gcal and the
  meeting CLIs, so `<tool> events list` would collide. Every `events list|watch|types` in this plan means
  `system-events`.
- **`--profile` is not a flag of its own.** The profile typed as the first word (`tg work system-events list`) narrows
  the list, as in every other command; without one every profile is read and the answer says `profiles: "all"`.
- **Filters are query fields, and the reader's place is `--cursor`** (the release after 3.10.5), as WC-CMD-12 and the
  vocabulary's paging flag ask: `system-events list "level:(warning OR error)" type:sync.* tool:tg --cursor 812`.
  `level:warning` is that level only. `list` answers the shared list envelope (`page.next_cursor`); a cursor past
  the head is `system-events.ahead`, so a replaced store is told. `watch` without `--cursor` starts from now.
  `--since`, `--type`, `--category`, `--level` and `--tool` in the tables above read as these fields.
- **`watch` streams with `--jsonl`** (`{"type":"item"}` and `{"type":"reset"}` records), as other persistent commands
  do; `--json` is refused.
- **`events_store_id` is set when a store is first opened for writing**, not by the migration: the test harness copies
  one migrated store, and a value written in a migration would then be the same in every copy. `store restore` renews
  it.
- **`account_id` has no foreign key**, so an older build that purges an account, and does not know this table, is not
  refused.
- **Written events:** `sync.started|finished|failed` (`messages sync`, a serve's catch-up, a documents CLI's `sync`),
  `auth.expired` (only when a held sign-in is refused), `schedule.finished|failed`, `server.started|stopped`,
  `store.migrated|reset|restored`, and `events.flooded`. `permission.changed`, `webhook.failed` and
  `notification.failed` join the registry with the slice that writes them.

## Built in slice 2

- **Commands use the vocabulary's words:** `notifications list|show|mark-read|retry` and
  `notifications rules list|show|create|update|delete|test`. `read` is `mark-read`; `add|set|remove` are
  `create|update|delete`, as recording rules have them. `rules test` runs a rule over stored events and sends
  nothing, because `test` in the vocabulary does none of what it reports. There is no global `quiet set`: quiet hours
  are per rule.
- **`list` filters with query fields** `level`, `tool`, `rule` and `read` (`read:false` for `--unread`), and pages
  with `--cursor`.
- **A rule file** is `{"match": "<system-events query>", "to": [...], "quiet_hours": "22:00-08:00",
  "bypass_quiet": false, "dedupe": "1h"}`. `match` is the `system-events list` query, parsed once when the rule is
  saved. Shipped rules are in code; `update` on one saves the owner's copy, and `delete` on that copy restores it.
- **`schedule.failed` is not a shipped rule:** a schedule already tells the owner by its own `--notify-on` and
  `--deliver-to`, and a second notice of one failure is noise.
- **Who sends (NEED-11 A):** `startCli` runs the notices after every command. The first look at a store starts at
  its newest event, so the history is not told. `os` is shown, except in a command WireCat Desktop ran
  (`WIRECAT_CALLER=desktop`) for a notification that also has a `desktop` route: there it is marked `suppressed`, and
  Desktop shows its own notice. `desktop` is marked sent at once, for the bell to read; in the rule's quiet hours
  (unless `bypass_quiet`) it is held like every route, and the first command after they end marks it sent. The bell
  lists a held one all the same; only Desktop's notice waits. Other routes are sent only when the caller
  is neither an agent nor read-only; deliveries are claimed for 5 minutes, so two commands at once do not send one
  twice. Under `commands --serve` the notices wait for the next command.
- **Not in slice 2 yet:** owner-editable `event/<type>` templates (the text is built in code in English and Russian,
  refs and codes only), and schedules moving onto the delivery records (they still send by `--deliver-to`).

## What changed from the first design

- **Events are few and written by the app**, not one per changed row by SQL triggers. The table is `system_events`,
  because `events` is the calendar table. The migration number 42 is long taken; the next free one is reserved when
  slice 1 starts.
- **The live Memory page no longer depends on events** (NEED-10).
- **"Webhooks" now means inbound data.** The first design's outbound webhooks (config entries, signing,
  `webhook_deliveries`) become the later `webhook-out` notification channel. Its NEED-1 (who sends outbound
  webhooks), NEED-2 (where they are set) and NEED-7 (how a receiver gets the secret) are superseded and come back with
  that channel.
- **Kept:** NEED-5 (the server never stops on its own) and NEED-6 (Start at login on the Tools page) hold for slice 6.
  NEED-4 (refs only in messenger text by default) now applies to notifications. NEED-8 (a loopback stream for
  non-CLI apps) stays open with default A, no stream. NEED-3 (claim history) no longer touches this plan.
- The `data_version` measurement ([cli-testing#281](https://github.com/WireCatLabs/cli-testing/pull/281)) still
  decides how `events watch` and `store watch` learn of a change.

## Decisions

All answered on 2026-12-03, as picked below. NEED-9: the owner asked to see the v1 list; it was shown
the same day.


- **NEED-9 · Is the v1 event list right?** A: the about 12 types in [Which events v1 emits](#which-events-v1-emits-and-why).
  B: also memory, fact and task changes now. Pick **A**: it is what the owner asked ("only important stuff"), and B
  can be added type by type with its own budget.
- **NEED-10 · How does a Desktop page refresh live without per-row events?** A: `store watch` with a cheap per-table
  check, no rows written. B: short-lived change events kept 1 day. Pick **A**: no log grows, and it covers every
  table a page shows.
- **NEED-11 · Who sends notifications before the background server exists?** A: `os` and `desktop` at the end of
  the command that wrote the event; email and messenger channels by the schedule host or the owner's next command,
  never from an agent call or a read-only run. B: wait for the server (slice 6). Pick **A**: it keeps today's rule
  that a run never sends, and slice 2 ships without the server's risks. The cost: an email or Telegram notice about
  an event in an agent's run waits until the owner next runs a command.
- **NEED-12 · Where do routing rules live?** A: in each tool's config. B: in the store, `notification_rules`, like
  `mail_rules`. Pick **B**: events cross tools, Desktop edits one list, backups carry it.
- **NEED-13 · Retention numbers.** Events: `info` 14 days, `notice`/`warning` 30, `error`/`audit` 90, cap 50,000 rows.
  Notifications: text 7 days, rows 30. Webhooks: payload 7 days after processing, 30 after failure, rows 90. Pick
  **these**, each a setting the owner can change later.
- **NEED-14 · `bot_updates` and the new webhook table.** A: keep `bot_updates` as it is; new sources only in
  `inbound_webhooks`. B: move bot updates into the new table now. Pick **A**: no migration of a working path in v1.
- **NEED-15 · The first new webhook source.** A: GitHub (an HMAC check, and push replaces polling for the new code
  domain). B: Gmail (needs a Google Pub/Sub topic and a watch renewed every 7 days). C: none until a user asks. Pick
  **A**, the simplest check and a domain that just shipped (inferred: no user has asked yet).
