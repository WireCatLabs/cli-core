### Fixed

- **What 3.20.10 and 3.20.11 changed for a CRM sign-in, said plainly.** Since 3.20.10 a CRM sync merges the person
  behind the API token (Attio, HubSpot, amoCRM) or the Bitrix24 webhook into you, by default and with no step from
  you. Since 3.20.11 this also happens when a mail contact of that user's own address held it back, as it did for the
  Bitrix24 webhook user. For a shared or a service sign-in, keep that user apart with
  `config set crm.<provider>:<account>.owner-link off` (owner-only); a link made before stays until you undo it.
