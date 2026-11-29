### Changed — experimental

- **`<cli>_tools_search` answers how to call a command, not what it returns.** A search gives at most 5 matches, best
  first, and leaves out a match that scores under 45% of the best one. The first 2 carry `arguments`; the rest
  carry only `command`, `does` (the description) and `writes`. `title` is there only when it differs from the
  description, and `answers` names the declared entity (`message_write`). No match carries `output` any more: it put
  up to 306,000 characters into one answer, and Claude Code saved every such answer to a file the agent never read.
  `arguments` leave out the checks an agent does not act on (`pattern`, `minLength`, `minItems`, `$schema`,
  `additionalProperties: false`, an empty `required`). A command's exact name still ranks it first, with its
  arguments. A caller that read `items[i].output` passes `schema: true` with the exact name instead.
- **`availability` is shown only when it changes what an agent does.** A match or a listed command carries it when
  the command is refused or asks first (`level: "ask"`). A command allowed without a question has no `availability`
  field. A caller that read `availability.available` takes an absent field as `true`.
- **`tools_search` with no words lists each command in one line, grouped by its first word.** Each line has
  `command`, `does` (the shorter of its title and description), and `writes: true` for a command that writes.
  cli-core's own upkeep commands (config, sign-in, the store, runs, doctor, schedule, skill and the like) come as one
  `{ group: "service", commands: [...] }` item, except those that are refused or ask first, which keep their own line.
  A command is upkeep when a cli-core factory for upkeep built it, not by its name: a CLI's own command is never
  upkeep, even under a cli-core group, and a command cli-core registers as a feature (the bot's `commands` menu) is
  not either. Generated `api *` commands come as one `{ group: "api", count, commands: [...] }` item with their names;
  past what fits in 40,000 characters it names as many as fit and adds `find`. linear's listing was 95,000
  characters; it is now 21,000.
- **`tools_search` with the bare word `api` lists every `api *` name**, with no cap of 5, as one `api` group item.
- **`tools_search` carries no `page.next_page` and no `page.next` step**: the tool takes no page. `has_more: true` means
  more matches exist, and narrower words find them.
- **Generated `api *` commands rank below the hand-written ones.** A search shows them only when the words start with
  `api`, or when no hand-written command scores near the best one; when no hand-written command matched every word,
  the best `api *` command still takes the last place. hubspot's "find contact" gave eight `api contacts-*` commands
  before; gcal's "free time" now gives `calendars busy` first and `api calendar-freebusy-query` last.
- **The ranking reads the task more closely.** A word that only starts another (`time` in `timer`) counts half; at most
  2 commands of a group the task does not name are shown, so five `schedule *` siblings no longer hide the answer; a
  tie goes to the command that holds the task's words in more places; `notes` and the task's "note" are one word.
  Two words in a row that the task and a command's name, title or description share count too: "who reports to
  whom" is a phrase of `relationships list`'s help. On 72 judged task queries over 16 CLIs, wcat's 26 among them, no
  query lost its right command, 1 more shows it and 6 more show it first.

- **What a caller of `<cli>_tools_search` changes:**
  - A match's `output` is gone: pass `schema: true` with the command's exact name to get it.
  - `availability` is absent when the command is allowed with no question: take an absent field as available.
  - The listing's upkeep commands are names under the `service` group item, not lines of their own.
  - The listing's `api *` commands are names under the `api` group item, not lines of their own. The test helper's
    `commands()` returns the names of both groups, so a caller that collected names from `items[].command` reads
    `items[].commands` too.

### Added

- **Over MCP, a command that reads one record by its reference takes `ref` for it**, as answers name it: 55 calls of
  `documents show` and 6 of `messages show` passed `ref`. The argument keeps its own name; one of the two is needed,
  and two that differ are refused. It is on `messages show`, `messages context`, `chats show`, `contacts show`,
  `conversations show`, `tasks show`, `documents show`, `meetings show`, `meetings passage`, and the CRM's `people`,
  `organizations`, `deals` and `leads show`. The command line takes the reference as the argument, as before.

- **`tools_search` takes `schema: true`** with a command's exact name or alias as `query`: that command's match, with
  the JSON Schema of its answer as `output`. The schema is the answer as an agent reads it: a record's fields are
  all optional, since a read leaves out its empty ones. It is for a developer or an agent that writes a script.
- **An MCP read's answer over 40,000 characters is cut where a page can carry the rest.** A list paged by `page` and
  `limit` keeps as many rows as fit, says `has_more: true`, and gets a `page.next` step that starts at the first row
  left out, so no row is lost or repeated. A list read with `all: true` is cut the same way, and its `page.next`
  leaves out `all`. A list that pages by cursor, or one thing, comes whole, since its data is complete: a list gets an
  `output.limit` step with a limit that fits, and `meta` stays as the command gave it. A write's answer is never cut
  and gets no step. 40,000 characters is about 10,000 tokens, where Claude Code starts to warn.
- **`@wirecat/cli-core/mcp` exports `leansRead({ writes, entity })`**: true only for a read whose entity (or a view of
  it, `message.hit`) is a record, so a CLI's own MCP server leans the answers cli-core's servers lean.
- **The app server names each command's declared entity**, as the messenger server does, so an app CLI's matches
  carry `answers`, and `schema: true` gives the entity's envelope instead of the generic one.
- **A read over the three-tool surface of `registerCommands` goes out lean** (`agentView`), as the server's own
  commands do, when the registration passes `view`.
- **The server instructions say that a field that is absent has no value**, and that a match shows availability only
  when the command is refused or asks first.
