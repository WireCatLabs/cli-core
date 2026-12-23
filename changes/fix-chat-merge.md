### Fixed

- **Two copies of one chat are merged without losing the later edit.** When a messenger names a stored chat by a new id
  (WhatsApp's change from phone number to LID) and both ids are stored, a message held in both kept the old copy's text
  even if the new one was edited later. The later edit now wins, and the other text is kept as an earlier version.
- **The merged chat no longer counts as complete with history missing.** What the copy under the new id held was
  forgotten while its mark "read to the first message" stayed. Both copies' held stretches are now joined, so `store gaps`
  shows what is missing between them.
