### Changed — experimental

- **A word start in the messages and mail lanes is faster with a warm cache again.** Placing the candidates for the
  cut ranked them with a window function over all of them, which cost more than the sort it replaced. They are now
  sorted by their keys and placed as they are read. The hits, order, scores and totals stay the same.
