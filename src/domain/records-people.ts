import { isEmailAddress } from "./addresses.js"
import { e164Of } from "./phones.js"
import { profileUrlOf } from "./profile-url.js"
import { RECORD_TYPES, type RecordRoleSpec, type RecordTypeSpec } from "./record-types.js"
import type { EnvelopeOptions, EnvelopeRecord, IngestError } from "./records.js"
import { pointerOf } from "./records.js"

/** A person a role cell names by one identifier: the person record's external id and the fields it carries. */
interface Identified {
  id: string
  fields: Record<string, string>
}

const MAILBOX = /^"?([^"<>]*?)"?\s*<([^<>\s]+)>$/

const email = (value: string, name = ""): Identified | undefined => {
  const address = value.trim().toLowerCase()
  if (!isEmailAddress(address)) return undefined
  return { id: `email:${address}`, fields: { email: address, ...(name.trim() ? { name: name.trim() } : {}) } }
}

const phone = (value: string, region: string | undefined): Identified | null | undefined => {
  const number = e164Of(value, region)
  return typeof number === "string" ? { id: `phone:${number}`, fields: { phone: number } } : number
}

const profile = (value: string): Identified | undefined => {
  const url = profileUrlOf(value)
  return url === undefined ? undefined : { id: `url:${url}`, fields: { profile_url: url } }
}

/**
 * The person a role cell names by an identifier, or a refusal for a prefixed value that is not one. A bare value is
 * one only when it cannot be a record key: an e-mail (`Name <address>` too), an http(s) page, a `+` or `00` number.
 */
export const identifiedOf = (raw: string, region: string | undefined): Identified | string | undefined => {
  const value = raw.trim()
  const prefixed = /^(email|phone|url|handle):(.*)$/.exec(value)
  if (prefixed) {
    const [, scheme, rest = ""] = prefixed
    if (scheme === "email") return email(rest) ?? `${value} is no e-mail address`
    if (scheme === "url") return profile(rest) ?? `${value} is no profile page: an http(s) address with a path`
    if (scheme === "phone") {
      const found = phone(rest, region)
      if (found === null) return `${value} has no + or 00: a national number is read only with options.phone_region`
      return found ?? `${value} is no phone number`
    }
    const handle = rest.trim().replace(/^@/, "").toLowerCase()
    return handle ? { id: `handle:${handle}`, fields: { handle } } : `${value} names no handle`
  }
  const mailbox = MAILBOX.exec(value)
  if (mailbox) return email(mailbox[2] ?? "", mailbox[1])
  if (value.includes("@")) return email(value)
  if (/^https?:\/\//i.test(value)) return profile(value)
  if (/^(\+|00)/.test(value)) return phone(value, undefined) ?? undefined
  return undefined
}

const linkedPerson = (type: string, role: string) => {
  const spec = (RECORD_TYPES as Record<string, RecordTypeSpec>)[type]?.roles[role] as RecordRoleSpec | undefined
  return spec?.linked === true && spec.targets.length === 1 && spec.targets[0] === "person"
}

/**
 * A sheet's people named by identifier in a role cell (`sender`, `recipients`, `attendees`, `organizer`,
 * `counterpart`): each relation is re-keyed to the identifier (`email:ann@acme-test.org`), and a person record of
 * that external id is made for it, put before the records, so the import matches or makes that person as it would
 * a person row with that one identifier. A value an explicit person record of the sheet has as its external id stays
 * that record's key, and an explicit record of the identifier's external id wins over the one made here.
 * `refusals` holds a prefixed value that is no identifier, with the record's index and the role.
 */
export const withIdentifiedPeople = (
  records: readonly EnvelopeRecord[],
  options: EnvelopeOptions = {},
): {
  records: EnvelopeRecord[]
  /** The record each made person was first named by, and the role. */
  namedBy: { index: number; role: string }[]
  refusals: (IngestError & { index: number; role: string })[]
} => {
  const explicit = new Set(records.filter((r) => r.type === "person").map((r) => r.external_id))
  const made = new Map<string, { record: EnvelopeRecord; index: number; role: string }>()
  const refusals: (IngestError & { index: number; role: string })[] = []
  const region = options.phone_region?.toLowerCase()
  const rekeyed = records.map((record, index) => {
    if (!record.relations?.some((r) => linkedPerson(record.type, r.role))) return record
    const relations = record.relations.map((relation) => {
      if (!linkedPerson(record.type, relation.role) || relation.type !== "person") return relation
      const id = relation.external_id ?? ""
      if (explicit.has(id)) return relation
      const found = identifiedOf(id, region)
      if (found === undefined) return relation
      if (typeof found === "string") {
        refusals.push({
          pointer: pointerOf("records", index, "relations"),
          code: "record.invalid",
          message: found,
          key: record.key,
          index,
          role: relation.role,
        })
        return relation
      }
      const held = made.get(found.id)
      if (!explicit.has(found.id) && !held)
        made.set(found.id, {
          record: {
            key: `person:${found.id}`,
            type: "person",
            external_id: found.id,
            operation: "upsert",
            fields: found.fields,
          },
          index,
          role: relation.role,
        })
      else if (held && found.fields.name && !held.record.fields?.name)
        held.record.fields = { ...held.record.fields, name: found.fields.name }
      return { ...relation, external_id: found.id }
    })
    return { ...record, relations }
  })
  const people = [...made.values()]
  return {
    records: [...people.map(({ record }) => record), ...rekeyed],
    namedBy: people.map(({ index, role }) => ({ index, role })),
    refusals,
  }
}
