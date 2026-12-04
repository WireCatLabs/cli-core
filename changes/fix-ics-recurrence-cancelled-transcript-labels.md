### Fixed

- **An `.ics` import repeats a repeating event on its real dates.** `records import calendar.ics` kept a series as one
  event on its first date, with the RRULE as text, so a later occurrence could not be found by its date. Each
  occurrence is now its own event, `<UID>/<original start>`, expanded as a feed's series is: RRULE and RDATE slots, a
  changed occurrence (RECURRENCE-ID) in place of its slot, up to a year past the import for a series with no end. The
  occurrences of one series are one event series, so search shows it once. A rule the expander does not take
  (`FREQ=HOURLY`, `EXRULE`) keeps the old single event and is reported. A store that imported the file before keeps
  the old series record beside the occurrences; delete it to drop it.
- **A cancelled event in an `.ics` import is kept and marked cancelled,** no longer left out. `STATUS:CANCELLED` on an
  event, a series or one occurrence, and an EXDATE slot, give the event `status: cancelled`, which `events list` shows,
  so "was the Tuesday sync cancelled?" has an answer. Search by words leaves cancelled events out, as before.
- **A text transcript's header is read in English as well as Russian.** `parseTranscriptText` (zoom-cli's
  `meetings import` of a `.txt`) knew only `Встреча:`, `Дата:`, `Zoom ID:` and `Говорят:`, and refused an English
  file. It now takes `Meeting:`, `Date:`, `Meeting ID:`, `Speakers:` and their kin, and reads a label it does not know
  by its value: a 9 to 12 digit meeting id, a date, a list naming someone who speaks, a count, and the title.
