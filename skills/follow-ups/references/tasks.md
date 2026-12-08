# Follow-ups: deciding and writing tasks down

Part of the follow-ups skill: `{{command}} skill show follow-ups-tasks`.

## What you see, what you do

| What you see | Do |
|---|---|
| A promise, a request, a question someone waits on | `tasks add <msg> --type promise\|request\|question --category <name>` with a plan; `tasks categories` lists the names |
| `tasks add` answers `created: false` | the message already has that task (a rule made it): `tasks update` that one |
| `tasks add` refuses with `task.duplicate-candidates` | read the listed tasks: the same job → repeat with `--into <key>`; a different one → repeat with `--new` |
| `tasks add` answers `follow_up_of` | the message is about a task closed lately: a new task was opened and linked to it, the closed one stays closed — plan the new one |
| `tasks duplicates list` lists pairs a rule opened | one job → `tasks merge <task> --into <other>`; two jobs → `tasks duplicates reject <task> <other>`; the meaning cannot tell (mum's gift or dad's) → `tasks duplicates defer <task> <other>` for the owner. A wrong merge: `tasks unmerge <task>` |
| A task that is done (the reply came, the file was sent) | `tasks close <key> --as done --certainty <0..1> --reason "<one line>"` — say honestly how sure you are; below the owner's threshold the task stays open with `close_suggestion` and the owner decides, so do not close it again |
| A task still open, nothing new | `tasks update <key> --remind-time <when>` — 1d if hot, 3d–7d if not |
| A task with the wrong category | `tasks update <key> --category <name>` |
| A task you are about to work on with other agents around | `tasks claim <key>`, and `tasks release <key>` when you stop |
| An `owed` chat that needs no answer (thanks, a sticker) | nothing; it leaves the agenda on the next message |
| A `waiting` chat with an open question of the owner's | a task for it, and a follow-up draft |

## The plan every task gets

So the next run needs no rereading:

```sh
{{command}} tasks update <key> --title "<action and its object>" --due <when> --remind-time <when> \
  --description "Owes: <me → them | them → me>
Counterpart: <name>
Done when: <one observable line>
Next step: <one line>
Keywords: <3–5 words to search for it>"
{{command}} tasks link <key> <msg: locators that matter> <document URLs> --chat "<other chat it spans>"
```

Never paste message text into a description: link the message. The store keeps no copy of what a person wrote, so
a deleted message leaves nothing behind.

## On a timer

`{{command}} schedule agent follow-ups claude "<prompt>" --at 08:30` runs the skill every morning. Then you run with
the CLI's read-only variable set (`WCMAX_READ_ONLY=1` for max). The task work still runs: `tasks scan --yes`,
`acknowledge`, `add`, `plan`, `link`, `merge`, `unmerge`, `duplicates reject`, `duplicates defer`, `claim`,
`release` and `close` — but every `tasks close` then waits on the owner as a suggestion, whatever your certainty,
and `--as-owner` is refused. Everything else that writes is refused, so do not try: every send, reaction and edit;
changes to schedules, settings, the recipient list or auto-replies; tags, contact notes and aliases, saved
searches, `tasks reject`. What you print is the report the owner opens; its first line shows in the desktop
notification, so make it the count that matters ("3 overdue, 2 owe a reply, 1 waiting since 24.09").
