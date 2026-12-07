### Added

- **Round videos are heard like voice messages.** `messages transcribe` and `--transcribe` take a Telegram round video
  (attachment kind `video_note`): the messenger's own recognition where the account has it, else the local model on
  its sound, which ffmpeg takes out of the MP4. Before, both said the message had no voice message.
