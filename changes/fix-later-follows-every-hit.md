### Fixed

- **`search all` shows the answer that comes a few messages after a hit.** In a chat the hit is often the question, and
  the answer follows a few messages later with no word of the question in it. `later` showed one next message, and
  only under the first 5 hits. It now reads the next 5 messages of the chat under each of the page's first 20 hits;
  in a big group a reply to the hit stays at any distance, and the hit's sender or the owner only until another post
  comes. A record shows once, under the best-ranked hit it follows. On the owner's real questions (one search each, no
  agent) the first page held an answer for 53 of 63 development questions instead of 47, and for 14 of 17 questions
  written later instead of 11, with none lost; a page is about 2.5 times as many tokens.
