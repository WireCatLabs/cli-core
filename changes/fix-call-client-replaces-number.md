### Fixed

- **A call copied again keeps one client when the source names it differently now (`SourceParticipant.replaces`).**
  A call copied before the owner set a phone region stored its client as `number:7…`; copied again it became
  `phone:+7…`, and the store kept both, so the call had the same client twice. Given the old id, the store moves that
  participant to the new identity; when both rows exist already, the transcript and chat lines follow to the kept row
  and the old row goes. Only calls copied again are fixed. A person linked by hand to the old identity stays linked to
  it, not to the new one. The memory test store ignores `replaces`.
