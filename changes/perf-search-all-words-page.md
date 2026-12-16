### Fixed

- **A cold `search all` reads less for its words lane.** Two steps read whole rows to keep a few, measured on the
  owner's store with an empty page cache:
  - A question about the owner's own messages (a `from:me` search with words) placed its candidates without the scope
    index, because that index has no `outgoing`, and its page read the row of each of 19,000 candidates to keep 300:
    2.4 s and 194 MB. The test now reads the `outgoing` index for each candidate, and only the kept rows are read:
    0.36 s and 55 MB, the same page.
  - A word that names a mail's person or chat checked the sender of every mail holding another word of the question,
    and read each mail's row and body for it: 1.2 s and 101–319 MB when a word was common. It reads the scope index
    now: 0.2–0.3 s and 56–72 MB, the same mails.
- **A private chat named in a question is found across every account `search all` reads.** The search for the chat a
  name points to read only the account running, which for wcat is its own notes, so a messenger chat could never be
  named. It now reads the accounts the search reads.
