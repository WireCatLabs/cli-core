### Added

- **Bitrix24 calls are a recording rule source (`b24`).** A rule takes the calls `b24 <profile> meetings sync` stored,
  with their direction, outcome, client and transcript, as it takes Beeline's and Asterisk's. A call with no
  transcript yet is sent to `b24 <profile> meetings transcribe`, as for the other phone sources.

### Fixed

- **The shipped `crm-note` prompt no longer states a misheard number as fact.** Speech recognition gets prices and
  sums wrong, so the prompt asks the model to check each one against the conversation and the deal and to mark a
  doubtful one as doubtful. Every shipped prompt now shows the open deal's amount, which it loaded and left out.
