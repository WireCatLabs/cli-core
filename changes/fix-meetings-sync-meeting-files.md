### Fixed

- **`meetings sync --meeting` keeps the meeting's files, and its refusal names a real option.** It now reads the
  source's `files` as `meetings sync` does, so a call's recording is stored with the call; a file that cannot be read
  is a warning and the meeting is still kept. A plain `meetings show` still downloads nothing. A source that cannot
  read one meeting by its id (or, for `--query`, find meetings) was refused with "use --backend archive or both", an
  option `meetings sync` does not have; the refusal now says `meetings sync` without `--meeting` (or `--query`) brings
  new meetings. Zoom and Google Meet return no files, so their `sync --meeting` is unchanged.
