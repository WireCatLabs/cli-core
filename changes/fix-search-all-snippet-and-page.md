### Fixed

- **A long document's snippet shows the row that holds the asked word, not the header rows.** When the best chunk by
  meaning held as many asked words as a line further down, the chunk won, and a sheet whose name stands on every row
  showed its header rows instead of the row with the value ("Discount; B: Renewal quote; C: 15"). Asked words now
  count by how few lines of the record hold them, so a rare word (the discount) outweighs the sheet's name.
- **`search all` no longer holds back a hit for hits that show fewer of the asked words close together.** A kind past
  its share of a block of ten waited for any other kind near its cosine: a one-line message saying "camp credit" fell
  from 6th to 11th behind card payments to a camp and payment notices with the two words a paragraph apart. A hit now
  waits only for one that shows at least as many asked words within a short line of each other.
- **One sender's mails under one subject take at most two lines of a block of ten** while other hits are near: a run
  of "Your payment summary" notices took up to seven of twenty lines. The rest move down the page, not off it.
