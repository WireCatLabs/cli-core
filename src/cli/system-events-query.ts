import { type Predicate, type QueryNode, type QueryRegistry, queryError, queryFieldsOf } from "@wirecat/cli-base/query"
import { systemEvent } from "../entities/system-event.js"
import type { SystemEventFilter } from "../store/store.js"
import { SYSTEM_EVENT_TYPES } from "../system-events/types.js"
import { LIST_QUERY_GUIDE, listQuery } from "./list-query.js"

const FIELDS = ["type", "category", "level", "tool"] as const
type Field = (typeof FIELDS)[number]

export const SYSTEM_EVENTS_QUERY: QueryRegistry = {
  entity: "system_event",
  backend: "native",
  fields: queryFieldsOf(systemEvent, {
    native: [...FIELDS],
    examples: {
      type: "type:sync.*",
      category: "category:auth",
      level: "level:error",
      tool: "tool:tg",
    },
  }).map((field) =>
    field.native
      ? {
          ...field,
          operators: field.operators.filter(
            (operator) => operator === "term" || (field.name === "type" && operator === "wildcard"),
          ),
        }
      : field,
  ),
}

export type SystemEventMatch = Pick<SystemEventFilter, "types" | "categories" | "levels" | "tools">

const SHAPE = "field:value terms joined by AND, and field:(a OR b) for several values of one field"

/**
 * The typed query as one set of allowed values per field: AND across fields, OR within one, which is what a reader
 * of events asks (`level:(warning OR error) tool:tg`). Anything else is refused rather than read another way.
 */
export const systemEventMatch = (text: string, command: string, tool: string): SystemEventMatch => {
  const context = { command, guide: LIST_QUERY_GUIDE }
  const wanted = (node: Predicate): string => {
    if (node.field === "type") {
      const value = node.value.toLowerCase()
      const known =
        node.operator === "wildcard"
          ? value.endsWith(".*") && SYSTEM_EVENT_TYPES.some(({ type }) => type.startsWith(value.slice(0, -1)))
          : SYSTEM_EVENT_TYPES.some(({ type }) => type === value)
      // A type that is not in the registry matches nothing, ever, so it is a typo rather than an empty answer.
      if (!known)
        queryError(
          "query.unsupported-placement",
          node.span,
          `type takes a type or an area and .*, such as sync.*; \`${tool} system-events types\` lists them`,
          context,
        )
      return value
    }
    if (node.operator !== "term")
      queryError("query.unsupported-placement", node.span, `${node.field} takes one whole value here`, context)
    return node.field === "tool" ? node.value : node.value.toLowerCase()
  }
  const values = valuesByField(text, SYSTEM_EVENTS_QUERY, command, FIELDS, wanted)
  const of = (field: Field) => values.get(field)
  return {
    ...(of("type") ? { types: of("type") } : {}),
    ...(of("category") ? { categories: of("category") as SystemEventMatch["categories"] } : {}),
    ...(of("level") ? { levels: of("level") as SystemEventMatch["levels"] } : {}),
    ...(of("tool") ? { tools: of("tool") } : {}),
  }
}

/**
 * A typed query read as one list of values per field, AND across fields and OR within one; `wanted` checks and
 * normalises each value. Anything else is refused with the shape the list takes.
 */
export const valuesByField = <F extends string>(
  text: string,
  registry: QueryRegistry,
  command: string,
  fields: readonly F[],
  wanted: (node: Predicate) => string,
): Map<F, string[]> => {
  const context = { command, guide: LIST_QUERY_GUIDE }
  const ast = listQuery(text, registry, command)
  const values = new Map<F, string[]>()
  const take = (field: string, nodes: Predicate[], span: Predicate["span"]) => {
    if (!(fields as readonly string[]).includes(field))
      queryError("query.unsupported-field", span, `this list narrows by ${fields.join(", ")}`, context)
    if (values.has(field as F))
      queryError("query.unsupported-placement", span, `${field} only once here; ${SHAPE}`, context)
    values.set(field as F, nodes.map(wanted))
  }
  const oneFieldOr = (node: QueryNode): Predicate[] | undefined => {
    if (node.kind === "predicate") return [node]
    if (!node.clauses.every((clause) => clause.occur === "should" && clause.node.kind === "predicate")) return undefined
    const predicates = node.clauses.map((clause) => clause.node as Predicate)
    return predicates.every((one) => one.field === predicates[0]?.field) ? predicates : undefined
  }
  const add = (node: QueryNode) => {
    const group = oneFieldOr(node)
    if (group?.[0]) return take(group[0].field, group, node.span)
    if (node.kind === "boolean" && node.clauses.every((clause) => clause.occur === "must")) {
      for (const clause of node.clauses) add(clause.node)
      return
    }
    queryError("query.unsupported-placement", node.span, `this list takes ${SHAPE}`, context)
  }
  if (ast) add(ast.root)
  return values
}
