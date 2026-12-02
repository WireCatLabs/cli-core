### Fixed

- **Times come in your own time zone, with the offset.** Text lines printed stored times in UTC with no mark, so a
  message sent at 00:30 in Madrid read as the day before: a message's title in ref summaries (`show`), the batch
  `conversations batches show` gives an agent, conversation lists, `tasks` lines, `schedule` runs, background sync
  jobs, saved searches, mention and tracking dates and the "held from" days of a search. They now show the
  computer's zone as `2026-01-15 00:30 +01:00`. A `--json` or `--jsonl` answer keeps every UTC field as it was and adds
  `<field>_local` beside it, such as `timestamp_local: "2026-01-15T00:30:00.000+01:00"`, in the zone `--timezone`
  names where the command takes it, else the computer's, with that zone in `meta.timezone` (WC-TIME-2).
  `answerFields`, `entityFields` and `answerEntity` list each companion, so `--json=ref,timestamp_local` works in every
  CLI, and the shared entity schemas accept it. A CLI that checks its own strict schema against an answer wraps it in
  `withLocalTimes`. `shownTime`, `shownDay`, `shownSpan` and `localIso` draw a time the same way in a CLI's own text.
- **A compact row prints the whole date with its year and offset.** `--compact` rows printed `06-10 12:33`, month and
  day with no year, and an agent read it as 6 October instead of 10 June. A time is now `2026-06-10 14:33 +02:00`, a
  day `2026-06-10`, and a time under a `# 2026-06-10` day line `14:33 +02:00`. Mail, calendar and runs text,
  drawn by `answerLocally`, shows the offset too; `wallClock` stays as it was, a wall time to compute with. Invoice, payment and transaction titles give their day as
  `2026-11-05`, not `05.11`.
