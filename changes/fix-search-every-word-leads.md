### Fixed

- **A source's best hit that holds every word of the query leads `search all`'s page again**, however far its cosine
  is under the best one. A mail searched by the header it quotes fell off page 1 in 3.15.1. A question or an OR
  query finds by any one of its words, so its hits still lead only near the best cosine, and they no longer get the
  small every-word lift over hits found by meaning.
