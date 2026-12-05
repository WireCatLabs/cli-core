### Added

- **A phone's call log imports as it is.** `envelopeOfCallLog` and `ingestCallLog` (`@experimental`) read SMS Backup &
  Restore's calls XML ([its fields](https://www.synctech.com.au/sms-backup-restore/fields-in-xml-backup-files/)) and
  call log CSVs (name, number, date, time, duration, type) into `event` records of kind `call`, one per call, keyed
  by its number and start, so an overlapping backup adds no copies. Android's voicemail, rejected, blocked and
  elsewhere-answered calls
  ([call types](https://developer.android.com/reference/android/provider/CallLog.Calls#TYPE)) are missed calls that
  keep what they were in their description. A CSV's times are read in the zone given; day and month order as
  WhatsApp's are.
- **Bank and card statements import as they are.** `envelopeOfStatements` and `ingestStatements` (`@experimental`)
  read OFX 1.x and 2.x ([OFX specification](https://www.ofx.net/downloads.html)), QFX and QBO: a `wallet` per account
  (its number's last four only) and a `transaction` per line, keyed by FITID, on the day the bank wrote. A CSV
  statement (date, description, an amount or paid out and paid in columns; `,`, `;` or tab; decimal point or comma;
  a preamble before the header) is one wallet named after the import account; its currency comes from a column or
  `currency`, else the file is refused. Transactions are proposals for the owner's review, as any money is.
- **`detectExport` tells `calls` and `statement`.** wcat's own `event` and `transaction` templates (they name
  `external_id`) stay tables.
- **`unpacked` and `textsOf`** (`@experimental`) are exported, for a CLI that reads an export zip or folder (Slack's).

### Changed — may break callers

- **`ExportKind` gains `calls` and `statement`.** A `Record<ExportKind, …>` or an exhaustive `switch` on it needs both
  entries to compile.
