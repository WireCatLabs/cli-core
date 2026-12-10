### Changed — may break callers

- **`commandPermissions` no longer accepts `retired`.** It used to compile and then drop the retired keys without a
  word, so an owner's saved old key stopped every command instead of only warning. Passing `retired` is now a type
  error. Set `retired` beside what `commandPermissions` returns:
  `settingsFor(app, { permissions: { ...commandPermissions({ … }), retired } })`.
