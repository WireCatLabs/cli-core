### Added

- **Issue keys are mentions.** A new kind, `tracker-key`, finds `ENG-214` in messages, files, documents, notes, mail
  and a tracker's own issues and comments, only when a tracker account of the text's scope holds the team `ENG`, so
  `UTF-8` and `ISO-8601` make no row. It links to the one synced issue with that key, never by an API call; two
  issues with one key in two accounts link neither. An issue synced later links the texts that named it, and a team
  synced later makes the tracker's sync read the texts again once (`store.mentions.readNewTrackerKeys`). A tracker's
  texts are read for `tracker-key` and `url` only. `mentions rebuild` counts `tracker_items`
  ([MENTIONS.md](../docs/dev/MENTIONS.md#the-rules), [TRACKER.md](../docs/dev/TRACKER.md#storetracker)).

- **Tracker issues have links, marked untrusted, and an issue is found by a pull request's URL.** `TrackerIssue.links`
  holds what the tracker keeps on an issue (Linear's attachments): `{ url, title?, source?, metadata? }`. `issues
  show` and `issues list` mark every text inside `links` untrusted, since a pull request's title is anyone's text. The links'
  URLs are read as `url` mentions of the issue, so `store.tracker.issuesByUrl(url)` answers the issues that link or
  name a pull request from the `mentions (kind, value)` index, never a scan of `tracker_items`
  ([TRACKER.md](../docs/dev/TRACKER.md#storetracker)).
