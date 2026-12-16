### Fixed

- **A cold `search all` reads 0.56–0.72 GB less and ends 3–6 s sooner.** On the owner's 9.7 GB store with an empty
  page cache, three questions took 13.7, 19.6 and 17.4 s and read 1.7–1.9 GB; with these changes replayed on the same
  build, 10.1, 16.7 and 11.7 s and 1.0–1.3 GB, with the same output. Five steps read for rows they never kept:
  - People in the results no longer ask which of them the owner wrote mail to by listing every recipient of every
    sent mail. That took 2.3 s and 623 MB, also when the page held no person. A page with no people now asks nothing.
    Any other page asks for each listed person's own sent mail, 23 ms for 20 people.
  - A chat named in the question is counted from the scope index instead of each matching message's row. One count
    took 1.2–2.2 s and 75 MB before; now it reads 3–27 MB and gives the same rows.
  - The messages lane no longer counts every hit past its page, because `search all` cuts the page itself and shows no
    total. Saves up to 0.9 s and 74 MB.
  - The meetings lane checks whether any passage has a vector of the model, instead of counting them all. That took
    up to 1.1 s and 32 MB; now about 20 ms.
  - Finding the rare words of a "later" question counts each word's records only up to the cap, through the full-text
    index, instead of reading the four word vocabularies. That took 0.45–0.63 s and 37–44 MB; now 0.28–0.43 s and
    9–11 MB. It finds the same rare words.
