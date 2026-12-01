### Fixed

- **Skill and parity checks read past a command word or option that holds a digit.** A skill line naming a missing
  command after a word such as `projects-v2` passed the skill check, and a page's `--option` after `projects-v2` or
  `1-day` was checked against the parent command, because both checks stopped at the first word with a digit. A
  command word may now hold digits and start with one; a bare number is still read as an argument. The page check
  also reads an option such as `--sha256` whole instead of as `--sha`.
