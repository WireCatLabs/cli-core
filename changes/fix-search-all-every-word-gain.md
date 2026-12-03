### Fixed

- **A hit that holds every word of the query ranks a little higher in `search all`**: when the sources are merged
  into one list, such a hit gains 0.05 over its meaning score, so it passes hits that meaning alone scored only just
  higher. Each source's best hit still leads. A question finds by any one word, so its hits gain nothing. On the
  benchmark agents' queries, the answer reached #1 for 14 more queries in 593 at 1x and 6 more in 482 at 10x
  (cli-testing performance/search/merge-sources).
