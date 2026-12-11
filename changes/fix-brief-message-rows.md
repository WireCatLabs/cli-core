### Fixed

- **`messages list --brief` trims listed messages.** Before, `--brief` changed only found messages (search hits), so a
  listed message in a pipe kept every field: `provider`, `account`, `chat_id`, `edited_at`, `outgoing`, `reactions`,
  `mentions`, the whole `provider_metadata` and each attachment's size and dimensions. With `--brief` a listed message
  keeps `ref`, `id`, `timestamp`, the sender (`sender_id`, `sender_name`, `sender_username`, `sender_is_me` when true),
  the whole `text` and `transcript`, `reply_to` and `forwarded_from` (id, sender and text), `reply_to_id`,
  `thread_id`, each attachment's `kind`, `url`, `name`, `title`, `local_path`, `contact` and `buttons`, a mail's
  subject and people, and the message's own link (`provider_metadata.link`). On a fixture of 50 messages of a big job
  group it is 491 bytes per message against 863 (-43%). The default answer and `--json` are unchanged.
