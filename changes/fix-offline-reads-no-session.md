### Fixed

- **A read the local store can answer works without a sign-in.** With no session for the profile at all,
  `chats list|show`, `messages list|show|context`, `contacts list|show` and `review` answered
  `authentication_error` although the messages were stored; they now read the store as `--offline` does and warn
  that the answer is the local copy only. When a session exists and the service fails, nothing changes, and a
  sign-in failure of these reads now names `--offline`. A CLI gets the fallback by describing `profileState`.
