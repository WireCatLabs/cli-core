/** Query keys that track a visit and name nobody: anything else may be the profile itself (`profile.php?id=`). */
const TRACKING = /^(utm_.*|trk|trkinfo|fbclid|gclid|lipi|originalsubdomain|ref|refid|src)$/

/**
 * A profile page as one identity: `https://` and the host without `www.`, the path, both lower case, with no fragment,
 * tracking query key or trailing `/`, the other query keys sorted, so `http://www.LinkedIn.com/in/Ann/?trk=x` and
 * `https://linkedin.com/in/ann` are one. `undefined` for what is not an http(s) address with a host and a path: a
 * site alone is nobody's profile.
 * @experimental
 */
export const profileUrlOf = (value: string): string | undefined => {
  const trimmed = value.trim()
  const typed = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(typed)
  } catch {
    return undefined
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname.includes(".")) return undefined
  const host = url.hostname.toLowerCase().replace(/^www\./, "")
  const path = url.pathname.toLowerCase().replace(/\/+$/, "")
  if (path === "") return undefined
  const query = [...url.searchParams]
    .map(([key, one]): [string, string] => [key.toLowerCase(), one])
    .filter(([key]) => !TRACKING.test(key))
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y))
  return `https://${host}${path}${query.length > 0 ? `?${new URLSearchParams(query)}` : ""}`
}
