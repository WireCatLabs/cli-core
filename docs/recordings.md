# Recording rules

A recording rule says what WireCat makes of recorded calls and meetings: which sources and recordings it takes, the
steps that process each one (a prompt, a model, an output shape), where the results go, and how much it may spend.
Rules and prompts live in the shared store, so every WireCat tool and Desktop see the same ones.

Processing is off until you run `wcat recordings start`. What a rule makes is kept on the recording in WireCat, where
search finds it, and is sent to each CRM, Notion page or folder the rule names ([Sending the outputs](#sending-the-outputs)).

## A rule

```json
{
  "sources": [{ "tool": "beeline", "profile": "work" }],
  "match": { "kind": "call", "direction": "any", "min_seconds": 60 },
  "trigger": { "on": "new" },
  "transcribe": { "when_missing": true, "wait_hours": 24 },
  "steps": [
    { "id": "summary", "prompt": "call-summary", "model": "default", "output": "note" },
    { "id": "todo", "prompt": "action-items", "output": "tasks" }
  ],
  "deliver": [
    { "to": "wirecat" },
    { "to": "crm", "tool": "hubspot", "profile": "sales", "on": "contact+deal", "comment": "summary", "tasks": "todo" },
    { "to": "folder", "path": "/home/me/Notes/Calls", "format": "obsidian", "steps": ["summary", "todo"] }
  ],
  "limits": { "recordings_per_run": 20, "tokens_per_run": 60000, "tokens_per_day": 1000000 },
  "ask_first": false
}
```

| Field | What it holds |
|---|---|
| `sources` | tools and profiles, each named: `beeline`, `pbx` (Asterisk), `b24` (Bitrix24 calls), `zm` (Zoom), `gcal` (Meet), `mail` (Telemost). No profile is picked for you |
| `match` | `kind` (call, meeting, any), `direction` (in, out, any), `min_seconds`, `outcome` (Asterisk and Bitrix24), `client` (`has_phone`, `tags`, `deal_stage`), `participants`, `title_contains`; all must match |
| `trigger` | `on`: `new` (default), `schedule` with `at` (HH:MM, this computer's local time), or `manual` |
| `transcribe` | `when_missing` (default true) and `wait_hours` (default 24) for a provider's transcript |
| `steps` | `id`, `prompt` (a prompt's name), `model` (`default`, the shared AI model, or your agent while none is set; `agent`; or `{provider, base_url, model}`, the key stays in the keyring), `output` (`text`, `note`, `tasks`), `provider_summary` (`use` or `only`), `max_chars` |
| `deliver` | `wirecat` (default); `crm` (HubSpot, Attio, Bitrix24, amoCRM) with `comment` and `tasks` steps; `notion` with `parent` or `into`; `folder` with a full path and `format` (`markdown`, `obsidian`) |
| `limits` | per run: `recordings_per_run` (20), `tokens_per_run` (60,000); per day: `tokens_per_day` (1,000,000) |
| `ask_first` | false by default; true makes every delivery but WireCat wait for the owner |
| `language` | the language of the outputs: `call` (the call's own, the default) or a code such as `en` |

## Commands

```sh
wcat recordings rules create "sales calls" --file sales-calls.json
wcat recordings rules list
wcat recordings rules show "sales calls"
wcat recordings rules update "sales calls" --field tokens_per_day=2000000
wcat recordings rules update "sales calls" --status disabled
wcat recordings rules export "sales calls" --output sales-calls.wirecat.json
wcat recordings rules import sales-calls.wirecat.json --name "sales calls 2"
wcat recordings rules delete "sales calls"
```

`create`, `update`, `import`, `delete` and `export --output` are the owner's alone: an agent, over MCP or in a terminal,
may read rules and never change one. An export carries the rule and the text of the owner's own prompts its steps use,
never a key or a recording, and never replaces a file; an import lands switched off, and refuses a file that carries its
own text for a built-in prompt.

## Running rules

```sh
wcat recordings start
wcat recordings status
wcat recordings stop
wcat recordings rules test "sales calls" --since 7d
wcat recordings rules test "sales calls" --meeting meeting:1/42 --draft
wcat recordings rules run "sales calls" --since 30d
wcat recordings rules run "sales calls" --meeting meeting:1/42 --replace
wcat recordings list status:failed
wcat recordings list --limit 20 --page 2
wcat recordings show meeting:1/42
```

`start` puts a job on this computer's timer. Every 15 minutes each enabled rule takes the calls and meetings held since
the rule was made, and `--since` takes older ones. A rule with `"on": "schedule"` waits for its hour. Each step runs once per recording, so a run that stops halfway goes
on where it stopped, also after the source was synced again. `--replace` makes the outputs again after a prompt changed.

`test` shows which recordings a rule takes and about how many tokens they need. With `--meeting` it shows the whole
prompt, and `--draft` also asks the model, which costs tokens the daily limit does not count. It saves nothing.

`list` shows each recording with its rule and one status: `done`, `failed`, `skipped`, `pending` (a step waits for your
agent) or `waiting` (the next run goes on). `show` is the run log: every step with its output, prompt version, model,
tokens and cost, and every destination.

A step's model runs under the same two settings as every other model: `models local-only`, and `models chats`. The
background job cannot ask, so a model outside this computer needs `wcat models chats set allowed`. Run by hand, `--yes`
answers for that run. Starting, stopping, testing and running rules is the owner's alone.

A missing transcript is made by the source's own CLI (`beeline`, `pbx`, `b24`), tried once an hour until
`wait_hours` is over. The hours count from when WireCat stored the call, and a later sync does not restart them. Until
then the recording is `waiting`. After that it ends `skipped`, and later runs leave it alone. Its reason is
`recordings.transcription-failed` with the source's own words as the why (for a call whose audio the phone provider
deleted, `b24` says the portal refused the download, HTTP 404), or `recordings.no-transcript` when no try was made. Once
the call has a transcript, `recordings rules run <rule> --meeting <ref>` takes it again.

### Limits

A run stops before the step that would go over a limit, and the recordings left wait for the next run. A step's size is
estimated before it runs, so a long answer can end a little over. Tokens are what the model reports, or an estimate when
it reports none. The day starts at midnight, this computer's time.

```text
Rule "sales calls": daily token limit reached (18,000 of 19,000 tokens used today)
Why: the next step needs about 1,312 tokens, which would go over 19,000
Fix: wcat recordings rules update "sales calls" --field tokens_per_day=38000
Next: 1 recording waits and runs after the limit resets at 00:00 (in 3 h 20 min)
```

Every failure of a run has these four lines, and the same as data in `details`: `rule`, `recording`, `step`, `why`,
`fix`, `next`, `desktop` and, for a limit, `limit` with `used`, `max` and `resets_at`.

### Steps your agent writes

A step with `"model": "agent"` calls no model. A step with `"model": "default"` (or no `model`) does the same while no
shared AI model is set: an API key is optional, and without one your own agent writes the step. Once you set a model
with `wcat models ai set <provider> --model <model>`, the next run calls it instead. A step with its own
`{provider, model}` never goes to the agent: a missing or wrong model there stops the run and says how to fix it.

`rules show` and `rules test` print who writes each step, for example:

```text
step note: your agent writes it (no AI model is set; for a model instead: wcat models ai set <provider> --model <model>)
```

The run marks such a step `pending` and keeps the prompt it would have sent. This is no failure: the run lists the
recording under `waiting` and exits 0, and `rules run "<rule>" --meeting <ref>` names the two commands in `next`.
A `text` answer shows in `wcat meetings show <ref>` as the summary's `content`.
Your agent (Claude Code, Codex) reads that prompt in `show` and writes the answer:

```sh
wcat recordings list status:pending
wcat recordings show meeting:1/42
wcat recordings update meeting:1/42 "sales calls" summary --file answer.json
```

The answer is text, or the note or tasks JSON the step's `output` names. `update` fills only a step that waits, and
changes no rule or prompt, so a scheduled agent under the read-only lock may run it. The next run goes on with the
later steps and the places. Give the step `"agent": "claude-code"` (or `codex`, …) and only that agent's sessions may
write it; any other caller is refused and nothing is saved.

### Sending the outputs

Once a recording's steps are done, the run sends the outputs to each place in `deliver`. It runs your own CLI with the
profile the rule names.

- A CRM gets a comment and one task per item on the call's record. The candidates are the record the call's own source
  bound it to, when the CRM is that source's account (Bitrix24 binds a call to a lead, deal or contact), and the
  records the CRM holds under the client's number (`<tool> <profile> records lookup`); a converted lead brings the
  deal and contact it became. The first of these levels with any candidate wins:
  1. an open deal;
  2. an open lead, made before the call or within an hour after it;
  3. a contact;
  4. a closed deal (won or lost), or an open deal the CRM last changed over three months (90 days) before the call:
     such a deal was left, not closed;
  5. a closed lead (lost, a duplicate, converted).

  Inside a level the call's own binding wins, else the newest. A bound record the lookup did not return counts as an
  open one of its kind. Only a call with no candidate at all is skipped, as `no CRM record`; a company, or an open lead
  made later than an hour after the call and not bound to it, is no candidate. The run log names the
  chosen record's level and the other candidates with theirs, so you or your agent can send the note elsewhere.
  `show` says why a place was skipped. Once fixed, `rules run "<rule>" --meeting <ref>` sends it with the outputs
  already made, so no model is called again. A CRM that could not be asked (a timeout, a lost sign-in) is also among
  the run's failures, unless the call is bound: then the note goes on the binding and the run log says the lookup
  failed. A CRM CLI without `records lookup` (or without its `--target`) leaves only the binding; for a call bound to
  none, the comment goes on the client's one contact in WireCat's copy, and the run log says so. With `"on": "contact+deal"`, a
  contact's one open deal in WireCat's copy gets the comment too, and the tasks instead of the contact.
- The comment starts with the call it is about, then a blank line and the note: `Заметка по звонку 7 декабря, 14:05
  МСК (<manager>), WireCat:` for a rule in Russian, `Note on the call of December 7, 14:05 MSK (<manager>), WireCat:`
  otherwise. The time is in the call's own zone (the portal's for Bitrix24), or else this computer's.
- `rules test "<rule>" --account <tool>/<profile>` shows the record each recording's note would go on in that CRM, before
  the rule has such a place. It asks the CRM and writes nothing.
- Whether a CRM takes tasks depends on the version of its CLI. Saving a rule (`rules create`, `update`, `import`)
  asks the installed CLI with `<tool> commands info activities create --json`, and refuses `tasks` (or `comment`) for
  one that does not take it, with the fix. A CLI that is not installed on this computer's PATH, or does not answer,
  is not checked then; the send names the problem. The background run may see another PATH than the terminal or
  Desktop that saved the rule.
- Notion gets a new page under `parent`, or in the database `into`.
- A folder gets one Markdown file per recording. `--replace` rewrites that file. It never posts a second CRM comment
  or Notion page.

Each write is sent once. A write that failed waits for `retry`. A write whose answer was lost (`outcome_unknown`, such
as a CLI that did not answer in 2 minutes) may be there already, so `retry` sends it only when you name that place.

```text
Rule "sales calls", beeline meeting:1/42 of 2026-12-03 20:40: hubspot/work:comment:contact did not take the outputs
Why: hubspot work asks before activities.create, and nobody can answer in the background
Fix: hubspot work config set permissions.activities.create allow, or set ask_first in the rule
Next: then send it again: wcat recordings retry meeting:1/42 hubspot/work:comment:contact; the other places got theirs
```

With `"ask_first": true`, each write waits for you instead. `show` lists it as `proposed`, with its id and text.

```sh
wcat recordings retry meeting:1/42
wcat recordings retry meeting:1/42 hubspot/work:comment:contact
wcat recordings confirm 7 --file edited.md
wcat recordings confirm 7 --file - < edited.md
wcat recordings reject 8
```

`confirm` sends a proposal as it is, or with the text of `--file` (`-` reads stdin). A changed text is marked
`edited: true` on the delivery, and `retry` sends the edited text. `reject` drops it, and it is not proposed again;
its text is deleted after 30 days. These three commands are the owner's alone: in a terminal, or from WireCat
Desktop, never over MCP.

## Prompts

Prompts are templates on channel `ai`, under `prompt/<name>`, and use the `templates` commands. Five are built in, in
English and Russian: `call-summary`, `next-steps`, `crm-note`, `meeting-minutes` and `action-items`.

```sh
wcat templates list channel:ai
wcat templates show prompt/call-summary --locale en
wcat templates create prompt/call-review --file call-review.liquid
wcat templates edit prompt/call-summary --locale en --file mine.liquid
wcat templates preview prompt/call-review
wcat templates reset prompt/call-summary --locale en
wcat templates delete prompt/call-review
```

A prompt is Liquid with the variables `transcript`, `recording`, `participants`, `client`, `deal`, `previous` and
`steps`. It is checked before it is saved: it must render on a synthetic call with a client and a deal, and on one
with neither. `delete` removes the owner's own prompt and is refused while a rule uses it; a built-in one is put back
with `reset`. Every replaced text stays in the history, and `edit --undo` brings it back.

## Errors

A rule that fails its check saves nothing, and the error lists every problem at once: where it is in the rule, what is
wrong, the fix, and the command to run once it is fixed. `details.problems` holds the same as data, each with its
`reason`. The reasons are `recordings.*` and `template.*` in [reasons.md](reasons.md).

```text
rule "sales calls" was not saved: 2 problems
- sources.0: beeline has no profile "home"; its profiles are work. Fix: name one of them, or sign it in first: beeline home session start
- steps.0.prompt: there is no prompt "my-review". Fix: see the prompts with: wcat templates list channel:ai; make one with: wcat templates create prompt/my-review --file <file>
Nothing changed. Once fixed, run: wcat recordings rules create "sales calls" --file sales-calls.json
```
