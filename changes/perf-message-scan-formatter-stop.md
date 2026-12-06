### Fixed

- **A sync's check for messages without a vector is faster and uses far less memory.** Every `wcat sync` reads every
  stored message to find those still without a vector. It built a new date formatter for each message. On 100,000
  messages with nothing new, the check took about 5.3 s and 2.6 GB of memory; with one formatter per time zone it
  takes about 1.5 s and 0.3 GB. The text and hash of every message stay the same, so nothing is embedded again.
- **That check stops at the sync's time limit and on a cancel.** Before, a `wcat sync --timeout 1s` on 100,000
  messages still checked them all. The check now stops before each account and between pages. The answer then says
  the messages are left: `left: true` and `stopped`, with no `remaining`, because the unchecked rest is not counted.
