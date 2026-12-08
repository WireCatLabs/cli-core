### Changed — may break callers

- **Every WireCat tool's environment prefix starts with `WC` (WC-CMD-35, owner, 2026-12-08).** `WIRECAT_TOOLS` lists
  the new prefixes, each with the old one as `legacyEnvPrefix`: amo `WCAMO`, pbx `WCPBX`, beeline `WCBEELINE`, b24
  `WCB24`, drive `WCDRIVE`, files `WCFILES`, gcal `WCGCAL`, gthb `WCGTHB`, lnkd `WCLNKD`, mail `WCMAIL`, max `WCMAX`,
  slk `WCSLACK`, tg `WCTG`, wa `WCWA`, ydisk `WCYDISK`, zm `WCZM`. The tools stop reading the old names in the release
  that moves them, with no period of reading both. Core keeps `legacyEnvPrefix` only to treat both prefixes as the
  tool's own: it drops both profile variables when it runs the tool and refuses both folders in uploads.
- **A schedule's delivery checks `WCTG_READ_ONLY` and `WCMAIL_READ_ONLY`**, not `TG_READ_ONLY` and `MAIL_READ_ONLY`,
  and drops both the new and the old profile variable before it runs `tg` or `mail`.
- **After a tool moves, restart its running `serve` or `mcp serve`, and run `server install` again for its
  background service.** Their markers (`WCTG_SERVER`, `WCTG_MCP_HTTP`) and the profile in an installed unit
  (`Environment=TG_PROFILE=…`) use the prefix, so the new version does not find a process the old one started, and a
  unit written before the rename starts `serve` with no profile.

### Fixed

- **A schedule saved before the rename still runs.** Its file names `TG_PROFILE` and `TG_STATE_DIR`; `schedule exec`
  refused it ("its file sets TG_PROFILE, which no schedule sets"). Reading a schedule now moves every tool's old
  names to the new ones in memory (`withCurrentEnvNames`), so the timer's run, `schedule list`, pause and resume,
  and `account remove` see the owner as before. The file is not rewritten, because the timer passes the SHA-256 of
  its text; the next save writes the new names.
