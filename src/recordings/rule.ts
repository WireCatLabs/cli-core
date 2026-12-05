import { isAbsolute } from "node:path"
import * as v from "valibot"
import { aiSettingOf } from "../models/ai.js"
import type { Profiles } from "../search/account-list.js"
import type { ActivityCreate } from "./destinations.js"

/**
 * The tools whose recordings a rule may take: calls (Beeline, Asterisk, Bitrix24), meetings (Zoom, Meet) and Telemost
 * by mail.
 */
export const RECORDING_SOURCES = ["beeline", "pbx", "b24", "zm", "gcal", "mail"] as const

/** The CRMs WireCat writes to with `activities create`; which kinds each takes, its installed CLI says. */
export const COMMENTING_CRMS = ["hubspot", "attio", "b24", "amo"] as const

/** @experimental */
export const DEFAULT_LIMITS = { recordings_per_run: 20, tokens_per_run: 60_000, tokens_per_day: 1_000_000 } as const

/** The highest value each limit takes. */
export const MOST_LIMITS = {
  recordings_per_run: 1_000,
  tokens_per_run: 100_000_000,
  tokens_per_day: 1_000_000_000,
} as const

export const OUTPUT_SHAPES = ["text", "note", "tasks"] as const

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"])

// A rule is exported and shared; a key in its address would travel with it.
const safeAddress = (text: string) => {
  const url = new URL(text)
  if (url.username || url.password || url.search) return false
  return url.protocol === "https:" || (url.protocol === "http:" && LOCAL.has(url.hostname))
}

const count = (max: number) => {
  const range = `is a whole number from 1 to ${max.toLocaleString("en-US")}`
  return v.pipe(v.number(range), v.integer(range), v.minValue(1, range), v.maxValue(max, range))
}
const profile = v.pipe(v.string(), v.regex(PROFILE, "is not a profile name"))
const stepRef = v.pipe(v.string(), v.regex(ID, "is not a step id"))

const MODEL = v.union(
  [
    v.picklist(["default", "agent"]),
    v.strictObject({
      provider: v.picklist(["openai", "anthropic", "ollama"]),
      base_url: v.optional(
        v.pipe(
          v.string(),
          v.url("is not a web address"),
          v.check(
            safeAddress,
            "is https, or http on this computer only, with no user, password or key in it; the key stays in the keyring",
          ),
        ),
      ),
      model: v.pipe(v.string(), v.minLength(1)),
    }),
  ],
  'is "default" (the shared AI model, or your agent while none is set), "agent", or a model with its provider, such as {"provider": "openai", "model": "<model id>"}',
)

const STEP = v.strictObject({
  id: v.pipe(v.string(), v.regex(ID, "is lower-case letters, digits and dashes, at most 32")),
  prompt: v.pipe(v.string(), v.minLength(1)),
  model: v.optional(MODEL, "default"),
  output: v.picklist(OUTPUT_SHAPES),
  provider_summary: v.optional(v.picklist(["use", "only"])),
  max_chars: v.optional(count(1_000_000)),
  /** With `model: "agent"`: the harness whose sessions may write the step, such as claude-code or codex. */
  agent: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9.-]{0,39}$/, "is an agent's name, such as claude-code"))),
})

const DESTINATION = v.variant("to", [
  v.strictObject({ to: v.literal("wirecat"), steps: v.optional(v.array(stepRef)) }),
  v.strictObject({
    to: v.literal("crm"),
    tool: v.string(),
    profile,
    on: v.optional(v.picklist(["contact", "contact+deal"]), "contact"),
    comment: v.optional(stepRef),
    tasks: v.optional(stepRef),
  }),
  v.strictObject({
    to: v.literal("notion"),
    profile,
    parent: v.optional(v.string()),
    into: v.optional(v.string()),
    steps: v.optional(v.array(stepRef)),
  }),
  v.strictObject({
    to: v.literal("folder"),
    path: v.string(),
    format: v.optional(v.picklist(["markdown", "obsidian"]), "markdown"),
    steps: v.optional(v.array(stepRef)),
  }),
])

/** The body of a recording rule as it is saved; the name is kept beside it. */
export const RULE_BODY = v.strictObject({
  sources: v.array(v.strictObject({ tool: v.string(), profile })),
  match: v.optional(
    v.strictObject({
      kind: v.optional(v.picklist(["call", "meeting", "any"])),
      direction: v.optional(v.picklist(["in", "out", "any"])),
      min_seconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
      outcome: v.optional(v.picklist(["answered", "busy", "no_answer", "voicemail"])),
      client: v.optional(
        v.strictObject({
          has_phone: v.optional(v.boolean()),
          tags: v.optional(v.array(v.string())),
          deal_stage: v.optional(v.string()),
        }),
      ),
      participants: v.optional(v.array(v.string())),
      title_contains: v.optional(v.string()),
    }),
    {},
  ),
  trigger: v.optional(
    v.strictObject({
      on: v.picklist(["new", "schedule", "manual"]),
      at: v.optional(v.pipe(v.string(), v.regex(CLOCK, "is a time of day, HH:MM"))),
    }),
    { on: "new" },
  ),
  transcribe: v.optional(
    v.strictObject({
      when_missing: v.optional(v.boolean(), true),
      wait_hours: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(24 * 14)), 24),
    }),
    { when_missing: true, wait_hours: 24 },
  ),
  steps: v.array(STEP),
  deliver: v.optional(v.array(DESTINATION), [{ to: "wirecat" }]),
  limits: v.optional(
    v.strictObject({
      recordings_per_run: v.optional(count(MOST_LIMITS.recordings_per_run), DEFAULT_LIMITS.recordings_per_run),
      tokens_per_run: v.optional(count(MOST_LIMITS.tokens_per_run), DEFAULT_LIMITS.tokens_per_run),
      tokens_per_day: v.optional(count(MOST_LIMITS.tokens_per_day), DEFAULT_LIMITS.tokens_per_day),
    }),
    { ...DEFAULT_LIMITS },
  ),
  ask_first: v.optional(v.boolean(), false),
  language: v.optional(v.pipe(v.string(), v.regex(/^(call|[a-z]{2})$/, "is call or a language code, such as en"))),
})

export type RuleBody = v.InferOutput<typeof RULE_BODY>
export type RuleStep = RuleBody["steps"][number]
export type RuleDestination = RuleBody["deliver"][number]

/** What the run log calls a destination; it does not change when the rule's other destinations do. */
export const destinationName = (destination: RuleDestination): string => {
  if (destination.to === "wirecat") return "wirecat"
  if (destination.to === "folder") return `folder:${destination.path}`
  if (destination.to === "notion")
    return `notion/${destination.profile}:${destination.parent ?? destination.into ?? ""}`
  return `${destination.tool}/${destination.profile}`
}

/** One reason a rule cannot be saved: where in the rule, what is wrong, and what to change. */
export interface RuleProblem {
  at: string
  reason: string
  message: string
  fix: string
}

export const isRuleName = (name: string) => NAME.test(name)

/** A rule's name as the owner types it in a shell: quoted when it has a space. */
export const ruleArgument = (name: string) => (/^[\w.-]+$/.test(name) ? name : `"${name}"`)

/**
 * The command that raises one of a rule's limits: what a limit error tells the owner to run. Built here, so the
 * error and the command's flags cannot drift apart; wcat's tests run it.
 * @experimental
 */
export const raiseLimitCommand = (
  command: string,
  rule: string,
  field: keyof typeof DEFAULT_LIMITS,
  value: number,
): string => `${command} recordings rules update ${ruleArgument(rule)} --field ${field}=${value}`

/** The shape alone: a missing or unknown field, a wrong value. Fills the defaults. */
export const parseRuleBody = (input: unknown, command: string): { body: RuleBody } | { problems: RuleProblem[] } => {
  const parsed = v.safeParse(RULE_BODY, input)
  if (parsed.success) return { body: parsed.output }
  return {
    problems: parsed.issues.map((issue) => {
      const at = v.getDotPath(issue) ?? "(the rule)"
      const unknown = issue.kind === "schema" && issue.type === "strict_object" && issue.expected === "never"
      // The caller prints `at` before the message, so the message never repeats it.
      return {
        at,
        reason: "recordings.rule-invalid",
        message: unknown
          ? "is not a field of a rule"
          : // Text is never repeated: an address may hold a password.
            typeof issue.input === "number"
            ? `${issue.message}; got ${issue.input}`
            : issue.message,
        fix: unknown
          ? `remove it; ${command} recordings rules export <rule> shows a valid rule`
          : "correct the value; the fields are listed in the rule's documentation",
      }
    }),
  }
}

export interface RuleContext {
  /** The program the owner runs, to name the command that fixes a problem. */
  command: string
  /** Every tool's profiles this store has seen, from `store.accounts.profiles()`. */
  profiles: Profiles
  /** Whether a prompt by this name exists, built in or the owner's own. */
  hasPrompt: (name: string) => boolean
  /** What the installed CLI's `activities create` takes, as `activityCreateOf` read it; `undefined` when unknown. */
  activityCreate?: (tool: string) => ActivityCreate | undefined
}

const profileProblem = (at: string, tool: string, name: string, profiles: Profiles): RuleProblem | undefined => {
  const known = Object.keys(profiles[tool] ?? {}).sort()
  if (known.includes(name)) return undefined
  return {
    at,
    reason: "recordings.source-unknown",
    message:
      known.length > 0
        ? `${tool} has no profile "${name}"; its profiles are ${known.join(", ")}`
        : `${tool} has no profile in WireCat yet`,
    fix:
      known.length > 0
        ? `name one of them, or sign it in first: ${tool} ${name} session start`
        : `sign it in first: ${tool} ${name} session start`,
  }
}

/** What the shape cannot say: sources and profiles that exist, prompts, step references, places to write. */
export const ruleProblems = (body: RuleBody, context: RuleContext): RuleProblem[] => {
  const problems: RuleProblem[] = []
  const add = (at: string, reason: string, message: string, fix: string): void => {
    problems.push({ at, reason, message, fix })
  }
  if (body.sources.length === 0)
    add(
      "sources",
      "recordings.no-sources",
      "the rule names no source, so it would never take a recording",
      `add one, such as {"tool": "beeline", "profile": "work"}; the tools are ${RECORDING_SOURCES.join(", ")}`,
    )
  for (const [index, source] of body.sources.entries()) {
    const at = `sources.${index}`
    if (!(RECORDING_SOURCES as readonly string[]).includes(source.tool)) {
      add(
        at,
        "recordings.source-unknown",
        `${source.tool} is not a tool that records calls or meetings`,
        `use one of ${RECORDING_SOURCES.join(", ")}`,
      )
      continue
    }
    const problem = profileProblem(at, source.tool, source.profile, context.profiles)
    if (problem) problems.push(problem)
  }
  if (body.steps.length === 0)
    add(
      "steps",
      "recordings.rule-invalid",
      "the rule has no step, so it would make nothing",
      'add one, such as {"id": "summary", "prompt": "call-summary", "output": "note"}',
    )
  const steps = new Map<string, RuleStep>()
  body.steps.forEach((step, index) => {
    const at = `steps.${index}`
    if (steps.has(step.id))
      add(`${at}.id`, "recordings.rule-invalid", `two steps are called ${step.id}`, "give each step its own id")
    steps.set(step.id, step)
    if (!context.hasPrompt(step.prompt))
      add(
        `${at}.prompt`,
        "recordings.prompt-unknown",
        `there is no prompt "${step.prompt}"`,
        `see the prompts with: ${context.command} templates list channel:ai; make one with: ${context.command} templates create prompt/${step.prompt} --file <file>`,
      )
    if (typeof step.model === "object")
      try {
        aiSettingOf({ provider: step.model.provider, model: step.model.model, baseUrl: step.model.base_url })
      } catch (error) {
        add(
          `${at}.model`,
          "recordings.rule-invalid",
          (error as Error).message,
          "correct the step's model, or use the shared one: default",
        )
      }
    if (step.agent !== undefined && step.model !== "agent")
      add(
        `${at}.agent`,
        "recordings.rule-invalid",
        `"agent" names who writes a step, and this step's model is not "agent"`,
        'remove "agent", or set "model": "agent"',
      )
    if (step.provider_summary && step.output === "tasks")
      add(
        `${at}.provider_summary`,
        "recordings.rule-invalid",
        "a provider's summary is text, so it cannot fill a tasks step",
        "remove provider_summary, or set output to note or text",
      )
  })
  const known = (at: string, id: string | undefined, shapes?: readonly string[]) => {
    if (id === undefined) return
    const step = steps.get(id)
    if (!step)
      return add(
        at,
        "recordings.rule-invalid",
        `no step is called ${id}`,
        `name one of ${[...steps.keys()].join(", ") || "the steps"}`,
      )
    if (shapes && !shapes.includes(step.output))
      add(
        at,
        "recordings.rule-invalid",
        `step ${id} makes ${step.output}, and this place takes ${shapes.join(" or ")}`,
        `point it at a step whose output is ${shapes.join(" or ")}`,
      )
  }
  const checkDestination = (destination: RuleDestination, index: number): void => {
    const at = `deliver.${index}`
    if (destination.to === "crm") {
      if (!(COMMENTING_CRMS as readonly string[]).includes(destination.tool)) {
        add(
          `${at}.tool`,
          "recordings.destination-unsupported",
          `${destination.tool} is not a CRM WireCat writes to`,
          `use ${COMMENTING_CRMS.join(" or ")}`,
        )
        return
      }
      const problem = profileProblem(`${at}.profile`, destination.tool, destination.profile, context.profiles)
      if (problem) problems.push(problem)
      if (destination.comment === undefined && destination.tasks === undefined)
        add(at, "recordings.rule-invalid", "the CRM gets neither a comment nor tasks", "set comment, tasks or both")
      known(`${at}.comment`, destination.comment, ["note", "text"])
      known(`${at}.tasks`, destination.tasks, ["tasks"])
      const takes = context.activityCreate?.(destination.tool)
      for (const [field, kind] of [
        ["comment", "comment"],
        ["tasks", "task"],
      ] as const)
        if (takes && destination[field] !== undefined && !takes.kinds.includes(kind))
          add(
            `${at}.${field}`,
            "recordings.destination-unsupported",
            `the installed ${destination.tool} cannot create a ${kind}: its activities create takes ` +
              `${takes.kinds.join(" or ") || "nothing"}, so every ${kind} would fail when it is sent`,
            `remove ${field} from this place, or install a version of ${destination.tool} whose ` +
              `activities create --help lists ${kind}`,
          )
      if (takes?.kinds.includes("comment") && destination.comment !== undefined && !takes.textFile)
        add(
          `${at}.comment`,
          "recordings.destination-unsupported",
          `the installed ${destination.tool} cannot read a comment from stdin, and WireCat does not put the text on ` +
            "the command line, where other programs on this computer see it; every comment would fail when it is sent",
          `${destination.tool} upgrade`,
        )
      return
    }
    for (const [place, id] of (destination.steps ?? []).entries()) known(`${at}.steps.${place}`, id)
    if (destination.to === "notion") {
      const problem = profileProblem(`${at}.profile`, "notion", destination.profile, context.profiles)
      if (problem) problems.push(problem)
      if ((destination.parent === undefined) === (destination.into === undefined))
        add(
          at,
          "recordings.rule-invalid",
          "a Notion page goes under one page (parent) or into one database (into)",
          "set exactly one of parent and into",
        )
    }
    if (destination.to === "folder" && !isAbsolute(destination.path))
      add(
        `${at}.path`,
        "recordings.rule-invalid",
        `${destination.path} is not a full path`,
        "write the folder from the root, such as /home/me/Notes/Calls",
      )
  }
  for (const [index, destination] of body.deliver.entries()) checkDestination(destination, index)
  if (body.trigger.on === "schedule" && body.trigger.at === undefined)
    add("trigger.at", "recordings.rule-invalid", "a scheduled rule needs its time", 'add "at": "19:00"')
  return problems
}
