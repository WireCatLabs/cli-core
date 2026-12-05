### Fixed

- **Leads on one mobile are one client only under one name.** Two leads with different names on one number are a
  shared line, as two CRM contacts are, so a secretary or a broker who leaves leads for several clients from one
  mobile is not joined into one person. A lead without a name goes with the others. A client with many leads counts
  once against the limit of six people on one number, so their call still joins all of them (scan rules 11).
- **The package users install leaves out CHANGELOG.md.** Nothing runs it, and it took 1.7 MB of every install: 3.14.4
  measured 52.0 MB against the 52 MB ceiling, now 50.4 MB. The `-dev` package still has it.
