### Fixed

- **A schedule of a tool that has not moved to its `WC` prefix yet runs again.** #3868 moved every tool's old names
  in a saved schedule to the new ones, also for a tool still on the old prefix, so `schedule exec` of `mail` 3.x with
  `MAIL_PROFILE` was refused ("its file sets WCMAIL_PROFILE, which no schedule sets"). Now only the running tool's own
  old names move, and only when its prefix is the `WC` one. `scheduleProfile(app, schedule)` reads the profile either
  way, for the owner check, pause and resume, `account remove` and the run's event.
