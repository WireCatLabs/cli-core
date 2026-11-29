### Fixed

- **A bot's question no longer waits for the owner's answer.** `review --unanswered`, the task rules (review and
  `serve`'s pass on arrival) and chat stats skipped nothing from bots, so a bot's menu or prompt ("Choose a plan?")
  opened a question task and showed as unanswered. Now a message with `senderIsBot` is never a question. Messages read
  from the store carry `senderIsBot: true` when the sender identity has `bot = 1`, so the offline review and the rules
  over stored messages skip them too. Tasks the rules opened before stay open; close them by hand. No store version
  ([tg-cli #932](https://github.com/WireCatLabs/tg-cli/issues/932)).
