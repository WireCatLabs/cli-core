### Added

- **An optional LanceDB backend for search by meaning: `config set vector_backend lancedb`.** The shared setting
  `vector_backend` (`sqlite`, the default, or `lancedb`) lives in `config.json` beside the AI model, so WireCat Desktop
  can read and write it; only the owner sets it. Choosing `lancedb` downloads the pinned LanceDB engine once (90–143 MB
  for the platform, nothing else) and copies every model's vectors into `vectors.lance/` beside the store, with an
  IVF_PQ index searched over every partition and rescored by the full vectors. It serves every kind the int8 index
  serves: messages, images, mail, notes and documents, content posts, tracker items and CRM activities. The int8
  index stays maintained and answers whenever the copy is missing, behind, damaged or LanceDB cannot load, so search
  never breaks. An Intel Mac has no LanceDB build and is refused. How the copy stays in step:
  [search-indexes.md](../docs/storage/search-indexes.md#3--the-scan).
