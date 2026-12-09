### Fixed

- **Telegram contacts and `search all`'s person lane find the people of private chats.** Neither a Telegram
  sync nor `tg import` records who is in a private chat, so contacts, their order by the last message and the lane
  that puts a named person's chat on top found nobody in a Telegram archive. A private chat that records no members
  now counts for the person whose id names it, as `chatsWith` already read it. `tg contacts` lists them too.
- **The contacts lookup no longer reads every chat of the account for each contact.** SQLite led the private-chat
  check by the account's chats and the alias check by the account's aliases. On 22,000 contacts and 3,000 chats one
  lookup took 16.8 s, and `search all` ran one for each name-like word of the question. It now takes 12 ms.
- **The warm embedding worker keeps the GGUF model too** (`embeddinggemma-gpu`). A one-shot `search all` no longer
  loads the model on the GPU for every call: about 2.9 s on a Radeon 890M, 15 ms a query from the worker. An idle
  worker holds about 330 MiB of GPU memory and 820 MiB of RAM until it exits after 10 minutes without a request.
  On a synthetic 5,700-message store with 22,000 contacts, `search all` took 6.0 s before these changes, 3.4 s with
  the contacts fixes and 1.4 s with the worker too (median, 40 short questions); long questions 14.1 → 1.9 s.
