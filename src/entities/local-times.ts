import { localTime } from "@wirecat/cli-base/standards"
import * as v from "valibot"

/** A valibot schema as this module walks it. */
export interface Part {
  readonly kind?: string
  readonly type?: string
  readonly pipe?: readonly Part[]
  readonly entries?: Readonly<Record<string, Part>>
  readonly wrapped?: Part
  readonly item?: Part
  readonly options?: readonly Part[]
  readonly value?: Part
  readonly getter?: (input: unknown) => Part
  readonly async?: boolean
  readonly "~run": (dataset: { value: unknown }, config: v.Config<v.BaseIssue<unknown>>) => unknown
}

/** A UTC time field, by its check rather than its object: a bundled cli-base is another `isoTime`. */
const timeOf = (schema: Part): boolean =>
  schema.pipe
    ? schema.pipe.some(
        (one) => one.type === "iso_timestamp" || (one !== schema && one.kind === "schema" && timeOf(one)),
      )
    : schema.wrapped !== undefined
      ? timeOf(schema.wrapped)
      : (schema.options?.some(timeOf) ?? false)

// `~run` reads its parts through `this`, so a copy with new parts validates by them; `~standard` is the copy's own.
const copied = (schema: Part, parts: Partial<Part>): Part => {
  const copy = { ...schema, ...parts } as Part & { "~standard"?: unknown }
  copy["~standard"] = {
    version: 1,
    vendor: "valibot",
    validate: (value: unknown) => copy["~run"]({ value }, v.getGlobalConfig()),
  }
  return copy
}

// Names a time goes by. Some answers type a time as plain text; the value still carries its companion.
const TIME_NAME = /^(at|since|until|due|timestamp)$|_(at|time|timestamp|since|until)$/u

const textOf = (schema: Part): boolean =>
  schema.type === "string" ||
  (schema.pipe
    ? schema.pipe[0] !== schema && textOf(schema.pipe[0] as Part)
    : schema.wrapped !== undefined && textOf(schema.wrapped))

/** Whether an entry holds a UTC time, so its answer carries `<key>_local` beside it. */
export const holdsTime = (key: string, schema: Part): boolean =>
  timeOf(schema) || (TIME_NAME.test(key) && textOf(schema))

const bare = (schema: Part, value: unknown): Part => {
  let one = schema
  for (let depth = 0; depth < 16; depth++) {
    if (one.pipe && one.pipe[0] !== one && one.pipe[0]?.kind === "schema") one = one.pipe[0]
    else if (one.wrapped) one = one.wrapped
    else if (one.type === "lazy" && one.getter) one = one.getter(value)
    else break
  }
  return one
}

/**
 * The entries an object value is checked by, and the schema of an array's items: an answer is walked beside its
 * schema, so a companion goes only where a strict object takes one. `undefined` where the schema does not say.
 */
export const partsOf = (
  schema: Part | undefined,
  value: unknown,
): { entries?: Readonly<Record<string, Part>>; item?: Part; each?: Part } => {
  if (schema === undefined) return {}
  const one = bare(schema, value)
  if (one.entries) return { entries: one.entries }
  if (one.type === "array" && one.item) return { item: one.item }
  if (one.type === "record" && one.value) return { each: one.value }
  if (one.options && (one.type === "union" || one.type === "variant")) {
    const merged: Record<string, Part> = {}
    for (const option of one.options) {
      const entries = partsOf(option, value).entries
      if (entries) for (const [key, part] of Object.entries(entries)) merged[key] ??= part
    }
    if (Object.keys(merged).length > 0) return { entries: merged }
    const items = one.options.map((option) => partsOf(option, value).item).filter((item) => item !== undefined)
    return items[0] ? { item: items[0] } : {}
  }
  return {}
}

const LOCAL = v.optional(localTime) as unknown as Part
const done = new WeakMap<Part, Part>()

const rewritten = (schema: Part): Part => {
  if (typeof schema !== "object" || schema === null) return schema
  const known = done.get(schema)
  if (known) return known
  const result = rewrite(schema)
  done.set(schema, result)
  return result
}

const rewrite = (schema: Part): Part => {
  if (schema.async) return schema
  if (schema.pipe && schema.pipe[0] !== schema && schema.pipe[0]?.kind === "schema") {
    const [base, ...actions] = schema.pipe as [Part, ...Part[]]
    const next = rewritten(base)
    return next === base ? schema : (v.pipe(next as v.GenericSchema, ...(actions as [])) as unknown as Part)
  }
  if (schema.entries) {
    let changed = false
    const entries: Record<string, Part> = {}
    for (const [key, one] of Object.entries(schema.entries)) {
      const next = rewritten(one)
      entries[key] = next
      if (next !== one) changed = true
      if (holdsTime(key, one) && !(`${key}_local` in schema.entries)) {
        entries[`${key}_local`] = LOCAL
        changed = true
      }
    }
    return changed ? copied(schema, { entries }) : schema
  }
  if (schema.wrapped) {
    const wrapped = rewritten(schema.wrapped)
    return wrapped === schema.wrapped ? schema : copied(schema, { wrapped })
  }
  if (schema.type === "array" && schema.item) {
    const item = rewritten(schema.item)
    return item === schema.item ? schema : copied(schema, { item })
  }
  if (schema.options && (schema.type === "union" || schema.type === "variant")) {
    const options = schema.options.map(rewritten)
    return options.every((one, n) => one === schema.options?.[n]) ? schema : copied(schema, { options })
  }
  if (schema.type === "record" && schema.value) {
    const value = rewritten(schema.value)
    return value === schema.value ? schema : copied(schema, { value })
  }
  if (schema.type === "lazy" && schema.getter) {
    const getter = schema.getter
    return copied(schema, { getter: (input) => rewritten(getter(input)) })
  }
  return schema
}

/**
 * The schema with an optional `<key>_local` beside each UTC time, at any depth (WC-TIME-2): `--json` answers carry
 * one, and a strict object would refuse it. The types stay the schema's own; the companion is never required.
 * @experimental
 */
export const withLocalTimes = <S>(schema: S): S => rewritten(schema as unknown as Part) as unknown as S

/** A list of field names with `<name>_local` beside each that names a time. */
export const withLocalNames = (names: readonly string[]): string[] => [
  ...new Set(names.flatMap((name) => (TIME_NAME.test(name) ? [name, `${name}_local`] : [name]))),
]
