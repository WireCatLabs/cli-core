# Follow-ups: reading the agenda and the chats

Part of the follow-ups skill: `{{command}} skill show follow-ups-agenda`.

## What the agenda holds

`{{command}} tasks agenda --json` (defaults: `--due-within 1d --unanswered 1d --waiting 7d --within 30d`) holds no
message text. Read all of it:

- `stale: true` — the store saved nothing for a day. Say so first: quiet chats may only be unsynced.
- `tasks` — open tasks with `reasons`: `overdue`, `due` (within `--due-within`), `check` (their next check
  passed), `unplanned` (no due date and no next check: plan it now).
- `owed` — someone else wrote last and the owner has not answered for `--unanswered`.
- `waiting` — the owner wrote last and nobody answered for `--waiting`.
- `unsynced` — the chat moved, and its newest message is not stored, so who wrote last is unknown.
  Read it — `{{command}} messages list "<chatId>" --limit 20 --json` saves it too — and judge it like
  the others. Never skip one: a chat nobody synced is how an agreement gets lost.
- `assigned` — open tasks someone else does (`assignees`), oldest first: what others owe the owner. Chase the
  oldest ones whose `due_at` passed or that have none.

Anything not on the agenda waits for its own date. Do not open it.

## The task point of each chat

`review --new`, `inbox`, the owner reading on the phone and other agents all move their own points, so a message
they showed is not yet read for tasks. Work from the task point instead:

```sh
{{command}} tasks status --json                        # per chat: read for tasks through when, how many wait, how many came late
{{command}} tasks review "<chat>" --json               # the messages after the point, oldest first, and the chat's open tasks
{{command}} tasks acknowledge "<chat>" <message id>    # after its tasks are opened, updated or closed: the next review starts after it
```

For each chat with `waiting` above 0: `tasks review`, then open new tasks, update or close the listed `open_tasks`
the new messages settle, then run the `next` step the answer gives (`tasks acknowledge`). Acknowledge only what you
finished; a page with `has_more: true` is followed by the next one.

A chat with `late` above 0 got older history after it was read: `tasks review "<chat>" --since-time <mark.from>`
reads the stretch again (up to 1000 messages), and acknowledging that read clears it. A read again only updates and
closes tasks: `tasks add` refuses a message the point already passed (`task.already-read`) unless it is given
`--open-new`, which you pass only when the owner asked for tasks from that history. When that answer has
`has_more: true` it gives no acknowledge step: the stretch is too long to read again in one page, so tell the owner
and move on. A chat whose history is not stored yet is fetched by `messages sync` first; `tasks review` reads only
the store.

## History is not work

A first sync opens no tasks from old messages (`task_first_pass_per_chat`, 0 by default) and says how many it held.
Do not read old chats looking for tasks. Ask the owner which chats to build, then for each:
`{{command}} tasks scan "<chat>" --json` lists what would open, and `--yes` opens it. Dig deeper into one chat
(`--last 300`) only when the owner asks.

## Whose task it is

A task is something the owner does, or something someone owes the owner. When another person promises the owner
something ("I'll send it tomorrow"), add it with `--type promise --assignee sender`, so it is kept as theirs. In a
group, record only what is asked of the owner or promised to them — unless the owner tagged the group
`watch-tasks`; then record everyone's commitments, with `--assignee sender` when the promise is the sender's own and
no assignee when it is unclear. A task without an assignee is better than a missed one.
`{{command}} tasks list "assignee:any state:open" --json` is what others owe the owner: chase what is overdue.

## Reading around a task or a chat

For a task: `{{command}} tasks show <key> --json` gives its plan and its links. Read around each linked message
rather than whole chats:

```sh
{{command}} messages context "<msg: locator>" --before-n 5 --after-n 10 --json
```

For a chat in `owed` or `waiting`: read around its `lastMessage` the same way.

## Recipes

A recipe is a set of flags, not a new command:

| Recipe | Command |
|---|---|
| Weekly quiet-chat pass | `tasks agenda --waiting 3d --within 90d --json` |
| Groups too, not only people | `tasks agenda "chat_kind:(dialog OR group OR channel)" --json` |
| Before a call with someone | `tasks list 'chat:"<chat>" state:open' --json`, then `tasks show` each |
