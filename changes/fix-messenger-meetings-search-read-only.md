### Fixed

- **A messenger search and a meetings read no longer write to the store** (owner's ruling, 2026-11-29;
  [wirecat#928](https://github.com/WireCatLabs/wirecat/issues/928)). tg, max and slack `search messages` and
  `search all` stored what the messenger's server found and searched the store again; zoom and gcal `meetings list`
  and `meetings show` stored what the service returned. Each declared itself a read.
  - Messages: the finds the store holds are decided over the store, as before (`found_in: "both"`). The new ones go
    into a scratch store in the temp folder, the strict query resolved against the real store (chats and senders by
    the messenger's ids) decides them there, and the scratch store is deleted before the answer. They come first on
    the page, with `found_in: "server"` and without a `score` or `context`; paging and `total` count them. `search
    all` marks them the same way. The terminal tags the find's header line `· server`, and a `messages.sync` next
    step names `messages sync --query <query>`.
  - Meetings: a stored meeting is answered from the store. A meeting the store lacks is shown from the service's
    read, decided by the query in memory (cli-base `evaluate`) and merged newest first, with `ref` and `id` `null`,
    `found_in: "server"`. A query on `id:`, `created_at:` or `updated_at:` leaves such meetings
    out and says so. `meetings show` of a meeting the store lacks shows no transcript list and says how many lines the
    service has. The answer names `meetings sync --query <query>` or `meetings sync --meeting <provider_id>`
    ([query language](../docs/search/query-language.md#поиск-на-сервере-мессенджера)).

- **A find the store lacks is marked short, the same way in mail, messengers and meetings** (owner's ask,
  2026-11-29). In the terminal, mail's separate "(on the mail server, not stored)" line under each find becomes a
  `server` tag on the find's header line (`… · bill, direct · server`); a message's header line ends its chat title
  with `· server`. The footer still names the sync that stores them. In JSON, `found_in: "server"` alone says it: the
  `ingested: false` field 3.4.0 added to mail finds is gone, since it only repeated `found_in`.

### Added

- **`messages sync --query <query>`** stores what the messenger's server finds for a query, the way the search stored
  it before: `via: "search"`, so the sync's ranges and coverage stay. `MessagesService.syncSearch` and `syncServer`
  do it; `searchServer` returns `unstored`.
- **`meetings sync --query <query>` and `meetings sync --meeting <id>`** keep what `meetings list <query>` and
  `meetings show <id>` read, the way those commands kept it before, without moving the sync's position, and answer
  the counts `meetings sync` answers. A list without words names `--query 'started_at:[* TO *]'`, which reaches the
  same meetings; a plain `meetings sync` reads on from its position and may not. `syncMeetingsList`,
  `syncMeetingShow`, and `meetingShowAnswer` for a host's own `meetings show`.
- A `meeting`'s `ref` and `id` may be `null` for a meeting read and not stored (`found_in: "server"`). A `search all`
  hit has `found_in` for a message.
