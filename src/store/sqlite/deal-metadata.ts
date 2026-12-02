import type { CrmValue } from "../../domain/crm.js"

export const jsonField = (metadata: unknown, key: string): string | null => {
  if (metadata == null) return null
  try {
    const value = (JSON.parse(String(metadata)) as Record<string, unknown>)[key]
    return typeof value === "string" ? value : null
  } catch {
    return null
  }
}

const isValue = (value: unknown): value is CrmValue =>
  typeof value === "object" && value !== null && !Array.isArray(value) && "label" in value && "value" in value

export const providerMetadataOf = (metadata: unknown): Record<string, CrmValue> => {
  if (metadata == null) return {}
  try {
    return Object.fromEntries(
      Object.entries(JSON.parse(String(metadata)) as Record<string, unknown>).filter(([, value]) => isValue(value)),
    ) as Record<string, CrmValue>
  } catch {
    return {}
  }
}

/**
 * The values a CRM field holds, never its label: a label such as "Budget" is on every deal. `amount_note` is the
 * store's own words on an amount it could not keep, not the CRM's.
 */
export const fieldTextsOf = (metadata: unknown): string[] => {
  const { amount_note: _, ...fields } = providerMetadataOf(metadata)
  const values = Object.values(fields).flatMap(({ value }) =>
    (Array.isArray(value) ? value : [value]).filter(
      (one): one is string | number => (typeof one === "string" && one.trim() !== "") || typeof one === "number",
    ),
  )
  const closed = jsonField(metadata, "closed_reason")
  return [...values.map(String), ...(closed ? [closed] : [])]
}
