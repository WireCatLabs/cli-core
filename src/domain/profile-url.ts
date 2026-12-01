/**
 * A profile page as one identity: `https://` and the host without `www.`, the path, both lower case, with no query,
 * fragment or trailing `/`, so `http://www.LinkedIn.com/in/Ann/?trk=x` and `https://linkedin.com/in/ann` are one.
 * `undefined` for what is not an http(s) address with a host.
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
  return `https://${host}${path}`
}
