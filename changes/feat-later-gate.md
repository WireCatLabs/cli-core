### Fixed

- **`search all` shows the next message of a big group or a channel under a hit only when it goes with the hit.** That
  is a reply to the hit, the hit's sender going on, or the owner's message. In a private chat, the owner's saved
  messages or a small group, the next message is still always shown. A group is small when its stored member count is
  at most 10. A supergroup's count is mostly not stored, so then it is small when its last 20 messages up to the hit
  come from at most 10 people. In a big public group the next message was mostly someone else's post: an advert under
  a job post. On a synthetic job group a 20-hit page is about 14% smaller. On the owner's saved benchmark pages it hides
  15% of the next-message lines and keeps every answer that was found only in a later line, and a member's correction
  without a reply mark in a small supergroup ("Wasn't it 35?") is still shown. The records that share rare words with a
  hit, the last mail of its thread and the newest document under its title are shown as before. `LaterRow` carries
  `said`: the message's id, sender, the message it replies to, whether the owner sent it, its chat's kind and member
  count. `LaterIndex` has `senders`, the people who sent a chat's last messages.
