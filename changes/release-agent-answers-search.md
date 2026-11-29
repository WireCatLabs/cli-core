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
  `command`, `does` (the shorter of its title and description), and `writes: true` for a command that writes. The CLI's own upkeep commands (`store`, `runs`,
  `doctor`, `schedule`, `session`, `skill`, `config` and the like) come as one `{ group: "service", commands: [...] }`
  item, except those that are refused or ask first, which keep their own line. Generated `api *` commands come as one
  `{ group: "api", count, find }` item. A caller that collected every name from `items[].command` now finds the upkeep
  names under `commands` and no `api *` names; linear's listing was 95,000 characters.
- **Generated `api *` commands rank below the hand-written ones.** A search shows them only when the words start with
  `api`, or when no hand-written command scores near the best one; when no hand-written command matched every word,
  the best `api *` command still takes the last place. hubspot's "find contact" gave eight `api contacts-*` commands
  before; gcal's "free time" now gives `calendars busy` first and `api calendar-freebusy-query` last.
- **The ranking reads the task more closely.** A word that only starts another (`time` in `timer`) counts half; at most
  2 commands of a group the task does not name are shown, so five `schedule *` siblings no longer hide the answer; a
  tie goes to the command that holds the task's words in more places; `notes` and the task's "note" are one word.
  On 45 task queries over 15 CLIs, no query lost its right command, 1 more shows it and 2 more show it first.

### Added

- **`tools_search` takes `schema: true`** with a command's exact name as `query`: that command's match, with the JSON
  Schema of its answer as `output`. It is for a developer or an agent that writes a script.
- **An MCP answer over 40,000 characters is cut where a page can carry the rest.** A list paged by `page` and `limit`
  keeps as many rows as fit, says `has_more: true`, and gets a `page.next` step that starts at the first row left
  out, so no row is lost or repeated. A list that pages by cursor, or one thing, comes whole: `meta.issues` names
  `answer.too-large`, and a list also gets an `output.limit` step with a limit that fits. `meta` is otherwise left as
  the command gave it. 40,000 characters is about 10,000 tokens, where Claude Code starts to warn.
- **The app server names each command's declared entity**, as the messenger server does, so an app CLI's matches
  carry `answers`, and `schema: true` gives the entity's envelope instead of the generic one.
- **The server instructions say that a field that is absent has no value**, and that a match shows availability only
  when the command is refused or asks first.
