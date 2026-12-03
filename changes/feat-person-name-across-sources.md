### Added

- **One person in Telegram and in mail is now proposed as one.** When exactly two people have one full name and
  come from different sources (a Telegram contact and a mail sender, a WhatsApp contact and a CRM contact), the
  people scan proposes them to the owner: score 0.4 when their address spells the name, 0.3 when nothing else agrees.
  The name is compared with script, spelling, word order and short forms set aside (`Аня Рябова`, `Anna Ryabova`).
  It never merges by name: namesakes (a third holder), two accounts of one source, a single first name, and a pair
  the owner rejected or separated get no proposal. A confirmed proposal is a recorded merge that
  `people unmerge` undoes. The next scan after the upgrade reads every person once.
