### Fixed

- **`search all` gives every kind a fair share of the first page.** Documents could take six of ten lines and push the
  mail or message that answered to page two. Now one kind holds at most three things in each block of ten. This holds
  while another kind has a hit within 0.1 of the cosine of the hit it would push down. Meetings count by meeting, not
  by passage. Hits that wait fill the block's end, or lead the next one. With no near rival, one kind still fills the
  page.
- **A source's best hit leads the page only when it is near the best cosine.** Before, a weak best hit from each source
  went first: a standing order or an unrelated event led a survey query. A source with no cosine to compare, such as
  words only, still leads with its best hit.
