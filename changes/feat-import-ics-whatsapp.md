### Added

- **`.ics` calendars and WhatsApp chat exports become records envelopes.** `envelopeOfIcs` reads one or several
  `.ics` files (or Google Takeout's calendar zip) into `event` records of kind `calendar` and people by their e-mail:
  zones from `TZID`, the file's `VTIMEZONE` or Windows names, all-day events, `RRULE` kept but not expanded, a moved
  occurrence as its own event. `envelopeOfWhatsapp` reads an Android or iOS "Export chat" `.txt` (or its zip) into
  `message` records of kind `whatsapp`, one thread per file, people by the name as written. Day or month first is read
  from the file, else the caller passes `dateOrder`; times are read in `timeZone`. `ingestIcs` and `ingestWhatsapp`
  import them into an `import:<name>` account, and a second import of the same file is `unchanged`. Every event, line
  or file left out comes back as an issue with its file and line.
- **`detectExport(files)` also names `ics` and `whatsapp`**, by the files' content.
