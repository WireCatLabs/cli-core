### Fixed

- **`posts publish` publishes a post that was scheduled.** WordPress keeps the date a post was scheduled for and, asked
  to publish it, scheduled it again, also after `unpublish`; the command still ended as a success. The post now goes out
  with the present time. If the source still holds it as scheduled, the command fails and says so.
- The content manifest fake schedules a post published with a date to come, as WordPress does.
