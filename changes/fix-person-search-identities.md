### Fixed

- **A question that names a person reads their mail too, not only their Telegram chat.** `search all` looked inside the
  named person's private chat alone, so mail from or to that person stayed below other hits. It now also reads mail
  from and to every address of that person's identities, and, as a weaker signal, one hit from the addresses of a
  namesake a people scan proposed to join (the same full name in two sources), still waiting for the owner.
- **A hit's excerpt keeps a zero-width no-break space (U+FEFF) that someone else wrote.** Collapsing white space took
  it out, because JavaScript counts it as a space, so a short note given whole lost a hidden character the answer
  should mark.
