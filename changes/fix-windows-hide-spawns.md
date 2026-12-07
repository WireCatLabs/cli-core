### Fixed

- **No black console windows flash on Windows.** Every program a tool starts (PowerShell for schedules and
  notifications, the embedding and model processes, ffmpeg, sqlite3, a background server, a schedule's command) now
  starts with `windowsHide`. Started without a console of its own, as WireCat Desktop starts every tool, each of them
  opened a console window for a moment. A test fails when a new start leaves `windowsHide` out.
- **A schedule's Task Scheduler task starts node hidden.** The task runs `wscript.exe` with a small JScript launcher
  (`%LOCALAPPDATA%\<app>\run-hidden.js`) that starts the command with a hidden window, so a sync every few minutes no
  longer opens a console window at each run. A task registered by an older version moves to the launcher at its next
  run.
