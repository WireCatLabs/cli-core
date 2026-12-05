import { annotate } from "@wirecat/cli-base/commands"
import {
  dateRange,
  defineQuery,
  type FieldSpec,
  type FieldType,
  fieldsHelp,
  fieldsNamed,
  OPERATORS_BY_TYPE,
  type Predicate,
  parseLucene,
  QUERY_LIMITS,
  type QueryAst,
  type QueryNode,
  type QueryRegistry,
  queryDescription,
  queryError,
  queryFieldsOf,
  timezoneOf,
  validateQuery,
} from "@wirecat/cli-base/query"
import type { Command } from "commander"
import * as v from "valibot"
import { queryWordsAfterOptions } from "../meetings/cli/index.js"
import { type ListBody, type ListInput, listOf } from "./envelope.js"
import type { Settings } from "./settings.js"

/** @experimental */
export const LIST_QUERY_GUIDE = "https://github.com/WireCatLabs/cli-core/blob/main/docs/search/query-language.md"

/** `[query...]`'s help, which points at the Fields section; an MCP tool has none and says the fields instead. */
export const QUERY_ARGUMENT = "field:value terms that narrow the list — the fields are below"

/**
 * A list that narrows by one query: `[query...]` last, a Fields section in its help, and the fields in
 * `commands --json`. The registry is checked here, so a field whose example does not run fails at startup.
 */
export const withQuery = (command: Command, registry: QueryRegistry): Command => {
  const query = defineQuery(registry)
  annotate(command, { query, output: { entity: registry.entity } })
  const shown = askable(query)
  queryWordsAfterOptions(command).argument(
    "[query...]",
    shown.length > 0 ? QUERY_ARGUMENT : "field:value terms; this list filters by none yet",
  )
  if (shown.length > 0) command.addHelpText("after", `\n${fieldsHelp({ ...query, fields: shown }, LIST_QUERY_GUIDE)}`)
  return command
}

/**
 * A list the service's own search narrows by words only: no Fields section in its help. The argument keeps the name
 * `query`, so its MCP tool takes the same input as a list that takes field terms.
 */
export const withWords = (command: Command, registry: QueryRegistry, words: string): Command => {
  annotate(command, { query: defineQuery(registry), output: { entity: registry.entity } })
  queryWordsAfterOptions(command).argument("[query...]", words)
  return command
}

/**
 * A list its source answers whole and cannot narrow: the entity's fields are named, none is filterable, so any
 * term is `query.unsupported-field` rather than a filter applied to what came back.
 */
export const unfilteredQuery = (entity: string, schema: Parameters<typeof queryFieldsOf>[0]): QueryRegistry => ({
  entity,
  backend: "native",
  fields: queryFieldsOf(schema, {}),
})

/** `tasks list`, as a query error names the command. */
export const commandPath = (command: Command): string => {
  const words: string[] = []
  for (let at: Command | null = command; at?.parent; at = at.parent) words.unshift(at.name())
  return words.join(" ")
}

/**
 * The query as typed, validated against the list's fields, with each default whose field it does not name;
 * `undefined` when nothing narrows the list. A bare word is refused unless the list names a `defaultField` for it. CLI and MCP read a list's query through this one function.
 */
/**
 * `tomorrow` in a time field as the owner's next calendar date: the query language knows `today` and `yesterday`
 * only, and a due date is more often ahead than behind.
 */
const withTomorrow = (query: QueryAst, registry: QueryRegistry, zone = timezoneOf(), now = Date.now()): QueryAst => {
  const times = new Set(registry.fields.filter(({ type }) => type === "time").map(({ name }) => name))
  const date = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now)}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  const tomorrow = date.toISOString().slice(0, 10)
  const day = (value: string) => (value.toLowerCase() === "tomorrow" ? tomorrow : value)
  const map = (node: QueryNode): QueryNode =>
    node.kind === "predicate"
      ? times.has(node.field)
        ? { ...node, value: day(node.value), ...(node.upper === undefined ? {} : { upper: day(node.upper) }) }
        : node
      : { ...node, clauses: node.clauses.map((clause) => ({ ...clause, node: map(clause.node) })) }
  return { ...query, root: map(query.root) }
}

export const listQuery = (
  text: string,
  registry: QueryRegistry,
  command: string,
  { defaultField = "none" }: { defaultField?: string } = {},
): QueryAst | undefined => {
  const context = { command, guide: LIST_QUERY_GUIDE }
  // `phone:+34`: a `+` right after a field's colon can only be the value's own sign, never Lucene's "required".
  const signed = text.replace(/(^|[\s(])([\p{L}_][\p{L}\p{N}_.]*:)\+([^\s()"]+)/gu, '$1$2"+$3"')
  const parsed = signed.trim() === "" ? undefined : parseLucene(signed, { defaultField, ...context })
  const typed = parsed && withTomorrow(parsed, registry)
  if (typed) validateQuery(typed, registry, context)
  const named = typed ? fieldsNamed(typed) : new Set<string>()
  const defaults = (registry.defaults ?? [])
    .filter((term) => !named.has(term.replace(/^-/, "").split(/[:<>=]/)[0] ?? ""))
    .map((term) => parseLucene(term, { defaultField: "none", ...context }).root)
  const roots = [...(typed ? [typed.root] : []), ...defaults]
  if (roots.length === 0) return undefined
  if (roots.length === 1 && typed) return typed
  return {
    version: 1,
    language: "lucene-v1",
    root: {
      kind: "boolean",
      clauses: roots.map((node) => ({ occur: "must" as const, node })),
      span: { start: 0, end: text.length },
    },
  }
}

/** A list's `[query...]` as typed: the words after its arguments, or one string from MCP. */
export type QueryWords = readonly string[] | string | undefined

/** The query a list's action or MCP tool received, as one string for `listQuery`. */
export const typedQuery = (words: QueryWords): string => (typeof words === "string" ? words : (words ?? []).join(" "))

const EVERY = Number.MAX_SAFE_INTEGER - 1

/** The rows a page-numbered list asks its store for; `--all` asks for every one. */
export const pageOf = ({ limit, page, all }: Pick<Settings, "limit" | "page" | "all">) =>
  all ? { limit: EVERY, offset: 0 } : { limit, offset: (page - 1) * limit }

/** A page-numbered list's answer; under `--all` its limit is what it holds. */
export const pagedList = <T>(
  command: string,
  { limit, page, all }: Pick<Settings, "limit" | "page" | "all">,
  { items, hasMore, ...rest }: Omit<ListInput<T>, "limit" | "page" | "cursor" | "has_more"> & { hasMore: boolean },
): ListBody<T> =>
  listOf(command, {
    ...rest,
    items,
    limit: all ? Math.max(1, items.length) : limit,
    has_more: all ? false : hasMore,
    page,
  })

/** The fields a list can be narrowed by: a provider list only those its source answers. */
const askable = (registry: QueryRegistry) =>
  registry.backend === "native" ? registry.fields.filter((field) => field.native) : registry.fields

/** An MCP list's `query` argument: the language the CLI list takes after its arguments. @experimental */
export const queryArgument = (registry: QueryRegistry) =>
  v.optional(v.pipe(v.string(), v.maxLength(QUERY_LIMITS.bytes), v.description(queryDescription(registry))))

/**
 * The fields a native list can also leave out, `-field:value`: what `nativeTermLists` keeps under `-field`.
 * @experimental
 */
export const negatableOf = (registry: QueryRegistry): string[] =>
  askable(registry)
    .filter((field) => field.negatable)
    .map((field) => field.name)

/**
 * The terms of a query a provider answers: field:value joined by AND, each field once. Anything else is a
 * question the source cannot ask, so it is refused rather than answered from a part of the list.
 */
export const nativeTerms = (ast: QueryAst | undefined, command: string): Map<string, Predicate> =>
  new Map([...nativeTermLists(ast, command)].map(([field, [node]]) => [field, node as Predicate]))

const openAbove = (node: Predicate) => node.operator === "range" && node.upper === "*" && node.value !== "*"
const openBelow = (node: Predicate) =>
  node.operator === "range" && node.value === "*" && node.upper !== undefined && node.upper !== "*"

const boundsJoined = (a: Predicate, b: Predicate): Predicate | undefined => {
  const lower = openAbove(a) ? a : openAbove(b) ? b : undefined
  const upper = openBelow(a) ? a : openBelow(b) ? b : undefined
  if (!lower || !upper?.upper) return undefined
  return {
    kind: "predicate",
    field: a.field,
    operator: "range",
    value: lower.value,
    upper: upper.upper,
    lower_inclusive: lower.lower_inclusive !== false,
    upper_inclusive: upper.upper_inclusive !== false,
    span: { start: Math.min(a.span.start, b.span.start), end: Math.max(a.span.end, b.span.end) },
  }
}

/**
 * As `nativeTerms`, but each `repeatable` field may be named again, every term kept in order: `person:a person:b`
 * asks for both, as AND reads. A `negatable` field may also be excluded, `-field:value` or `NOT field:value`, as
 * often as wanted; those terms are kept under `-field`. Two bounds of one field, `f>=A f<B`, are joined into the
 * range `f:[A TO B}`: it is how people write a range first.
 * @experimental
 */
export const nativeTermLists = (
  ast: QueryAst | undefined,
  command: string,
  repeatable: readonly string[] = [],
  negatable: readonly string[] = [],
): Map<string, Predicate[]> => {
  const terms = new Map<string, Predicate[]>()
  if (!ast) return terms
  const context = { command, guide: LIST_QUERY_GUIDE }
  // listQuery wraps a typed `a:x b:y` as one clause beside the defaults, so an all-AND group nests.
  const add = (node: QueryNode) => {
    if (node.kind === "boolean") {
      for (const clause of node.clauses) {
        const excluded =
          clause.occur === "must_not" && clause.node.kind === "predicate" && negatable.includes(clause.node.field)
        if (excluded && clause.node.kind === "predicate") {
          const key = `-${clause.node.field}`
          terms.set(key, [...(terms.get(key) ?? []), clause.node])
          continue
        }
        if (clause.occur !== "must")
          queryError(
            "query.unsupported-placement",
            clause.node.span,
            negatable.length
              ? `this list takes only field:value terms joined by AND, and -field:value for ${negatable.join(", ")}`
              : "this list takes only field:value terms joined by AND",
            context,
          )
        add(clause.node)
      }
      return
    }
    const held = terms.get(node.field)
    if (held && !repeatable.includes(node.field)) {
      const range = held.length === 1 && held[0] ? boundsJoined(held[0], node) : undefined
      if (range) {
        terms.set(node.field, [range])
        return
      }
      queryError(
        "query.unsupported-placement",
        node.span,
        `${node.field} only once here; a range is ${node.field}:[A TO B} or ${node.field}>=A ${node.field}<B`,
        context,
      )
    }
    terms.set(node.field, [...(held ?? []), node])
  }
  add(ast.root)
  return terms
}

/**
 * A store that compares whole values: each field's `field:value` or `field:"two words"`, enum values lowercased
 * as validation already accepts them. A range or wildcard is refused rather than read as a value. `ranged` are fields
 * the caller reads itself, with `nativeTerms`: they are left out.
 */
export const queryTerms = (
  words: QueryWords,
  registry: QueryRegistry,
  command: string,
  ranged: readonly string[] = [],
): Map<string, string> => {
  const terms = new Map<string, string>()
  for (const [field, node] of nativeTerms(listQuery(typedQuery(words), registry, command), command)) {
    if (ranged.includes(field)) continue
    if (node.operator !== "term" && node.operator !== "phrase")
      queryError("query.unsupported-placement", node.span, `${field} takes one whole value here`, {
        command,
        guide: LIST_QUERY_GUIDE,
      })
    const enumerated = registry.fields.find(({ name }) => name === field)?.type === "enum"
    terms.set(field, enumerated ? node.value.toLowerCase() : node.value)
  }
  return terms
}

/**
 * A `time` term as epoch ms bounds: `time>=7d`, `time:[2026-10-01 TO 2026-10-07]`, `time:today`, and the `meta`
 * an answer reports them by: the zone calendar words and bare dates were read in, and the bounds in UTC.
 * `until` is inclusive: an exclusive end (a bare date's next midnight, `… TO …}`) comes back 1 ms inside. `since` stays
 * as written, because the inbox reads strictly after a `date>` start; `from` is the first moment taken, for a reader
 * that takes its start.
 * @experimental
 */
export const timeBounds = (
  term: Predicate | undefined,
  zone = timezoneOf(),
  now?: number,
): {
  since?: number
  from?: number
  until?: number
  meta?: { timezone: string; window: { since?: string; until?: string } }
} => {
  if (!term) return {}
  const upper = term.operator === "range" ? (term.upper ?? "*") : term.value
  const range = dateRange(
    term.value,
    upper,
    term.operator === "range" ? term.lower_inclusive !== false : true,
    term.operator === "range" ? term.upper_inclusive !== false : true,
    zone,
    term.span,
    now,
  )
  const until = range.upper === undefined ? undefined : range.upper - (range.upper_inclusive ? 0 : 1)
  return {
    ...(range.lower === undefined
      ? {}
      : { since: range.lower, from: range.lower_inclusive ? range.lower : range.lower + 1 }),
    ...(until === undefined ? {} : { until }),
    meta: {
      timezone: zone,
      window: {
        ...(range.lower === undefined ? {} : { since: new Date(range.lower).toISOString() }),
        ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
      },
    },
  }
}

/** A text term as the plain words a provider searches by: `name:ana`, `name:"Ana K"`, `name:*ana*`. @experimental */
export const searchText = (term: Predicate | undefined): string | undefined =>
  term === undefined ? undefined : term.value.replace(/^\*+|\*+$/g, "")

/** A field the provider filters itself; names follow the search language, as in `search messages`. @experimental */
export const nativeField = (field: Omit<FieldSpec, "native">): FieldSpec => ({ ...field, native: true })

/** A field the store filters by whole values only, as `queryTerms` reads them. */
export const termField = (
  name: string,
  type: FieldType,
  example: string,
  more: Pick<FieldSpec, "values" | "relation"> = {},
): FieldSpec =>
  nativeField({
    name,
    type,
    operators: OPERATORS_BY_TYPE[type].filter((operator) => operator === "term" || operator === "phrase"),
    example,
    ...more,
  })

/** The Fields section of a list's help, for a list that places its own `[query...]`. @experimental */
export const queryHelp = (registry: QueryRegistry): string => `\n${fieldsHelp(registry, LIST_QUERY_GUIDE)}`
