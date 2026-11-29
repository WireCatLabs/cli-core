### Fixed

- **A people, bots or contacts search of one or two characters finds names instead of failing.** `people.list`,
  `people.counts`, `people.listBots`, `people.contacts` and `people.countContacts` refused such a query with
  `validation_error` (`query.short-text`), so Desktop's Contacts page broke after the first typed letter
  (WireCatLabs/wirecat-desktop#503). Now one or two characters match the start of any word of a name, a username, a
  contact's alias or a bot's address, in any case and with `ё` as `е`: `ан` finds `Анна`, `Иван Андреев` and
  `Мария-Анжела`, not `Светлана`. Three characters or more still match anywhere, as before. An empty search is still
  refused, and so is a chat-title search under three characters.
