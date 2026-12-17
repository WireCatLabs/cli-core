### Fixed

- **A question that names a period shows every row of that period, not only the rows that repeat its words.** Since
  3.22.13 a hit under a named period ("payments from July to September") showed only the dated lines that held an
  asked word, so a list question lost a row worded differently ("transfer" for "payment"). Now, once one dated line
  holds an asked word, the excerpt shows every line dated inside the period: those holding more asked words first,
  then the rest in the record's order. The month or other words that named the period do not count as asked words, so
  minutes with a dated heading such as "August planning" still show the passage the search matched. The rows shown are
  capped at 1,000 characters: when they do not all fit, the excerpt ends with how many are left and says to read the
  whole record. A line longer than that is cut around the asked words, and a line dated only by the heading above it
  starts with that day in brackets, as it may now stand apart from its heading.
