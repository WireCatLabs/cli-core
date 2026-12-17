### Fixed

- **A question that names a period shows every row of that period, not only the rows that repeat its words.** Since
  3.22.13 a hit under a named period ("payments from July to September") showed only the dated lines that held an
  asked word, so a list question lost a row worded differently ("transfer" for "payment"). Now, once one dated line
  holds an asked word, the excerpt shows every line dated inside the period, those holding more asked words first.
  The month or other words that named the period do not count as asked words, so minutes with a dated heading such as
  "August planning" still show the passage the search matched. When the lines do not all fit, the excerpt ends with
  how many are left and says to read the whole record, and a line longer than the excerpt ends with "…".
