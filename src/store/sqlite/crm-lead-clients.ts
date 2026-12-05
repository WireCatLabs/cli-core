import type { CrmItem } from "../../domain/crm.js"
import type { DealKind } from "../../domain/deals.js"
import type { CacheDatabase } from "../driver.js"
import type { AccountKey, PersonFacts } from "../types.js"
import { crmIdentityId, textOf } from "./crm-rows.js"

/** At most this many of a contact's or a lead's phones or addresses: a CRM field holds what people typed into it. */
const MOST_CONTACTS = 20

export const listOf = (values: readonly unknown[], most: number): string[] =>
  values.flatMap((value) => textOf(value, most) ?? []).slice(0, MOST_CONTACTS)

const phonesOf = (kind: DealKind, item: CrmItem): string[] =>
  kind === "lead" && !item.people?.length ? listOf(item.contactPhones ?? [], 64) : []

/** A lead that names a contact is that contact's: only one with no contact and a phone is a client of its own. */
export const hasOwnClient = (kind: DealKind, item: CrmItem): boolean => phonesOf(kind, item).length > 0

/** A lead gone from the copy takes its client's phones with it, as a contact given away does. */
export const forgetLeadPhones = (
  database: CacheDatabase,
  key: AccountKey,
  leads: readonly { external_id?: unknown }[],
  at: number,
) => {
  const forget = database.prepare(
    "UPDATE identities SET phone = NULL, metadata = json_remove(metadata, '$.phones'), updated_at = ? " +
      "WHERE provider = ? AND external_id = ? AND (phone IS NOT NULL OR json_extract(metadata, '$.phones') IS NOT NULL)",
  )
  for (const lead of leads) forget.run(at, key.provider, crmIdentityId(key, String(lead.external_id), "lead"))
}

/** Each such lead's client, `<account>/lead/<id>`, as the people store saves an identity. */
export const leadClientsOf = (key: AccountKey, kind: DealKind, items: readonly CrmItem[]): PersonFacts[] =>
  items.flatMap((item) => {
    const phones = phonesOf(kind, item)
    const [phone] = phones
    return phone === undefined
      ? []
      : [{ id: crmIdentityId(key, item.externalId, "lead"), name: textOf(item.contactName, 200), phone, phones }]
  })
