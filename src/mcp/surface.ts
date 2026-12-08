import { randomUUID } from "node:crypto"
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server"
import { toJsonSchema, toStandardJsonSchema } from "@valibot/to-json-schema"
import { CliError } from "@wirecat/cli-base"
import type { CommandOutput } from "@wirecat/cli-base/commands"
import { MAX_NEXT_STEPS, type Meta, type NextStep } from "@wirecat/cli-base/standards"
import * as v from "valibot"
import { answerSchema, itemOf, listOf } from "../cli/envelope.js"
import type { LongKind } from "../cli/long.js"
import { nextStep } from "../cli/steps.js"
import { ENTITIES, type EntityName } from "../entities/index.js"
import type { AppErrors } from "../errors/reasons.js"
import type { RunCaller } from "../runs/run-context.js"
import type { CommandAvailability } from "./agent.js"
import { type CallerSource, callerOf, currentCaller, withCaller } from "./caller.js"
import { leansRead } from "./lean.js"
import type { Holds } from "./queue.js"
import { asksForTasks, ownerOf, type TaskStore } from "./tasks.js"
import { agentArguments } from "./text.js"
import {
  type AnyTool,
  answered,
  commandOf,
  entryRunner,
  failed,
  inputOf,
  outputSchemaOf,
  READ,
  type Registration,
  syncAllowedFor,
  UNTRUSTED,
  UNTRUSTED_NEUTRAL,
  WRITE,
} from "./tool.js"

// Claude Code saves an answer over 25,000 tokens to a file the agent never reads: one match with 14 arguments is
// 1,700 characters, a match's answer schema was up to 60,000.
const MATCHES = 5
const FULL_MATCHES = 2
/** A match scoring under 45% of the best one answers another task: `polls create` for "messages send". */
const NEAR = 0.45
/** About 10,000 tokens, where Claude Code starts to warn; an answer past it is cut where a page can carry the rest. */
export const AGENT_ANSWER_CHARS = 40_000
const ANSWER = answerSchema()

// The listing shows an agent only what it acts on; the server still checks every answer against the full envelope,
// and tools_search with `schema` gives one command's. meta.ranking alone took 2,800 characters of every connect.
const agentAnswer = (prefix: string, writes: boolean) => {
  const meta = v.pipe(
    v.looseObject({}),
    v.description(`run facts; ${prefix}_tools_search with schema: true shows the full answer`),
  )
  const next = v.optional(v.pipe(v.array(v.looseObject({})), v.description("steps to run next: command and args")))
  return v.looseObject(
    writes
      ? { item: v.optional(v.unknown()), next, meta }
      : {
          items: v.optional(v.array(v.unknown())),
          item: v.optional(v.unknown()),
          page: v.optional(v.looseObject({ has_more: v.boolean() })),
          next,
          missing: v.optional(v.array(v.looseObject({ field: v.string(), why: v.string() }))),
          meta,
        },
  )
}

const listedAs = (prefix: string, writes: boolean) => {
  const checked = toStandardJsonSchema(ANSWER)
  const shown = toStandardJsonSchema(agentAnswer(prefix, writes))["~standard"].jsonSchema
  return { "~standard": { ...checked["~standard"], jsonSchema: shown } }
}

type Input = v.ObjectSchema<v.ObjectEntries, undefined> | v.StrictObjectSchema<v.ObjectEntries, undefined>

/** One command an agent can find and run: its arguments are checked against `input` before `run`. @experimental */
export interface McpCommand {
  availability?: () => CommandAvailability
  title: string
  description: string
  /** Other names the command answers to, found by search as its own name is. */
  aliases?: readonly string[]
  /** Words of its help's examples: an agent's task often uses them, not the command's. */
  keywords?: readonly string[]
  writes: boolean
  input: Input
  /** The envelope it answers with; else the one of `answers`; any envelope otherwise. */
  output?: v.GenericSchema
  /** The name of the entity it answers with, `message_write`, when it declares one. */
  answers?: string
  /** One of cli-core's commands that run the CLI itself (config, sign-in, the store): one name in the listing. */
  upkeep?: boolean
  /** `run` checks the arguments itself, and records a refusal. */
  checked?: boolean
  /** Why this call may run long (`longKindAt`): a client that polls tasks gets one, others a started run. */
  long?: (args: Record<string, unknown>) => LongKind | undefined
  /** Throws while a command in the background holds what a call with these arguments needs (`CallQueue.refuse`). */
  refuse?: (args: Record<string, unknown>) => void
  run: (args: Record<string, unknown>, ctx: ServerContext, how?: RunHow) => Promise<CallToolResult>
}

/** How a long call runs when its client does not wait on it. @experimental */
export interface RunHow {
  /** The client polls a task, or was told the run started: the command gets a terminal's bound, not 45 s. */
  background?: boolean
  /** Called as the run doing the work starts, with its id when it is recorded (`AgentRun.started`). */
  started?: (runId: string | undefined) => void
  /**
   * Handed `holds` once the call's turn in the server's queue comes: called, the queue refuses the calls this one
   * conflicts with as busy until it ends, and answers the sentence that tells the client so (`CallQueue.run`).
   */
  holding?: (holds: Holds) => void
}

export const normal = (command: string): string =>
  command
    .trim()
    .toLowerCase()
    .split(/[\s_-]+/)
    .join(" ")

// Words that carry no task: an agent's phrase keeps its nouns and verbs, which the commands' own words are made of.
const STOP_WORDS = new Set(
  (
    "a an the to of in on at by for from with into out about and or but is are be been was were it its this that " +
    "these those which who whom whose what when where how do does did can could should would will my our your their " +
    "his her them they we you i one some any all each every another other"
  ).split(" "),
)

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)

/** A plural, a possessive or a past tense names the same thing: `deals` is `deal`, `ended` is `end`. */
const stem = (word: string): string => {
  const bare = word.replace(/'s$/u, "")
  if (bare.length > 4 && bare.endsWith("ies")) return `${bare.slice(0, -3)}y`
  // `es` only after a hiss, so `notes` is `note` as the task's "note" is: `matches` is `match`.
  if (bare.length > 5 && /(?:[sxz]|ch|sh)es$/u.test(bare)) return bare.slice(0, -2)
  for (const ending of ["ing", "ed", "s"])
    if (bare.length - ending.length >= 3 && bare.endsWith(ending)) return bare.slice(0, -ending.length)
  return bare
}

/** 1 for the same word, ½ for one that starts the other (`time` in `timer`), 0 for another word. */
const likeness = (asked: string, known: string): number => {
  if (asked === known) return 1
  const [short, long] = asked.length <= known.length ? [asked, known] : [known, asked]
  return short.length >= 3 && long.startsWith(short) ? 0.5 : 0
}

/** Where a word of the task is found, by how much it says about the command: its own name says the most. */
const fieldsOf = (command: string, one: McpCommand): [number, string[]][] =>
  [
    [4, [...wordsOf(command), ...(one.aliases ?? []).flatMap(wordsOf)]],
    [2, wordsOf(one.title)],
    [1, [...wordsOf(one.description), ...(one.keywords ?? []).flatMap(wordsOf), ...Object.keys(one.input.entries)]],
  ].map(([weight, words]) => [weight as number, [...new Set((words as string[]).map(stem))]])

/** Each two words in a row, stemmed, that hold a telling word: `reports to`, `a person`, not `to a`. */
const pairsOf = (text: string): string[] => {
  const words = wordsOf(text)
  return words.slice(1).flatMap((word, at) => {
    const before = words[at] ?? ""
    return STOP_WORDS.has(before) && STOP_WORDS.has(word) ? [] : [`${stem(before)} ${stem(word)}`]
  })
}

/** A task often says what the help says: "who reports to whom" is a phrase of `relationships list`'s help. */
const PAIR = 3

/**
 * Ranks by how many words of the task a command matches, then by where they matched: its name, then its title, then
 * its help, examples and arguments. A task is typed in its own words, so no single word is required. The command
 * named exactly ranks first. No word lists everything.
 */
export const search = (commands: Record<string, McpCommand>, query: string): [string, McpCommand][] => {
  if (!normal(query)) return Object.entries(commands).sort((a, b) => a[0].localeCompare(b[0]))
  return scored(commands, query).map(({ entry }) => entry)
}

interface Scored {
  entry: [string, McpCommand]
  exact: boolean
  /** Every telling word of the task matched. */
  whole: boolean
  score: number
}

const scored = (commands: Record<string, McpCommand>, query: string): Scored[] => {
  const named = normal(query)
  const all = Object.entries(commands)
  const asked = [
    ...new Set(
      wordsOf(query)
        .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
        .map(stem),
    ),
  ]
  const pairs = [...new Set(pairsOf(query))]
  const phrased = all.map(([command, one]) => {
    // A name's words come in either order, "list events" for `events list`; examples' words are no phrase.
    const names = [command, ...(one.aliases ?? [])].flatMap((name) => [name, wordsOf(name).reverse().join(" ")])
    const known = new Set([...names, one.title, one.description].flatMap(pairsOf))
    return pairs.filter((pair) => known.has(pair)).length
  })
  // Per word: the best field's weight, and how many fields hold the word itself, which breaks a tie.
  const weighed = all.map((entry) => {
    const fields = fieldsOf(entry[0], entry[1])
    return asked.map((word) => {
      const likes = fields.map(([weight, known]) => ({
        weight: weight * known.reduce((most, one) => Math.max(most, likeness(word, one)), 0),
        same: known.includes(word),
      }))
      return {
        weight: likes.reduce((best, one) => Math.max(best, one.weight), 0),
        fields: likes.filter(({ same }) => same).length,
      }
    })
  })
  return (
    all
      .map((entry, index) => {
        const found = weighed[index] ?? []
        const matched = found.filter(({ weight }) => weight > 0).length
        const exact = isNamed(entry, named)
        return {
          entry,
          exact,
          whole: matched === found.length,
          score:
            matched * 10 +
            found.reduce((sum, { weight }) => sum + weight, 0) +
            (matched ? PAIR * (phrased[index] ?? 0) : 0),
          evidence: found.reduce((sum, { fields }) => sum + fields, 0),
        }
      })
      .filter(({ score, exact }) => score > 0 || exact)
      // A tie goes to the command that holds the words in more places, then to the shorter name, which holds less the
      // task did not ask for: `messages send` first.
      .sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) ||
          b.score - a.score ||
          b.evidence - a.evidence ||
          wordsOf(a.entry[0]).length - wordsOf(b.entry[0]).length ||
          a.entry[0].localeCompare(b.entry[0]),
      )
  )
}

const isApi = (command: string): boolean => command.split(" ")[0] === "api"

/**
 * The commands a task most likely means, best first. Generated `api *` commands rank below the hand-written ones and
 * come in only when the task names `api` or no hand-written command scores near them: in hubspot "find contact" gave
 * eight `api contacts-*` and no `people` command. When no hand-written command matched every word, the best `api *`
 * one still takes the last place: gcal's "free time" is `calendars busy` or `api calendar-freebusy-query`.
 */
export const matchesOf = (commands: Record<string, McpCommand>, query: string): [string, McpCommand][] => {
  const ranked = scored(commands, query)
  const groups = new Set(wordsOf(query).map(stem))
  if (normal(query).split(" ")[0] === "api") return near(ranked, groups)
  const own = ranked.filter(({ entry, exact }) => exact || !isApi(entry[0]))
  const api = ranked.filter(({ entry, exact }) => !exact && isApi(entry[0]))
  const best = bestOf(own)
  if (best < NEAR * (api[0]?.score ?? 0)) return near([...own, ...api], groups)
  const shown = near(own, groups)
  const fallback = api[0]
  if (!fallback || own.some(({ whole }) => whole) || fallback.score < NEAR * best) return shown
  return [...shown.slice(0, MATCHES - 1), fallback.entry, ...shown.slice(MATCHES - 1)]
}

const bestOf = (ranked: Scored[]): number => ranked.reduce((best, { score }) => Math.max(best, score), 0)

/** At most 2 of one group the task does not name: five `schedule *` siblings hid `calendars busy`. */
const SIBLINGS = 2

const near = (ranked: Scored[], groups: Set<string>): [string, McpCommand][] => {
  const best = bestOf(ranked)
  const taken = new Map<string, number>()
  return ranked
    .filter(({ exact, score }) => exact || score >= NEAR * best)
    .filter(({ entry, exact }) => {
      const group = stem(entry[0].split(" ")[0] ?? "")
      const count = (taken.get(group) ?? 0) + 1
      taken.set(group, count)
      return exact || groups.has(group) || count <= SIBLINGS
    })
    .map(({ entry }) => entry)
}

// Keywords that check a value, not what it means; the CLI checks them again. Data keys keep everything under them.
const CHECKS = new Set(["$schema", "pattern", "minLength", "minItems"])
const DATA = new Set(["default", "enum", "const", "examples"])

/** A command's arguments as an agent needs them to call it: type, description, enum, default, required. */
export const argumentsOf = (one: McpCommand): unknown => {
  const bare = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(bare)
    if (node === null || typeof node !== "object") return node
    return Object.fromEntries(
      Object.entries(node)
        .filter(
          ([key, value]) =>
            !CHECKS.has(key) &&
            !(key === "additionalProperties" && value === false) &&
            !(key === "required" && Array.isArray(value) && value.length === 0),
        )
        .map(([key, value]) => [
          key,
          DATA.has(key)
            ? value
            : key === "properties" && value !== null && typeof value === "object"
              ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, bare(inner)]))
              : bare(value),
        ]),
    )
  }
  return bare(toJsonSchema(one.input))
}

/** Shown only when it changes what the agent does: a command that is refused, or that asks the owner first. */
const availabilityOf = (one: McpCommand) => {
  const availability = one.availability?.()
  return availability && (!availability.available || (availability.level ?? "allow") !== "allow")
    ? { availability }
    : {}
}

const shortMatch = (command: string, one: McpCommand) => ({
  command,
  does: one.description,
  writes: one.writes,
  ...availabilityOf(one),
})

const fullMatch = (command: string, one: McpCommand) => ({
  command,
  ...(one.title !== one.description ? { title: one.title } : {}),
  does: one.description,
  writes: one.writes,
  ...(one.answers ? { answers: one.answers } : {}),
  ...availabilityOf(one),
  arguments: argumentsOf(one),
})

const API_ROOM = 2_000

/**
 * The generated `api *` commands as names, each reachable by its own name; past `room` characters, the names that fit
 * and how to find the rest.
 */
const apiGroup = (api: [string, McpCommand][], prefix: string, room: number) => {
  const find = `${prefix}_tools_search with "api" and words of the task, for example "${api[0]?.[0]}"`
  const commands: string[] = []
  let size = find.length + API_ROOM
  for (const [command] of api) {
    size += command.length + 3
    if (size > room) break
    commands.push(command)
  }
  return {
    group: "api",
    count: api.length,
    commands,
    ...(commands.length < api.length ? { find } : {}),
  }
}

const isNamed = ([command, one]: [string, McpCommand], named: string) =>
  normal(command) === named || (one.aliases ?? []).some((alias) => normal(alias) === named)

/** An agent's read leaves out empty fields (`agentView`), so no field of a record is sure to be there. */
const asAgentSees = (schema: unknown, inRecord = false): unknown => {
  if (Array.isArray(schema)) return schema.map((one) => asAgentSees(one, inRecord))
  if (schema === null || typeof schema !== "object") return schema
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !(inRecord && key === "required"))
      .map(([key, value]) => [
        key,
        key === "properties" && value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value).map(([name, inner]) => [
                name,
                asAgentSees(inner, inRecord || name === "item" || name === "items"),
              ]),
            )
          : asAgentSees(value, inRecord),
      ]),
  )
}

/** Only a read of records goes out lean (`leansRead`); a write's receipt or a report keeps every field. */
const leanSchema = (one: McpCommand, schema: unknown) =>
  leansRead({ writes: one.writes, ...(one.answers ? { entity: one.answers } : {}) }) ? asAgentSees(schema) : schema

/** Every command a line, grouped by the first word; the CLI's own upkeep in one line, `api *` as a count. */
const listingOf = (commands: Record<string, McpCommand>, prefix: string) => {
  const all = search(commands, "")
  const api = all.filter(([command]) => isApi(command))
  // An upkeep command that is refused or asks first keeps its own line, so the listing still says so.
  const service = all.filter(
    ([command, one]) => !isApi(command) && one.upkeep === true && !("availability" in availabilityOf(one)),
  )
  const own = all.filter(([command]) => !isApi(command) && !service.some(([named]) => named === command))
  const rows = [
    ...own.map(([command, one]) => ({
      command,
      // A listing is a line a command: the shorter text, since memo's descriptions alone took 55,000 characters.
      does: one.title.length < one.description.length ? one.title : one.description,
      ...(one.writes ? { writes: true } : {}),
      ...availabilityOf(one),
    })),
    ...(service.length ? [{ group: "service", commands: service.map(([command]) => command) }] : []),
  ]
  const listed = [
    ...rows,
    ...(api.length ? [apiGroup(api, prefix, AGENT_ANSWER_CHARS - JSON.stringify(rows).length)] : []),
  ]
  return listed
}

/**
 * The answer of `<prefix>_tools_search`: the first matches with their arguments, the rest a line each; with no
 * words, the listing; with `schema` and a command's exact name, that command's answer schema too.
 * @experimental
 */
export const searchAnswer = (
  commands: Record<string, McpCommand>,
  prefix: string,
  { query = "", schema = false }: { query?: string; schema?: boolean } = {},
) => {
  if (schema) {
    const [command, one] = Object.entries(commands).find((entry) => isNamed(entry, normal(query))) ?? []
    if (command === undefined || !one)
      throw new CliError("validation_error", `schema needs a command's exact name; "${query}" is none`)
    const { next: _none, ...list } = listOf(`${prefix}_tools_search`, {
      items: [
        {
          ...fullMatch(command, one),
          output: leanSchema(one, toJsonSchema(one.output ?? (one.answers ? entityAnswer(one.answers) : ANSWER))),
        },
      ],
      limit: 1,
      has_more: false,
    })
    return list
  }
  if (normal(query) === "api") {
    const api = search(commands, "").filter(([command]) => isApi(command))
    if (api.length) return unpaged(prefix, [apiGroup(api, prefix, AGENT_ANSWER_CHARS)], false)
  }
  const found = query.trim() ? matchesOf(commands, query) : []
  const items = query.trim()
    ? found
        .slice(0, MATCHES)
        .map(([command, one], index) => (index < FULL_MATCHES ? fullMatch(command, one) : shortMatch(command, one)))
    : listingOf(commands, prefix)
  return unpaged(prefix, items, found.length > items.length)
}

// The tool takes no page: more matches mean narrower words, so the list carries no page to read on.
const unpaged = (prefix: string, items: unknown[], more: boolean) => {
  const {
    next: _paging,
    page,
    ...list
  } = listOf(`${prefix}_tools_search`, {
    items,
    limit: Math.max(items.length, 1),
    has_more: more,
  })
  const { next_page: _none, ...shown } = page as typeof page & { next_page?: number }
  return { ...list, page: shown }
}

const nearest = (commands: Record<string, McpCommand>, asked: string): string[] => {
  const words = normal(asked).split(" ")
  return Object.keys(commands)
    .map((one) => ({ one, shared: words.filter((word) => normal(one).split(" ").includes(word)).length }))
    .filter(({ shared }) => shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, 3)
    .map(({ one }) => one)
}

/** A `next` step names a command this server offers, or it is dropped: the profile may not offer every command. */
const runnableOnly = (result: CallToolResult, offered: (command: string) => boolean): CallToolResult => {
  const body = result.structuredContent as { next?: { command?: string }[] } | undefined
  if (result.isError || !Array.isArray(body?.next)) return result
  const next = body.next.filter((step) => step.command === undefined || offered(step.command))
  const { next: _, ...rest } = body
  const kept = next.length > 0 ? { ...rest, next } : rest
  return {
    ...result,
    structuredContent: kept,
    content: result.content.map((part) => (part.type === "text" ? { ...part, text: JSON.stringify(kept) } : part)),
  }
}

type Body = Record<string, unknown> & { items?: unknown[]; next?: NextStep[]; meta?: Meta }

const rewritten = (result: CallToolResult, body: Body): CallToolResult => ({
  ...result,
  structuredContent: body,
  content: result.content.map((part) => (part.type === "text" ? { ...part, text: JSON.stringify(body) } : part)),
})

/**
 * A page cut short at the size an agent reads whole, with a `page.next` that starts at the first row left out. Pages
 * are offsets of `(page - 1) * limit`, so the shorter limit must divide the rows before this page. A cursor marks the
 * end of the provider's page, never a row inside it, so a cursor list is not cut.
 */
const cutPage = (body: Body, command: string, one: McpCommand, args: Record<string, unknown>): Body | undefined => {
  const { items, page } = body as { items?: unknown[]; page?: { mode?: string; limit?: number } }
  if (one.writes || !Array.isArray(items) || page?.mode !== "page" || typeof page.limit !== "number") return undefined
  if (!("page" in one.input.entries && "limit" in one.input.entries)) return undefined
  const before = (Number(args.page ?? 1) - 1) * page.limit
  if (!Number.isSafeInteger(before) || before < 0) return undefined
  const paged = body.next?.find((step) => step.kind === "command" && step.step === "page.next")
  // `all` read every row from the start; the step reads on from one page, and `--all` with `--page` is refused.
  const { all: _all, ...rest } = paged?.kind === "command" ? paged.args : args
  // Sizes once: a 3,000-row page cut a row at a time stringified the whole page 3,000 times.
  const ends: number[] = []
  items.forEach((item, index) => {
    ends.push((ends[index - 1] ?? 0) + JSON.stringify(item).length + (index > 0 ? 1 : 0))
  })
  for (let shown = items.length - 1; shown >= 1; shown--) {
    if (before % shown !== 0) continue
    const values = { page: before / shown + 2, limit: shown }
    const stepArgs = { ...rest, ...values }
    const fresh = nextStep("page.next", { command, args: stepArgs, values: { shown } })
    const step = paged?.kind === "command" ? { ...paged, args: stepArgs, why: fresh.why } : fresh
    const shell = {
      ...body,
      items: [],
      page: { ...page, limit: shown, has_more: true, next_page: values.page },
      next: [step, ...(body.next ?? []).filter((other) => other !== paged)].slice(0, MAX_NEXT_STEPS),
    }
    if (JSON.stringify(shell).length + (ends[shown - 1] ?? 0) <= AGENT_ANSWER_CHARS)
      return { ...shell, items: items.slice(0, shown) }
  }
  return undefined
}

/** Too large and no page to carry the rest: whole, since the data is complete, with a limit that fits for a list. */
const flagged = (body: Body, size: number, command: string, one: McpCommand, args: Record<string, unknown>): Body => {
  const items = Array.isArray(body.items) ? body.items.length : 0
  const fits = Math.floor(((items * AGENT_ANSWER_CHARS) / size) * 0.9)
  if (!("limit" in one.input.entries) || fits < 1 || fits >= items) return body
  const { all: _all, page: _page, ...rest } = args
  const step: NextStep = {
    kind: "command",
    step: "output.limit",
    command,
    args: { ...rest, limit: fits },
    why: `this answer is ${size} characters, more than an agent reads whole; limit ${fits} gives a smaller one`,
    safe_to_auto_execute: false,
  }
  return { ...body, next: [...(body.next ?? []), step].slice(0, MAX_NEXT_STEPS) }
}

/** An answer past what an agent reads whole: cut where a page carries the rest, else whole with a smaller limit. */
const fitted = (
  result: CallToolResult,
  command: string,
  one: McpCommand,
  args: Record<string, unknown>,
): CallToolResult => {
  const body = result.structuredContent as Body | undefined
  // A write's answer says what was changed: never cut, and the step to rerun it with a smaller limit would write again.
  if (one.writes || result.isError || !body) return result
  const size = JSON.stringify(body).length
  if (size <= AGENT_ANSWER_CHARS) return result
  const cut = (() => {
    try {
      return cutPage(body, command, one, args)
    } catch {
      // A step template refuses args it cannot print (an object, a newline): the answer goes out whole instead.
      return undefined
    }
  })()
  return rewritten(result, cut ?? flagged(body, size, command, one, args))
}

const withSignal = (ctx: ServerContext, signal: AbortSignal): ServerContext =>
  ({ ...ctx, mcpReq: { ...ctx.mcpReq, signal } }) as ServerContext

/**
 * How long a client without tasks waits for a long command before it is told the command started: most such clients
 * cut a call at about 60 s, and a run that finishes sooner answers as usual.
 */
export const STARTED_AFTER_MS = 20_000

/**
 * A long command that cannot be split, for a client that cannot poll a task: it starts, and unless it ends within
 * `STARTED_AFTER_MS` the client is told so with the run's id, whose record is on disk by then. It goes on after the
 * answer, and the calls it conflicts with are refused as busy until it ends (`CallQueue`). The request's cancel stops it
 * until the answer goes out; after that only the server's close does (`TaskStore.stopAll`).
 */
const started = async (
  one: McpCommand,
  input: Record<string, unknown>,
  ctx: ServerContext,
  caller: RunCaller,
  finish: (result: CallToolResult) => CallToolResult,
  offered: (command: string) => boolean,
  taskStore: TaskStore | undefined,
): Promise<CallToolResult> => {
  let opened: (runId: string | undefined) => void = () => {}
  const id = new Promise<string | undefined>((resolve) => {
    opened = resolve
  })
  let holds: Holds | undefined
  const stop = new AbortController()
  const request = ctx?.mcpReq?.signal
  const cancel = () => stop.abort(request?.reason)
  if (request?.aborted) cancel()
  else request?.addEventListener("abort", cancel, { once: true })
  const running = withCaller(caller, () =>
    one.run(input, withSignal(ctx, stop.signal), {
      background: true,
      started: opened,
      holding: (given) => {
        holds = given
      },
    }),
  )
  taskStore?.track(stop, running)
  let timer: NodeJS.Timeout | undefined
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STARTED_AFTER_MS)
    timer.unref?.()
  })
  const first = await Promise.race([
    running.then((result) => ({ result })),
    Promise.all([id, waited]).then(([runId]) => ({ runId })),
  ]).finally(() => {
    clearTimeout(timer)
    request?.removeEventListener("abort", cancel)
  })
  if ("result" in first) return finish(first.result)
  running.catch(() => undefined)
  const { runId } = first
  const conflicts = holds?.(runId ? { run: runId } : {})
  const message =
    (runId
      ? "it can take minutes and goes on after this answer. `runs show " +
        runId +
        "` says how it is going and how it ended; then call the same command again for its answer, since what it " +
        "finished is kept"
      : "it can take minutes and goes on after this answer. Runs are not recorded here, so nothing follows it; call " +
        "the same command again later for its answer, since what it finished is kept") +
    (conflicts ? `. ${conflicts}` : "")
  return runnableOnly(
    answered(
      itemOf(
        { state: "started", ...(runId ? { run_id: runId } : {}), message },
        runId
          ? {
              next: [
                {
                  kind: "command",
                  step: "run.show",
                  command: "runs show",
                  args: { run_id: runId },
                  why: "how the run is going, and how it ended",
                  safe_to_auto_execute: true,
                },
              ],
            }
          : {},
      ),
    ),
    offered,
  )
}

const takesNothing = (one: McpCommand): boolean =>
  Object.values(one.input.entries).every((entry) => entry.type === "optional")

/** A reading command an agent can run as it is, a listing first: the example in the call's description. */
const sampleOf = (commands: Record<string, McpCommand>): string => {
  const reading = Object.entries(commands).filter(([, one]) => !one.writes)
  const bare = reading.filter(([, one]) => takesNothing(one))
  return (
    bare.find(([command]) => command.endsWith(" list"))?.[0] ??
    bare[0]?.[0] ??
    reading[0]?.[0] ??
    Object.keys(commands)[0] ??
    ""
  )
}

/**
 * **Three tools in place of one per command**: search the commands, then run one
 * with `read` or `write`. A command keeps its CLI path and its arguments, and runs as its own tool
 * did. The catalogue stays discoverable; current permissions annotate availability and are checked before execution.
 * @experimental
 */
export const registerCommands = (
  server: McpServer,
  prefix: string,
  commands: Record<string, McpCommand>,
  errors?: AppErrors,
  /** Throws the refusal of a command left out because the lock or a level stops it, so the agent learns why. */
  withheld?: (command: string) => void,
  /** `AppIdentity.messenger`; left out, a catalogue with `messages` commands is taken for a messenger's. */
  isMessenger?: boolean,
  /** The server's tasks, kept across its instances; left out, no call answers with a task. */
  taskStore?: TaskStore,
) => {
  const byNormal = new Map(Object.keys(commands).map((command) => [normal(command), command]))
  const messenger = isMessenger ?? Object.keys(commands).some((command) => command.split(" ")[0] === "messages")
  const tasks = messenger ? '"unread", "send message", "chat members"' : '"list", "show", "change a setting"'
  const sample = messenger ? "messages list" : sampleOf(commands)
  const untrusted = messenger ? UNTRUSTED : UNTRUSTED_NEUTRAL

  server.registerTool(
    `${prefix}_tools_search`,
    {
      outputSchema: toStandardJsonSchema(v.looseObject({})),
      title: "Find a command",
      description:
        `Find the command for a task — ${tasks} — before calling ` +
        `${prefix}_read or ${prefix}_write with it. Up to ${MATCHES} matches, best first: each gives its command, ` +
        `what it does and whether it writes; the first ${FULL_MATCHES} also give their arguments. A command's exact ` +
        'name ranks it first. With no words, lists every command a line, by group; "api" lists the api commands.',
      inputSchema: toStandardJsonSchema(
        v.strictObject({
          query: v.optional(v.pipe(v.string(), v.description("words that describe the task"))),
          schema: v.optional(
            v.pipe(
              v.boolean(),
              v.description("with a command's exact name as query: also its answer's schema, as an agent reads it"),
            ),
          ),
        }),
      ),
      annotations: { ...READ, openWorldHint: false, idempotentHint: true },
    },
    async ({ query, schema }: { query?: string; schema?: boolean }) => {
      try {
        return answered(searchAnswer(commands, prefix, { query: query ?? "", schema: schema === true }))
      } catch (error) {
        return failed(error, errors)
      }
    },
  )

  // A CLI's own server runs in its own process: its environment names the agent that started it on stdio.
  const callers: CallerSource = {
    env: process.env,
    client: () => server.server.getClientVersion(),
    connectionId: randomUUID(),
  }
  const runner =
    (writing: boolean) =>
    async (
      { command: asked, arguments: given }: { command: string; arguments?: Record<string, unknown> },
      ctx: ServerContext,
    ) => {
      try {
        const command = byNormal.get(normal(asked))
        const one = command === undefined ? undefined : commands[command]
        if (command === undefined || !one) {
          withheld?.(normal(asked))
          const near = nearest(commands, asked)
          throw new CliError(
            "validation_error",
            `no command "${asked}" here${near.length ? ` — did you mean ${near.map((name) => `"${name}"`).join(", ")}?` : ""}; ${prefix}_tools_search finds one`,
          )
        }
        if (one.writes !== writing)
          throw new CliError(
            "validation_error",
            `"${command}" ${writing ? "only reads" : "writes"}: call it with ${prefix}_${writing ? "read" : "write"}`,
          )
        const args = writing ? agentArguments(given ?? {}) : (given ?? {})
        const caller = currentCaller() ?? callerOf(ctx, command.replace(/[ -]/g, "_"), callers)
        const offered = (named: string) => byNormal.has(normal(named))
        if (one.checked)
          return fitted(runnableOnly(await withCaller(caller, () => one.run(args, ctx)), offered), command, one, args)
        const parsed = v.safeParse(v.strictObject(one.input.entries), args)
        if (!parsed.success)
          throw new CliError("validation_error", `${command}: ${v.summarize(parsed.issues)}`, {
            arguments: toJsonSchema(one.input),
          })
        const input = parsed.output as Record<string, unknown>
        const finish = (result: CallToolResult) => fitted(runnableOnly(result, offered), command, one, input)
        const kind = one.long?.(input)
        if (kind && taskStore && asksForTasks(ctx)) {
          // Refused before the task exists: a task that only ever fails as busy is a worse answer.
          one.refuse?.(input)
          // The task outlives this request: only `tasks/cancel` stops it, never the request's own signal.
          return taskStore.start(ownerOf(ctx), async (signal, taskId) =>
            finish(
              await withCaller(caller, () =>
                one.run(input, withSignal(ctx, signal), {
                  background: true,
                  holding: (holds) => holds({ task: taskId }),
                }),
              ),
            ),
          ) as unknown as CallToolResult
        }
        if (kind === "indivisible") return await started(one, input, ctx, caller, finish, offered, taskStore)
        return finish(await withCaller(caller, () => one.run(input, ctx)))
      } catch (error) {
        return failed(error, errors)
      }
    }

  const call = v.strictObject({
    command: v.pipe(
      v.string(),
      v.minLength(1),
      v.description(`a command ${prefix}_tools_search returned: "${sample}"`),
    ),
    arguments: v.optional(v.pipe(v.record(v.string(), v.unknown()), v.description("that command's arguments"))),
  })
  server.registerTool(
    `${prefix}_read`,
    {
      outputSchema: listedAs(prefix, false),
      title: "Run a reading command",
      description: `Run one command that changes nothing at the service, with the arguments ${prefix}_tools_search showed: a read, or a change kept on this computer (a download, a tag, a note). ${untrusted}`,
      inputSchema: toStandardJsonSchema(call),
      annotations: READ,
    },
    runner(false),
  )
  if (Object.values(commands).some((one) => one.writes))
    server.registerTool(
      `${prefix}_write`,
      {
        outputSchema: listedAs(prefix, true),
        title: "Run a writing command",
        description: `Run one command that changes something — ${messenger ? "sends, edits, deletes, joins" : "creates, edits, deletes"} — with the arguments ${prefix}_tools_search showed. ${untrusted}`,
        inputSchema: toStandardJsonSchema(call),
        annotations: WRITE,
      },
      runner(true),
    )
}

/** The definitions no command answers — a picture for the model, the server's own status — as commands. */
export const surfaceCommands = (
  tools: Record<string, AnyTool>,
  registration: Registration,
): Record<string, McpCommand> => {
  const run = entryRunner(registration)
  return Object.fromEntries(
    Object.entries(tools).map(([key, definition]) => [
      commandOf(key, definition),
      {
        title: definition.title,
        description: definition.description,
        writes: definition.annotations.readOnlyHint !== true,
        input: inputOf(definition, syncAllowedFor(key, registration.defaults)),
        ...(definition.output ? { output: outputSchemaOf(definition) } : {}),
        checked: true,
        run: (args, ctx) => run(key, definition, args, ctx),
      } satisfies McpCommand,
    ]),
  )
}

/** The name of the entity a command declares: `message`, `message.hit`. */
export const answersOf = ({ entity, view }: CommandOutput): string => (view ? `${entity}.${view}` : entity)

/** The envelope a command answers with, from the entity it declares (`annotate(…, { output })`). */
export const outputOf = (output: CommandOutput): v.GenericSchema => entityAnswer(answersOf(output))

const entityAnswer = (name: string): v.GenericSchema =>
  answerSchema((ENTITIES[name as EntityName] as v.GenericSchema | undefined) ?? v.unknown())
