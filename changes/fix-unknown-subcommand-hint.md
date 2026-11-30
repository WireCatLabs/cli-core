### Fixed

- **An unknown word after a command group names the group's commands.** `tg search MBA` failed with only
  `unknown command 'MBA'`, so an agent that took the group for a search had nothing to go on. The message now lists
  the group's commands, and when the group has `all <query...>` it adds the search the agent most likely meant, quoted
  for a shell (`tg search all 'MBA'`), with the same command in `next`. The command is never run for the agent. The
  error code, reason and exit code are unchanged, and an unknown top-level command reads as before.
