### Added

- **`meetings list manager:<id>` finds the phone calls one employee took or made**, stored or only on the service:
  the phone system's own id of the participant a phone-line source marked `manager`. A source's `find` may declare
  `manager` in `finds.fields` to send it to the service; a meeting without such a participant (Zoom, Meet) never
  matches. `managerMatches(node, ids)` is the evaluator's relation for a host that holds meetings outside SQL.
