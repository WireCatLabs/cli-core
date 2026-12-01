### Fixed

- **`search all` reads the index state and a named chat once per search.** Each step of its messages searches read
  the word index's and the stems' state, the stemmers and the chat a `chat:` names again: about 13 statements per
  step, and 8 more for the chat. They are now read once for the whole search (`SearchQuery.reads`), so every
  `search all` runs fewer statements and a named person's chat costs less. The hits and their order are unchanged.
- **An ordinary word in a question no longer names a contact.** In "when is the coffee cupping at Boss Shen's
  shop?", "shop" matched a contact saved as "Small appliance shop" and searched that chat too. A small list of place
  and business words (shop, cafe, repair, магазин, кафе …) is never read as a part of someone's name; a lowercase
  given name ("xinran") still is.
