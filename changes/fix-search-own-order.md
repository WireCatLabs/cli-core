### Fixed

- **A source's best hit is weighed against the other sources only.** The lead rule compared it with the best cosine
  of the whole list, its own lower hits included. A message that words and meaning both found then fell under a
  message of the same chat history that meaning alone scored higher, against the order its source gave.
