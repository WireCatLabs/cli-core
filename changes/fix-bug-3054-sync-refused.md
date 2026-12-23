### Fixed

- **A documents sync stops when the source refuses the sign-in or the pace.** After a `401` or a `429` it asked for every
  file left, got the same refusal for each and listed it as many times, which can prolong a rate limit. It now stops at
  the first one, names it once in `errors` and in `stopped` (`authentication_error` or `rate_limited`), and the next
  sync goes on with the files left.
