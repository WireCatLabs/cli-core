### Added

- `fileTextOf(bytes, name)`: the text of a file a person gives, by its byte order mark, as UTF-8, or in the encoding its
  OFX header or XML declaration names. Anything else is refused with the reason `file.encoding-unknown`.

### Fixed

- **An import no longer stores letters replaced by `\uFFFD`.** The readers of bank statements, contacts, call logs, chats
  and calendars read every file, a zip's too, as UTF-8 whatever it was. They now read UTF-16 and the encoding a file
  names, and refuse the rest by name. `jsonlLines` refuses JSON Lines that are not UTF-8 at the line where they start:
  give it the stream without an encoding.
