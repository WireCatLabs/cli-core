### Fixed

- **A deal or lead that enters the copy later now gets its earlier CRM activities**, for example one a colleague handed
  to you. With the `activities` setting on, its calls, tasks and comments from before that day were never read. The next
  sync reads the last 90 days again, at most once a day; `sync --rescan` does it at once.
