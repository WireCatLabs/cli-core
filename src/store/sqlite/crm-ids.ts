import type { AccountKey } from "../types.js"

/**
 * A contact's identity id: identities are unique per provider, and two portals of one CRM both have a contact 5.
 * `contact:` references percent-encode it, so the `/` stays one part.
 */
export const crmIdentityId = (key: AccountKey, externalId: string, type: "contact" | "user" = "contact"): string =>
  `${idPart(key.account)}/${type}/${idPart(externalId)}`

/**
 * A `/` inside an account or an id would let `a` + `b/contact/c` and `a/contact/b` + `c` name one contact, so it is
 * escaped, with the `%` that escapes it; an id with neither, every CRM's so far, is written as before.
 */
const idPart = (value: string) => value.replaceAll("%", "%25").replaceAll("/", "%2F")

/** What every contact identity of the account starts with. */
export const crmAccountPrefix = (key: AccountKey) => `${idPart(key.account)}/`
