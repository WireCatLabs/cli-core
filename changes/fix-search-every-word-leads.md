### Fixed

- **A source's best hit that holds every word of the query leads `search all`'s page again**, however far its cosine
  is under the best one. A mail searched by the header it quotes fell off page 1 in 3.15.1. A question's hits, found
  by any one of its words, still lead only near the best cosine.
