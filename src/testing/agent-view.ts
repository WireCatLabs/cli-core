import * as v from "valibot"

type Node = v.GenericSchema & {
  entries?: v.ObjectEntries
  wrapped?: v.GenericSchema
  item?: v.GenericSchema
  key?: v.GenericSchema
  value?: v.GenericSchema
  rest?: v.GenericSchema
  options?: v.GenericSchema[]
}

// What `agentView` may leave out: an empty value, an empty list or object, a flag's `false`. A name, an id, a count
// and a text are never left out, so they stay required.
const MAY_BE_ABSENT = new Set([
  "nullable",
  "null",
  "array",
  "strict_object",
  "object_with_rest",
  "record",
  "boolean",
  "union",
  "variant",
  "unknown",
])

const entriesOf = (entries: v.ObjectEntries) =>
  Object.fromEntries(
    Object.entries(entries).map(([key, entry]) => {
      const seen = leanSchema(entry)
      return [key, MAY_BE_ABSENT.has(entry.type) ? v.optional(seen) : seen]
    }),
  )

/**
 * An entity as an agent's read answers it (`agentView`), for a test that checks an MCP answer against it. Typed as the
 * entity, so a test reads the parsed answer by its fields.
 */
export const asAgentSees = <S extends v.GenericSchema>(schema: S): S => leanSchema(schema) as S

const leanSchema = (schema: v.GenericSchema): v.GenericSchema => {
  const node = schema as Node
  switch (node.type) {
    case "strict_object":
      return v.strictObject(entriesOf(node.entries ?? {}))
    case "object_with_rest":
      return v.objectWithRest(entriesOf(node.entries ?? {}), leanSchema(node.rest as v.GenericSchema))
    case "array":
      return v.array(leanSchema(node.item as v.GenericSchema))
    case "nullable":
      return v.nullable(leanSchema(node.wrapped as v.GenericSchema))
    case "optional":
    case "exact_optional":
      return v.optional(leanSchema(node.wrapped as v.GenericSchema))
    case "record":
      return v.record(node.key as v.GenericSchema<string, string>, leanSchema(node.value as v.GenericSchema))
    case "union":
    case "variant":
      return v.union((node.options ?? []).map(leanSchema))
    default:
      return schema
  }
}
