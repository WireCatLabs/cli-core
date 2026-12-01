import type { ItemEnvelope, ListEnvelope } from "@wirecat/cli-base/standards"
import { localIso, UTC_TIME } from "../domain/moment.js"
import { holdsTime, type Part, partsOf } from "../entities/local-times.js"

// The owner's or a provider's own words, left as they came.
const VERBATIM = new Set(["front_matter", "headers", "provider_metadata"])

// A plain record only: a `Date` or anything with `toJSON` prints as its own JSON, and walking it would empty it.
const isFields = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const utcOf = (value: unknown): string | undefined => {
  const text = value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : value
  return typeof text === "string" && UTC_TIME.test(text) ? text : undefined
}

/**
 * Each UTC time with `<key>_local` beside it. Inside an object the schema describes, only an entry it holds as a time
 * gets one, since a strict object refuses any other key; where the schema says nothing, every UTC time does.
 */
const besideLocal = (value: unknown, schema: Part | undefined, zone: string, added: { count: number }): unknown => {
  const parts = partsOf(schema, value)
  if (Array.isArray(value)) return value.map((one) => besideLocal(one, parts.item, zone, added))
  if (!isFields(value)) return value
  const { entries } = parts
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, one]) => {
      if (VERBATIM.has(key)) return [[key, one]]
      const part = entries ? entries[key] : parts.each
      const utc = utcOf(one)
      if (utc !== undefined && !(`${key}_local` in value) && (!entries || (part && holdsTime(key, part)))) {
        added.count++
        return [
          [key, one],
          [`${key}_local`, localIso(utc, zone)],
        ]
      }
      return [[key, besideLocal(one, part, zone, added)]]
    }),
  )
}

/**
 * The answer an agent or a pipe reads: each UTC time kept, the same moment in the zone beside it as `<key>_local`, and
 * the zone in `meta.timezone` (WC-TIME-2). A zone the answer already names wins: its dates were read in it.
 */
export const exchangedLocally = <B extends ListEnvelope<unknown> | ItemEnvelope<unknown>>(
  body: B,
  given: string,
  schema?: unknown,
): B => {
  const zone = body.meta.timezone ?? given
  const added = { count: 0 }
  const local =
    "items" in body
      ? { ...body, items: (body.items as unknown[]).map((one) => besideLocal(one, schema as Part, zone, added)) }
      : { ...body, item: besideLocal(body.item, schema as Part, zone, added) }
  return added.count === 0 ? body : ({ ...local, meta: { ...local.meta, timezone: zone } } as B)
}
