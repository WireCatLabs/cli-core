import {
  type GraphqlFake,
  type GraphqlFakeAnswer,
  type GraphqlFakeCall,
  graphqlFake,
  sampleOf,
} from "@wirecat/cli-base/codegen"
import type { SchemaNode, Selection } from "@wirecat/cli-base/codegen/runtime"
import { serviceApiCall } from "../../cli/service-api-call.js"
import { manifestBaseUrl, type ServiceApiManifest } from "../../cli/service-api-manifest.js"
import { crmValues } from "../../crm/index.js"
import type { CrmRule } from "../../crm/manifest/manifest.js"
import { at, evaluate, MISSING, rulePaths } from "../../crm/manifest/map.js"
import { resolve, step } from "../../crm/manifest/paths.js"
import { FAKE_MANIFEST_TOKEN } from "../../crm/testing/index.js"
import { STATE_TYPES, type TrackerKind } from "../../domain/tracker.js"
import type { ContractCase } from "../../meetings/index.js"
import {
  parseTrackerManifest,
  rowSelection,
  selectionOf,
  TRACKER_WRITE_FIELDS,
  type TrackerChangesCall,
  type TrackerManifest,
  type TrackerManifestHooks,
  type TrackerOperationCall,
  type TrackerWriteKind,
} from "../manifest/manifest.js"
import { TRACKER_FIELDS } from "../manifest/map.js"
import { trackerSourceFromManifest } from "../manifest/source.js"
import type { TrackerSource } from "../source.js"
import { type TrackerSourceFixture, trackerSourceContract } from "./source-contract.js"

type Definitions = Readonly<Record<string, SchemaNode>>

export interface TrackerManifestFakeOptions {
  /** The generated API manifest the source manifest names its operations in. */
  api: ServiceApiManifest
  /** The generated schemas: rows are sampled from them, and every call and answer is checked against them. */
  definitions: Definitions
  /** In place of the API manifest's first server. */
  baseUrl?: string
}

export interface TrackerManifestFake extends GraphqlFake {
  /** The rows of each kind as the tracker holds them, every field any call of the kind selects; a test may change them. */
  rows: Partial<Record<TrackerKind, crmValues.CrmRaw[]>>
  /** Moves one row's change time to now, for the next read of changes to list it. */
  touch(kind: TrackerKind, id: string): void
  /** Archives one row now: listed only to a call that asks for archived rows, and read as changed. */
  archive(kind: TrackerKind, id: string): void
  /** Deletes one row outright. */
  remove(kind: TrackerKind, id: string): void
  /** Moves one row to the trash, as Linear does: archived now and `deleted`, its change time as it was. */
  trash(kind: TrackerKind, id: string): void
}

/** Three rows in pages of two: every kind pages at least once, whatever `first` the manifest asks for. */
const ROWS = 3
const PAGE = 2
const SEEDED = Date.parse("2026-11-01T10:00:00Z")
/** Linear's argument; a call to an operation that takes it and leaves it unset sees no archived row. */
const ARCHIVED = "includeArchived"
const CURSOR = /^fake-page-(\d+)$/

/** The kind an id field points at: an issue's assignee is a user, its labels are labels. */
const TARGETS: Readonly<Record<string, TrackerKind>> = {
  team: "team",
  teams: "team",
  state: "state",
  label: "label",
  labels: "label",
  project: "project",
  milestone: "milestone",
  sprint: "sprint",
  lead: "user",
  assignee: "user",
  creator: "user",
  author: "user",
  issue: "issue",
  parent: "issue",
}

const SINCE: Record<TrackerChangesCall["since"], (value: string) => number> = {
  iso: (value) => Date.parse(value),
  ms: (value) => (/^\d+$/.test(value) ? Number(value) : Number.NaN),
  seconds: (value) => (/^\d+$/.test(value) ? Number(value) * 1000 : Number.NaN),
}

type Value = string | number | boolean | null | { ms: number }

const idOf = (kind: TrackerKind, n: number) => `${kind}-${n + 1}`

const merge = (a: Selection, b: Selection): Selection =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
      const [x, y] = [a[key], b[key]]
      if (x === undefined || x === true) return [key, y ?? x ?? true]
      return [key, y === undefined || y === true ? x : merge(x, y)]
    }),
  )

const project = (value: unknown, selection: Selection | true): unknown => {
  if (selection === true || value === null || value === undefined) return value ?? null
  if (Array.isArray(value)) return value.map((one) => project(one, selection))
  return Object.fromEntries(
    Object.entries(selection).map(([field, inner]) => [field, project((value as crmValues.CrmRaw)[field], inner)]),
  )
}

const fixedOf = (value: unknown, trail: readonly string[] = []): [string, unknown][] =>
  crmValues.isRaw(value)
    ? Object.entries(value).flatMap(([key, inner]) => fixedOf(inner, [...trail, key]))
    : /^\{\w+\}$/.test(String(value))
      ? []
      : [[trail.join("."), value]]

const placeOf = (value: unknown, placeholder: string, trail: readonly string[] = []): string | undefined => {
  if (value === placeholder) return trail.join(".")
  if (!crmValues.isRaw(value)) return undefined
  for (const [key, inner] of Object.entries(value)) {
    const found = placeOf(inner, placeholder, [...trail, key])
    if (found !== undefined) return found
  }
  return undefined
}

const put = (row: crmValues.CrmRaw, path: string, value: unknown) => {
  const keys = path.split(".")
  const last = keys.pop() as string
  let here = row
  for (const key of keys) {
    if (!crmValues.isRaw(here[key])) here[key] = {}
    here = here[key] as crmValues.CrmRaw
  }
  here[last] = value
}

interface Route {
  kind: TrackerKind
  call: TrackerOperationCall
  since?: { place: string; format: TrackerChangesCall["since"]; after: boolean }
  /** Why the fake cannot answer this call as the tracker would; each call by it is refused with this. */
  problem?: string
}

/** The only filter the fake applies: a since on the change time. Any other would pass rows the tracker drops. */
const FILTER = "filter"

/**
 * A GraphQL tracker in memory, built from a source manifest and the generated API it names: cli-base's strict
 * `graphqlFake` with three rows of each kind behind it. Each row holds the values the map reads where it reads them,
 * links to rows of the kinds it points at, and is answered within each call's selection, Relay-paged two a page. A
 * change read keeps the rows changed at or after its since, oldest first. A cursor the fake never gave, an unreadable
 * since and a call no route of the manifest makes are refused and recorded.
 */
export const trackerManifestFake = (input: unknown, options: TrackerManifestFakeOptions): TrackerManifestFake => {
  const { api, definitions } = options
  const manifest = parseTrackerManifest(input, api)
  const operations = new Map(api.operations.map((one) => [one.id, one]))
  const own: string[] = []

  const operationOf = (call: TrackerOperationCall) => {
    const found = operations.get(call.operation)
    if (found?.binding.kind !== "graphql")
      throw new Error(`${call.operation}: the tracker fake answers GraphQL operations only`)
    return found
  }
  const itemsOf = (call: TrackerOperationCall) => call.items ?? operationOf(call).pagination?.items
  const responseOf = (call: TrackerOperationCall): SchemaNode => {
    const schema = operationOf(call).response?.schema
    return schema === undefined ? { type: "unknown" } : { type: "ref", ref: schema }
  }
  const nodeAt = (node: SchemaNode | undefined, path: string | undefined) =>
    (path?.split(".") ?? []).reduce<SchemaNode | undefined>((inner, key) => {
      const found = inner && step(inner, key, definitions)
      const resolved = found ? resolve(found, definitions) : undefined
      return resolved?.type === "array" ? resolved.items : (found ?? undefined)
    }, node)

  const sampled = (node: SchemaNode, selection: Selection | true): unknown => {
    if (selection === true) return sampleOf(node, definitions)
    const found = resolve(node, definitions)
    if (found.type === "array") return [sampled(found.items, selection)]
    return Object.fromEntries(
      Object.entries(selection).map(([name, inner]) => [
        name,
        sampled(step(found, name, definitions) ?? { type: "unknown" }, inner),
      ]),
    )
  }

  /** A value as the schema at its place takes it: a time as ISO text or epoch ms; `undefined` when it cannot. */
  const typed = (node: SchemaNode | undefined, value: Value): unknown => {
    const found = node && resolve(node, definitions)
    if (value === null) return found === undefined || node?.nullable || found.nullable ? null : undefined
    // A text the schema keeps as an enum (Linear's project status type) is one of its values.
    if (typeof value === "string" && found?.type === "string" && found.enum && !found.enum.includes(value))
      return found.enum[0]
    if (typeof value !== "object") return value
    return found?.type === "integer" || found?.type === "number" ? value.ms : new Date(value.ms).toISOString()
  }

  const write = (row: crmValues.CrmRaw, item: SchemaNode | undefined, path: string, value: Value) => {
    const written = typed(nodeAt(item, path), value)
    if (written !== undefined) put(row, path, written)
  }

  const pointed = (field: string) => {
    const target = TARGETS[field]
    return target && manifest.kinds.includes(target) ? idOf(target, 0) : `${field}-1`
  }

  const sampleValue = (kind: TrackerKind, field: string, n: number): Value => {
    const type = TRACKER_FIELDS[kind][field]
    if (field === "externalId") return idOf(kind, n)
    // A state of a type outside STATE_TYPES is dropped by the map, and its issues with it.
    if (kind === "state" && field === "type") return STATE_TYPES[n % STATE_TYPES.length] as string
    if (field === "deleted") return false
    switch (type) {
      case "epoch":
        return field === "createdAt" || field === "updatedAt" ? { ms: SEEDED + n * 60_000 } : null
      case "id":
        return pointed(field)
      case "number":
        return n + 1
      case "bool":
        return true
      case "day":
        return `2026-11-0${n + 1}`
      default:
        return `${field} ${n + 1}`
    }
  }

  const timePath = (kind: TrackerKind, field: "updatedAt" | "archivedAt" | "deleted") => {
    const rule: CrmRule | undefined = manifest.entities[kind]?.map[field]
    return typeof rule === "string" ? rule : typeof rule === "object" && "path" in rule ? rule.path : undefined
  }

  const writeCalls = (kind: TrackerKind) => {
    const one = manifest.writes?.[kind as TrackerWriteKind]
    return [one?.create, one?.update].filter((call) => call !== undefined)
  }
  const items = new Map<TrackerKind, SchemaNode | undefined>()
  const selections = new Map<TrackerKind, Selection>()
  const rows: Partial<Record<TrackerKind, crmValues.CrmRaw[]>> = {}
  const seed = (kind: TrackerKind, n: number) => {
    const entity = manifest.entities[kind] as NonNullable<TrackerManifest["entities"][TrackerKind]>
    const item = items.get(kind)
    const made = item ? sampled(item, selections.get(kind) ?? {}) : {}
    const row = crmValues.isRaw(made) ? made : {}
    for (const [field, rule] of Object.entries(entity.map as Record<string, CrmRule | undefined>)) {
      if (typeof rule === "function" || (typeof rule === "object" && "value" in rule && !("each" in rule))) continue
      const [first, inside] = rulePaths(rule)
      if (!first) continue
      if (inside?.inside !== undefined) {
        const one: crmValues.CrmRaw = {}
        put(one, inside.path, pointed(field))
        put(row, first.path, [one])
      } else if (typeof rule === "object" && "map" in rule) put(row, first.path, Object.keys(rule.map)[0] ?? null)
      else write(row, item, first.path, sampleValue(kind, field, n))
    }
    return row
  }
  for (const kind of manifest.kinds) {
    const entity = manifest.entities[kind] as NonNullable<TrackerManifest["entities"][TrackerKind]>
    const calls = [entity.list, entity.changes, entity.ids].filter((one) => one !== undefined)
    // A written row is answered within the write's selection too, so the rows hold what it reads.
    const selection = [
      ...calls.map((call) => rowSelection(selectionOf(call, api) ?? {}, itemsOf(call)) ?? {}),
      ...writeCalls(kind).map((call) => rowSelection(selectionOf(call, api) ?? {}, call.items) ?? {}),
    ].reduce((all, one) => merge(all, one), {})
    selections.set(kind, selection)
    items.set(kind, nodeAt(responseOf(entity.list), itemsOf(entity.list)))
    if (entity.changes && timePath(kind, "updatedAt") === undefined)
      throw new Error(`${kind}: map updatedAt to a path, so the fake can read a change time`)
    rows[kind] = Array.from({ length: ROWS }, (_, n) => seed(kind, n))
  }

  const filterProblem = (kind: TrackerKind, call: TrackerOperationCall, place?: string) => {
    const filter = fixedOf(call.variables?.[FILTER] ?? {})
    if (filter.length > 0)
      return `${call.operation}: the fake cannot apply ${FILTER}.${filter[0]?.[0]}, so it would list rows the tracker drops`
    if (place === undefined) return undefined
    const time = timePath(kind, "updatedAt")
    const ends = [`${time}.gte`, `${time}.gt`]
    if (!ends.some((end) => place === end || place.endsWith(`.${end}`)))
      return `${call.operation}: {since} at ${place} is not ${time}.gte or ${time}.gt, the change time the map reads`
    return undefined
  }
  const routes: Route[] = manifest.kinds.flatMap((kind) => {
    const entity = manifest.entities[kind] as NonNullable<TrackerManifest["entities"][TrackerKind]>
    const plain = (call: TrackerOperationCall): Route => {
      const problem =
        call.variables && FILTER in call.variables
          ? `${call.operation}: a list or id read with a ${FILTER} leaves rows out, and sync would mark them deleted`
          : undefined
      return { kind, call, ...(problem ? { problem } : {}) }
    }
    const changes = entity.changes
    const place = changes && (placeOf(changes.variables, "{since}") as string)
    const problem = changes && filterProblem(kind, changes, place)
    return [
      plain(entity.list),
      ...(entity.ids ? [plain(entity.ids)] : []),
      ...(changes && place
        ? [
            {
              kind,
              call: changes,
              since: { place, format: changes.since, after: place.endsWith(".gt") },
              ...(problem ? { problem } : {}),
            },
          ]
        : []),
    ]
  })

  /** A page's size and place are the engine's to set, whatever the template says. */
  const paging = (operation: string, key: string) => {
    const pagination = operations.get(operation)?.pagination
    return pagination?.style === "cursor" && [pagination.cursor.name, pagination.limit?.name].includes(key)
  }
  const fixed = (route: Route) =>
    fixedOf(route.call.variables ?? {}).filter(([key]) => !paging(route.call.operation, key))
  const matches = (route: Route, call: GraphqlFakeCall) =>
    route.call.operation === call.operation &&
    fixed(route).every(([key, value]) => JSON.stringify(at(call.variables, key)) === JSON.stringify(value)) &&
    (!route.since || at(call.variables, route.since.place) !== undefined)
  /** A change read wins over a list when its since was sent; else the route that fixes the most values. */
  const routeOf = (call: GraphqlFakeCall) =>
    routes
      .filter((route) => matches(route, call))
      .sort((a, b) => Number(!!b.since) - Number(!!a.since) || fixed(b).length - fixed(a).length)[0]

  const find = (kind: TrackerKind, id: string) => {
    const found = rows[kind]?.find((row) => externalIdOf(manifest, kind, row) === id)
    if (!found) throw new Error(`the fake holds no ${kind} ${id}`)
    return found
  }
  const timeOf = (kind: TrackerKind, row: crmValues.CrmRaw, field: "updatedAt" | "archivedAt") => {
    const path = timePath(kind, field)
    const value = path === undefined ? null : at(row, path)
    return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : null
  }
  const stamp = (kind: TrackerKind, row: crmValues.CrmRaw, field: "updatedAt" | "archivedAt") => {
    const path = timePath(kind, field)
    if (path === undefined) throw new Error(`${kind}: map ${field} to a path, so the fake can write it`)
    write(row, items.get(kind), path, { ms: Date.now() })
  }

  const refuse = (message: string): GraphqlFakeAnswer => {
    own.push(message)
    return { status: 400, errors: [{ message, extensions: { code: "FAKE_REFUSED" } }] }
  }

  const answer = (call: GraphqlFakeCall): GraphqlFakeAnswer => {
    const route = routeOf(call)
    if (!route) return refuse(`${call.operation}: no call of the source manifest sends these variables`)
    if (route.problem) return refuse(route.problem)
    const { kind } = route
    const operation = operationOf(route.call)
    const hidesArchived = operation.binding.kind === "graphql" && ARCHIVED in operation.binding.variables
    let listed = (rows[kind] ?? []).filter(
      (row) =>
        !hidesArchived || call.variables[ARCHIVED] === true || !Number.isFinite(timeOf(kind, row, "archivedAt") ?? NaN),
    )
    if (route.since) {
      const sent = String(at(call.variables, route.since.place))
      const from = SINCE[route.since.format](sent)
      if (!Number.isFinite(from)) return refuse(`${call.operation}: since ${sent} is unreadable`)
      listed = listed
        .filter((row) => {
          const time = timeOf(kind, row, "updatedAt") ?? Number.NEGATIVE_INFINITY
          return route.since?.after ? time > from : time >= from
        })
        .sort((a, b) => (timeOf(kind, a, "updatedAt") ?? 0) - (timeOf(kind, b, "updatedAt") ?? 0))
    }
    const selection = call.selection ?? {}
    const where = itemsOf(route.call)
    const inner = rowSelection(selection, where) ?? true
    const pagination = operation.pagination
    if (where === undefined) return { data: listed.map((row) => project(row, inner)) }
    const made = sampled(responseOf(route.call), selection)
    const body = crmValues.isRaw(made) ? made : {}
    if (pagination && pagination.style !== "cursor")
      throw new Error(`${call.operation}: the tracker fake pages by a cursor only, not by ${pagination.style}`)
    if (!pagination) {
      put(
        body,
        where,
        listed.map((row) => project(row, inner)),
      )
      return { data: project(body, selection) }
    }
    const sent = call.variables[pagination.cursor.name]
    const offset = sent === undefined || sent === null ? 0 : Number(CURSOR.exec(String(sent))?.[1] ?? Number.NaN)
    if (!Number.isSafeInteger(offset))
      return refuse(`${call.operation}: ${String(sent)} is not a cursor this fake gave`)
    const limit = pagination.limit ? Number(call.variables[pagination.limit.name]) : Number.NaN
    const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, PAGE) : PAGE
    const more = offset + size < listed.length
    put(
      body,
      where,
      listed.slice(offset, offset + size).map((row) => project(row, inner)),
    )
    put(body, pagination.next, more ? `fake-page-${offset + size}` : null)
    if (pagination.hasMore) put(body, pagination.hasMore, more)
    return { data: project(body, selection) }
  }

  /** The signed-in user is the first user, whom every row that points at a user names. */
  const answerSelf = (call: GraphqlFakeCall): GraphqlFakeAnswer => {
    const self = manifest.self as NonNullable<TrackerManifest["self"]>
    const selection = call.selection ?? {}
    const made = sampled(responseOf(self.call), selection)
    const body = crmValues.isRaw(made) ? made : {}
    put(body, self.path, pointed("assignee"))
    return { data: project(body, selection) }
  }

  /** One of our fields onto a row where the map reads it: a list of ids under its `each`, a cleared link as null. */
  const assign = (kind: TrackerKind, row: crmValues.CrmRaw, field: string, value: unknown) => {
    const rule: CrmRule | undefined = manifest.entities[kind]?.map[field as never]
    const [first, inside] = rulePaths(rule)
    if (!first) return
    if (inside?.inside !== undefined && Array.isArray(value))
      put(
        row,
        first.path,
        value.map((id) => {
          const one: crmValues.CrmRaw = {}
          put(one, inside.path, id)
          return one
        }),
      )
    else if (value === null && TRACKER_FIELDS[kind][field] === "id" && first.path.includes("."))
      put(row, first.path.slice(0, first.path.lastIndexOf(".")), null)
    else write(row, items.get(kind), first.path, value as Value)
  }

  const writeRoutes = (Object.keys(manifest.writes ?? {}) as TrackerWriteKind[]).flatMap((kind) => {
    const one = manifest.writes?.[kind]
    return (["create", "update"] as const).flatMap((verb) => {
      const call = one?.[verb]
      return call ? [{ kind, verb, call, fields: one.fields }] : []
    })
  })

  /**
   * A create adds a row, an update changes the row its `"{id}"` names; each answers the row within the call's
   * selection. The variables were checked against the schema first, as the tracker checks them.
   */
  const answerWrite = (call: GraphqlFakeCall): GraphqlFakeAnswer => {
    const route = writeRoutes.find((one) => one.call.operation === call.operation)
    if (!route) return refuse(`${call.operation}: no write of the source manifest sends it`)
    const { kind } = route
    const values = at(call.variables, placeOf(route.call.variables, "{values}") as string)
    if (!crmValues.isRaw(values)) return refuse(`${call.operation}: no "{values}" object in its variables`)
    const named = new Set(Object.values(route.fields).map(({ to }) => to.split(".")[0]))
    const stray = Object.keys(values).find((key) => !named.has(key))
    if (stray) return refuse(`${call.operation}: ${stray} is not a field the manifest writes`)
    let row: crmValues.CrmRaw | undefined
    if (route.verb === "create") {
      row = seed(kind, rows[kind]?.length ?? 0)
      // What the tracker sets itself (the key, the creator, the times) keeps its sample; the rest is what was sent.
      for (const field of TRACKER_WRITE_FIELDS[kind]) assign(kind, row, field, field === "labels" ? [] : null)
      rows[kind] ??= []
      rows[kind].push(row)
    } else {
      const id = at(call.variables, placeOf(route.call.variables, "{id}") as string)
      row = rows[kind]?.find((one) => externalIdOf(manifest, kind, one) === id)
      // The tracker's own refusal, not the fake's: an issue deleted since the last sync.
      if (!row)
        return { errors: [{ message: `Entity not found: ${String(id)}`, extensions: { code: "INVALID_INPUT" } }] }
    }
    for (const [field, rule] of Object.entries(route.fields)) {
      const value = at(values, rule.to)
      if (value !== undefined) assign(kind, row, field, value)
    }
    stamp(kind, row, "updatedAt")
    const selection = call.selection ?? {}
    const made = sampled(responseOf(route.call), selection)
    const body = crmValues.isRaw(made) ? made : {}
    // A sampled boolean is false, which here would say the write was refused.
    if ("success" in body) body.success = true
    if (route.call.items === undefined) return { data: project(row, selection) }
    put(body, route.call.items, project(row, rowSelection(selection, route.call.items) ?? true))
    return { data: project(body, selection) }
  }

  const scheme = Object.values(api.securitySchemes ?? {})[0] as
    | { type?: string; in?: string; name?: string }
    | undefined
  const fake = graphqlFake({
    operations: api.operations,
    definitions,
    url: options.baseUrl ?? manifestBaseUrl(api),
    ...(scheme
      ? {
          auth:
            scheme.type === "apiKey" && scheme.in === "header" && scheme.name
              ? { header: scheme.name, value: FAKE_MANIFEST_TOKEN }
              : { header: "Authorization", value: `Bearer ${FAKE_MANIFEST_TOKEN}` },
        }
      : {}),
    answers: {
      ...Object.fromEntries(routes.map((route) => [route.call.operation, answer])),
      ...(manifest.self ? { [manifest.self.call.operation]: answerSelf } : {}),
      ...Object.fromEntries(writeRoutes.map((route) => [route.call.operation, answerWrite])),
    },
  })

  return {
    // An answer of the fake's own that breaks the schema throws inside fetch, which the source reports as a network
    // error; the refusal names it.
    fetch: (input, init) =>
      fake.fetch(input, init).catch((error: unknown) => {
        own.push(error instanceof Error ? error.message : String(error))
        throw error
      }),
    calls: fake.calls,
    get refusals() {
      return [...fake.refusals, ...own]
    },
    rows,
    touch: (kind, id) => stamp(kind, find(kind, id), "updatedAt"),
    archive(kind, id) {
      const row = find(kind, id)
      stamp(kind, row, "archivedAt")
      stamp(kind, row, "updatedAt")
    },
    remove(kind, id) {
      const row = find(kind, id)
      rows[kind]?.splice(rows[kind].indexOf(row), 1)
    },
    trash(kind, id) {
      const row = find(kind, id)
      const path = timePath(kind, "deleted")
      if (path === undefined) throw new Error(`${kind}: map deleted to a path, so the fake can trash a row`)
      stamp(kind, row, "archivedAt")
      write(row, items.get(kind), path, true)
    },
  }
}

const externalIdOf = (manifest: TrackerManifest, kind: TrackerKind, row: crmValues.CrmRaw) => {
  const rule = manifest.entities[kind]?.map.externalId
  const found = rule === undefined ? MISSING : evaluate(rule, row)
  return found === MISSING ? null : crmValues.id(found)
}

export interface TrackerManifestFixtureOptions extends TrackerManifestFakeOptions {
  hooks?: TrackerManifestHooks
}

/**
 * A `trackerSourceContract` fixture for a source built from a manifest, over `trackerManifestFake`: the source, the
 * rows it holds, a dead cursor, the faults the manifest allows, and the fake itself, whose `refusals` a test asserts
 * empty.
 */
export const trackerManifestFixture = (
  manifest: unknown,
  options: TrackerManifestFixtureOptions,
): TrackerSourceFixture & { fake: TrackerManifestFake } => {
  const fake = trackerManifestFake(manifest, options)
  const parsed = parseTrackerManifest(manifest, options.api)
  const call = serviceApiCall({
    manifest: options.api,
    service: parsed.provider,
    fetch: fake.fetch,
    token: () => FAKE_MANIFEST_TOKEN,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  })
  const sourceAt = (now: () => number = Date.now): TrackerSource =>
    trackerSourceFromManifest(manifest, {
      api: options.api,
      call,
      now,
      ...(options.hooks ? { hooks: options.hooks } : {}),
    })
  const held = Object.fromEntries(
    parsed.kinds.map((kind) => [kind, (fake.rows[kind] ?? []).map((row) => externalIdOf(parsed, kind, row) as string)]),
  ) as Partial<Record<TrackerKind, string[]>>
  // An issue first: the kind a tracker's changes matter most for. Its last row is the one archived or removed, which
  // no other row points at.
  const changed = (["issue", ...[...parsed.kinds].reverse()] as const).find(
    (kind) => parsed.kinds.includes(kind) && parsed.entities[kind]?.changes,
  )
  const archivable = changed && parsed.entities[changed]?.map.archivedAt !== undefined
  const trashable = archivable && parsed.entities[changed]?.map.deleted !== undefined
  const first = (kind: TrackerKind) => held[kind]?.[0] as string
  const last = (kind: TrackerKind) => held[kind]?.at(-1) as string
  return {
    source: sourceAt(),
    fake,
    held,
    deadCursor: { kind: parsed.kinds[0] as TrackerKind, cursor: "not a time" },
    faults: {
      remove: () => {
        const kind = changed ?? (parsed.kinds.at(-1) as TrackerKind)
        fake.remove(kind, last(kind))
        return { kind, id: last(kind) }
      },
      ...(changed
        ? {
            skewed: (ms: number) => sourceAt(() => Date.now() + ms),
            change: () => {
              fake.touch(changed, first(changed))
              return { kind: changed, id: first(changed) }
            },
          }
        : {}),
      ...(changed && archivable
        ? {
            archive: () => {
              fake.archive(changed, last(changed))
              return { kind: changed, id: last(changed) }
            },
          }
        : {}),
      ...(changed && trashable
        ? {
            trash: () => {
              fake.trash(changed, last(changed))
              return { kind: changed, id: last(changed) }
            },
          }
        : {}),
    },
  }
}

/**
 * `trackerSourceContract` over `trackerManifestFixture`, each case failing too when the fake refused a call: what a
 * generated test runs, `for (const { name, run } of trackerManifestContract(SOURCE, { api, definitions })) it(name, run)`.
 */
export const trackerManifestContract = (manifest: unknown, options: TrackerManifestFixtureOptions): ContractCase[] => {
  const fakes: TrackerManifestFake[] = []
  return failingOnRefusals(
    trackerSourceContract(() => {
      const fixture = trackerManifestFixture(manifest, options)
      fakes.push(fixture.fake)
      return fixture
    }),
    fakes,
  )
}

/** Each case failing too when a fake it built refused a call: the refusal says why, the error only that it was refused. */
export const failingOnRefusals = (cases: readonly ContractCase[], fakes: TrackerManifestFake[]): ContractCase[] =>
  cases.map(({ name, run }) => ({
    name,
    async run() {
      fakes.length = 0
      const failed = await run().then(
        () => undefined,
        (error: unknown) => error,
      )
      const refused = fakes.flatMap((fake) => fake.refusals)
      if (refused.length)
        throw new Error(`the fake refused calls the source made:\n${refused.join("\n")}`, { cause: failed })
      if (failed) throw failed
    },
  }))
