### Fixed

- **Skill and parity checks read past a command word that holds a digit.** A skill line such as
  `gthb api projects-v2 absent` passed the skill check, and a page's `--option` after `projects-v2` or `1-day` was
  checked against the parent command, because both checks stopped at the first word with a digit. A command word may
  now hold digits and start with one; a bare number is still read as an argument.
