### Added

- **Tracker users and code actors are people, and their issues and pull requests are on their timelines.** A Linear or
  GitHub issue's creator, assignee and commenters, and a pull request's author, merger, reviewers and commenters, now
  have involvements (`contacts events`). A user with an e-mail address joins the person who already has that address.
  They stay strangers: off the default `people list`, and `search all` leaves out a person known only from a tracker
  or a code source. The account's `contacts` list them. A tracker or code sync links the user it signs in as to you.
  Store version 93 (no lockout: an older build reads and writes it). A store that already holds tracker users or code
  actors makes people of them on its first open, which takes a few seconds once on a large tracker copy.
- `tracker.people` finds a user's person by the user's own identity first, then by e-mail.
