### Fixed

- **An MCP client that cancels a call now stops its run.** The request's cancellation reaches the command, so a
  call the client gave up on no longer holds the session's queue until its deadline, and later calls stop waiting
  behind it. A connection the session finishes opening after the call ended goes back to the session unused. The
  same holds for the app server, the bot server and the all-profiles proxy, which now forwards a cancellation to its
  child. Under `mcp serve --http`, a current client that hangs up before the answer cancels its call too. A 2025-era
  client (the browser apps today) cancels by message only, since its session transport does not see a hang-up.
