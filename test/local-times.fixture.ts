/**
 * An answer without the `<key>_local` companions JSON adds beside each UTC time, for a test about something else.
 * `meta` stays whole: its `now_local` is the answer's own.
 */
export const withoutLocal = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutLocal)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !(key.endsWith("_local") && `${key.slice(0, -"_local".length)}` in value))
      .map(([key, one]) => [key, key === "meta" ? one : withoutLocal(one)]),
  )
}
