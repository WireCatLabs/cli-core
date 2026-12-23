### Fixed

- **A repeated recordings date range finds what appeared since.** `recordings download --since-time … --until-time …`
  counted a range as read whole even when its last day was still going on, so a repeat of the same range found nothing
  new without `--recheck-since-time`. The last two days before a run are now read again by the next one.
