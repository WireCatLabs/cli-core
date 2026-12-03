import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { type QueryRegistry, queryFieldsOf } from "@wirecat/cli-base/query"
import { Command, Option } from "commander"
import * as v from "valibot"
import { environmentOf } from "../cli/context.js"
import { grantsAuthority, LOCAL_READ, LOCAL_WRITE, ownerOnlyOption, writesNewFileOnlyWith } from "../cli/effects.js"
import { type Body, itemOf, listOf } from "../cli/envelope.js"
import { type QueryWords, queryTerms, withQuery } from "../cli/list-query.js"
import { recordingRule } from "../entities/index.js"
import type { AppIdentity } from "../ports/app.js"
import { agentOf } from "../runs/run-context.js"
import { storePath } from "../store/path.js"
import type { StoredRecordingRule } from "../store/sqlite/recording-rules.js"
import { type MessageStore, openStore } from "../store/store.js"
import { refuseBadPrompt } from "./prompt-templates.js"
import { builtInPrompt, isPromptName, PROMPT_CHANNEL, promptExists, promptKey } from "./prompts.js"
import { isRuleName, parseRuleBody, type RuleBody, type RuleProblem, ruleArgument, ruleProblems } from "./rule.js"

/** @experimental */
export interface RecordingsOptions {
  env: () => NodeJS.ProcessEnv
  output: (answer: Body, command: Command) => void
  diagnostic: (line: string) => void
}

const EXPORT_FORMAT = "wirecat-recording-rule/1"

const withStore = async <T>(
  env: NodeJS.ProcessEnv,
  work: (store: MessageStore) => T | Promise<T>,
  { readOnly = false } = {},
) => {
  const store = await openStore({ env, ...(readOnly && existsSync(storePath(env)) ? { readOnly } : {}) })
  try {
    return await work(store)
  } finally {
    await store.close()
  }
}

const refuseAgent = (command: Command, env: NodeJS.ProcessEnv) => {
  // A rule decides where the owner's calls go and what is spent on them; an agent may read rules, never change them.
  if (environmentOf(command).agent || agentOf(env))
    throw new CliError(
      "permission_error",
      "only the owner creates, changes, imports or deletes a recording rule, not an agent; ask the owner to run this command in a terminal or in WireCat Desktop",
      { reason: "recordings.owner-only" },
    )
}

const quoted = ruleArgument

const ruleOf = (store: MessageStore, ref: string, app: AppIdentity): StoredRecordingRule => {
  const rule = store.recordingRules.get(ref) ?? (/^\d+$/.test(ref) ? store.recordingRules.get(Number(ref)) : undefined)
  if (rule) return rule
  const names = store.recordingRules.list().map((one) => quoted(one.name))
  throw new CliError(
    "not_found",
    names.length > 0
      ? `there is no recording rule ${quoted(ref)}; the rules are ${names.join(", ")}`
      : `there is no recording rule yet; make one with: ${app.command} recordings rules create <name> --file <rule.json>`,
    { reason: "recordings.rule-not-found" },
  )
}

/** A file's text; one that cannot be read is the caller's mistake, named with the file, never a crash. */
export const readGiven = (file: string, param = "--file"): string => {
  try {
    return readFileSync(file === "-" ? 0 : file, "utf8")
  } catch (error) {
    throw new CliError(
      "validation_error",
      `cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}; check the path and run the command again`,
      { reason: "recordings.file-unreadable", param },
    )
  }
}

const readJson = (file: string, param = "--file"): unknown => {
  const text = readGiven(file, param)
  try {
    return JSON.parse(text) as unknown
  } catch {
    // The parser's message quotes the file, which may come from someone else.
    throw new CliError("validation_error", `${file} is not valid JSON; check it with a JSON validator`, {
      reason: "recordings.rule-invalid",
      param,
    })
  }
}

const refuseName = (name: string) => {
  if (!isRuleName(name))
    throw new CliError(
      "validation_error",
      `"${name}" is not a rule name; use up to 64 letters, digits, spaces, dots, dashes and underscores, starting with a letter or digit`,
      { reason: "recordings.rule-invalid", param: "name" },
    )
}

/** Every problem at once, each with where it is and what to change, and the command to run once they are fixed. */
const refuseProblems = (name: string, problems: RuleProblem[], retry: string) => {
  if (problems.length === 0) return
  const lines = problems.map((problem) => `- ${problem.at}: ${problem.message}. Fix: ${problem.fix}`)
  throw new CliError(
    "validation_error",
    `rule ${quoted(name)} was not saved: ${problems.length === 1 ? "one problem" : `${problems.length} problems`}\n${lines.join("\n")}\nNothing changed. Once fixed, run: ${retry}`,
    {
      reason: problems.every((one) => one.reason === problems[0]?.reason)
        ? (problems[0]?.reason ?? "recordings.rule-invalid")
        : "recordings.rule-invalid",
      rule: name,
      problems,
      fix: retry,
    },
  )
}

const checked = async (
  store: MessageStore,
  name: string,
  input: unknown,
  retry: string,
  command: string,
  arriving: readonly string[] = [],
): Promise<RuleBody> => {
  const parsed = parseRuleBody(input, command)
  if ("problems" in parsed) refuseProblems(name, parsed.problems, retry)
  const body = (parsed as { body: RuleBody }).body
  const exists = promptExists(store.templates)
  refuseProblems(
    name,
    ruleProblems(body, {
      command,
      profiles: await store.accounts.profiles(),
      hasPrompt: (prompt) => exists(prompt) || arriving.includes(prompt),
    }),
    retry,
  )
  return body
}

const shown = (rule: StoredRecordingRule) => ({
  id: rule.id,
  name: rule.name,
  enabled: rule.enabled,
  sources: ((rule.body.sources ?? []) as { tool: string; profile: string }[]).map(
    (one) => `${one.tool}/${one.profile}`,
  ),
  steps: ((rule.body.steps ?? []) as { id: string }[]).map((one) => one.id),
  deliver: ((rule.body.deliver ?? []) as { to: string }[]).map((one) => one.to),
  limits: rule.body.limits,
  created_at: new Date(rule.createdAt).toISOString(),
  updated_at: new Date(rule.updatedAt).toISOString(),
  updated_by: rule.updatedBy,
})

/** What `update --field` sets: the limits, and whether deliveries wait for the owner. */
const FIELDS = ["tokens_per_day", "tokens_per_run", "recordings_per_run", "ask_first"] as const
type Field = (typeof FIELDS)[number]

const fieldOf = (text: string, previous: [Field, number | boolean][] = []): [Field, number | boolean][] => {
  const [key = "", value = ""] = text.split("=", 2)
  if (!(FIELDS as readonly string[]).includes(key))
    throw new CliError("validation_error", `--field ${text}: the fields are ${FIELDS.join(", ")}, as key=value`, {
      reason: "recordings.rule-invalid",
      param: "--field",
    })
  if (key === "ask_first") {
    if (value !== "true" && value !== "false")
      throw new CliError("validation_error", "--field ask_first is true or false", {
        reason: "recordings.rule-invalid",
        param: "--field",
      })
    return [...previous, [key, value === "true"]]
  }
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1)
    throw new CliError("validation_error", `--field ${key} is a whole number above 0, such as ${key}=1000000`, {
      reason: "recordings.rule-invalid",
      param: "--field",
    })
  return [...previous, [key as Field, number]]
}

const RULES_QUERY: QueryRegistry = {
  entity: "recording_rule",
  backend: "native",
  fields: queryFieldsOf(recordingRule, {
    native: ["name", "enabled"],
    exclude: ["id", "sources", "steps", "deliver", "limits", "created_at", "updated_at", "updated_by"],
    examples: { name: 'name:"sales calls"', enabled: "enabled:true" },
  }).map((field) => ({
    ...field,
    operators: field.operators.filter((operator) => operator === "term" || operator === "phrase"),
  })),
}

const STATUSES = ["enabled", "disabled"] as const

/** The owner's own prompts a rule uses, every language, so an exported rule works on another computer. */
const ownPrompts = (store: MessageStore, body: Record<string, unknown>) => {
  const names = [...new Set(((body.steps ?? []) as { prompt: string }[]).map((step) => step.prompt))]
  const rows = store.templates.list()
  return Object.fromEntries(
    names
      .filter((name) => !builtInPrompt(promptKey(name)))
      .map((name) => [
        name,
        Object.fromEntries(
          rows
            .filter((row) => row.key === promptKey(name) && row.channel === PROMPT_CHANNEL)
            .map((row) => [row.language, row.body]),
        ),
      ]),
  )
}

const PROMPT_FILE = v.record(v.string(), v.record(v.pipe(v.string(), v.regex(/^[a-z]{2}$/)), v.string()))

/** The prompts a rule file carries: only the owner's own, only those its steps use, each language a two-letter code. */
const importedPrompts = (input: unknown, rule: unknown, file: string, app: AppIdentity) => {
  const parsed = v.safeParse(PROMPT_FILE, input ?? {})
  if (!parsed.success)
    throw new CliError(
      "validation_error",
      `${file}: "prompts" is not {"<name>": {"<language>": "<text>"}}, languages as two letters; write the file again with: ${app.command} recordings rules export <rule> --output <file>`,
      { reason: "recordings.rule-invalid", param: "file" },
    )
  const used = new Set(
    ((rule as { steps?: { prompt?: unknown }[] } | undefined)?.steps ?? []).map((step) => String(step.prompt)),
  )
  for (const name of Object.keys(parsed.output)) {
    if (!isPromptName(promptKey(name)))
      throw new CliError(
        "validation_error",
        `${file} carries a prompt with a bad name, ${name}; a name is lower-case letters, digits and dashes. Rename it in the file and its steps`,
        { reason: "template.prompt-name" },
      )
    if (builtInPrompt(promptKey(name)))
      throw new CliError(
        "validation_error",
        `${file} carries its own text for the built-in prompt ${name}, which would change it for every rule here. Rename it in the file and its steps, such as ${name}-imported`,
        { reason: "template.built-in" },
      )
  }
  return Object.fromEntries(Object.entries(parsed.output).filter(([name]) => used.has(name)))
}

/**
 * `recordings`: what WireCat makes of recorded calls and meetings, starting with the owner's rules
 * (`recordings rules`).
 */
export const recordingsCommand = (app: AppIdentity, options: RecordingsOptions): Command => {
  const recordings = annotate(new Command("recordings"), { effects: LOCAL_READ })
    .summary("what WireCat makes of recorded calls and meetings: rules and prompts")
    .description(
      "what WireCat makes of recorded calls and meetings: the rules that pick recordings, the prompts and models that process them, and where the results go",
    )
  const rules = annotate(recordings.command("rules"), { effects: LOCAL_READ })
    .summary("your rules for recordings: which ones, which steps, where the results go")
    .description(
      "your rules for recordings: which sources and recordings, the steps with their prompts and models, where the results go, and the limits",
    )

  withQuery(
    annotate(rules.command("list"), {
      effects: LOCAL_READ,
      examples: [`${app.command} recordings rules list`, `${app.command} recordings rules list enabled:true`],
    }),
    RULES_QUERY,
  )
    .summary("every rule, with its sources, steps, destinations and limits")
    .description("every recording rule, oldest first, with its sources, steps, destinations and limits")
    .action(async function (this: Command, words: QueryWords) {
      const terms = queryTerms(words, RULES_QUERY, "recordings rules list")
      const all = await withStore(options.env(), (store) => store.recordingRules.list().map(shown), {
        readOnly: true,
      })
      const items = all.filter((rule) =>
        [...terms].every(
          ([field, value]) => String(rule[field as keyof typeof rule]).toLowerCase() === value.toLowerCase(),
        ),
      )
      options.output(listOf("recordings rules list", { items, limit: items.length, has_more: false }), this)
    })

  annotate(rules.command("show"), {
    effects: LOCAL_READ,
    examples: [`${app.command} recordings rules show "sales calls"`],
  })
    .summary("one rule in full, with the defaults it gets")
    .description("one rule in full, as it runs: every field, the defaults filled in")
    .argument("<rule>", "the rule's name or id")
    .action(async function (this: Command, ref: string) {
      const item = await withStore(
        options.env(),
        (store) => {
          const rule = ruleOf(store, ref, app)
          return { ...shown(rule), body: rule.body }
        },
        { readOnly: true },
      )
      options.output(itemOf(item), this)
    })

  grantsAuthority(
    annotate(rules.command("create"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} recordings rules create "sales calls" --file sales-calls.json`],
    }),
  )
    .summary("save a new rule from a JSON file; checked first, owner only")
    .description(
      "save a new rule from a JSON file; every source, profile, prompt and step is checked first, and a failed check saves nothing and lists each problem with its fix. Owner only",
    )
    .argument("<name>", "the rule's name")
    .requiredOption("--file <file>", "the rule as JSON; - reads stdin")
    .addOption(
      new Option("--status <state>", "enabled (the default) or disabled, to save it switched off").choices(STATUSES),
    )
    .action(async function (this: Command, name: string, given: { file: string; status?: (typeof STATUSES)[number] }) {
      const env = options.env()
      refuseAgent(this, env)
      refuseName(name)
      const input = readJson(given.file)
      const retry = `${app.command} recordings rules create ${quoted(name)} --file ${given.file}${given.status ? ` --status ${given.status}` : ""}`
      const rule = await withStore(env, async (store) => {
        if (store.recordingRules.get(name))
          throw new CliError(
            "conflict",
            `rule ${quoted(name)} exists already; change it with: ${app.command} recordings rules update ${quoted(name)} --file ${given.file}`,
            { reason: "recordings.rule-exists", rule: name },
          )
        const body = await checked(store, name, input, retry, app.command)
        return store.recordingRules.create({ name, body, enabled: given.status !== "disabled" }, app.command)
      })
      options.diagnostic(
        `saved rule ${quoted(name)}${rule.enabled ? "" : ", switched off"}; it runs once recordings processing is switched on`,
      )
      options.output(itemOf({ ...shown(rule), created: true }), this)
    })

  grantsAuthority(
    annotate(rules.command("update"), {
      effects: LOCAL_WRITE,
      examples: [
        `${app.command} recordings rules update "sales calls" --field tokens_per_day=2000000`,
        `${app.command} recordings rules update "sales calls" --file sales-calls.json`,
        `${app.command} recordings rules update "sales calls" --status disabled`,
      ],
    }),
  )
    .summary("change a rule: its file, name, limits, or on and off; owner only")
    .description(
      "change a rule: the whole rule from a file, its name, a limit or ask_first with --field, or switch it on or off; checked as create checks it. Owner only",
    )
    .argument("<rule>", "the rule's name or id")
    .option("--file <file>", "the whole rule as JSON; - reads stdin")
    .option("--name <name>", "a new name")
    .addOption(
      new Option(
        "--field <key=value>",
        `set one field, repeat for more: ${FIELDS.join(", ")} (defaults 1000000, 60000, 20, false)`,
      ).argParser(fieldOf),
    )
    .addOption(
      new Option("--status <state>", "enabled or disabled; a disabled rule is kept and not run").choices(STATUSES),
    )
    .action(async function (
      this: Command,
      ref: string,
      given: { file?: string; name?: string; field?: [Field, number | boolean][]; status?: (typeof STATUSES)[number] },
    ) {
      const env = options.env()
      refuseAgent(this, env)
      if (given.name !== undefined) refuseName(given.name)
      const input = given.file === undefined ? undefined : readJson(given.file)
      const rule = await withStore(env, async (store) => {
        const old = ruleOf(store, ref, app)
        const name = given.name ?? old.name
        if (given.name !== undefined && given.name !== old.name && store.recordingRules.get(given.name))
          throw new CliError(
            "conflict",
            `a rule called ${quoted(given.name)} exists already; choose another name: ${app.command} recordings rules update ${quoted(old.name)} --name <new name>`,
            {
              reason: "recordings.rule-exists",
              rule: given.name,
            },
          )
        const base = (input ?? old.body) as Record<string, unknown>
        const fields = Object.fromEntries(given.field ?? [])
        const { ask_first: askFirst, ...limited } = fields
        const limits = { ...(base.limits as Record<string, unknown> | undefined), ...limited }
        const retry = [
          `${app.command} recordings rules update ${quoted(old.name)}`,
          ...(given.file ? [`--file ${given.file}`] : []),
          ...(given.name ? [`--name ${quoted(given.name)}`] : []),
          ...(given.field ?? []).map(([key, value]) => `--field ${key}=${value}`),
          ...(given.status ? [`--status ${given.status}`] : []),
        ].join(" ")
        // Renaming or switching off must work on a rule whose profile was since removed, so the owner can stop it.
        const body =
          input === undefined && given.field === undefined && given.status !== "enabled"
            ? (old.body as RuleBody)
            : await checked(
                store,
                name,
                { ...base, limits, ...(askFirst === undefined ? {} : { ask_first: askFirst }) },
                retry,
                app.command,
              )
        return store.recordingRules.update(
          old.id,
          {
            name,
            body,
            ...(given.status === undefined ? {} : { enabled: given.status === "enabled" }),
          },
          app.command,
        ) as StoredRecordingRule
      })
      options.diagnostic(`saved rule ${quoted(rule.name)}`)
      options.output(itemOf({ ...shown(rule), updated: true }), this)
    })

  grantsAuthority(
    annotate(rules.command("delete"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} recordings rules delete "sales calls"`],
    }),
  )
    .summary("remove a rule and its run log; what it already wrote elsewhere stays; owner only")
    .description(
      "remove a rule and its run log. Notes, comments and files it already wrote stay where they are. Owner only",
    )
    .argument("<rule>", "the rule's name or id")
    .action(async function (this: Command, ref: string) {
      const env = options.env()
      refuseAgent(this, env)
      const removed = await withStore(env, (store) => {
        const rule = ruleOf(store, ref, app)
        store.recordingRules.remove(rule.id)
        return rule
      })
      options.diagnostic(`removed rule ${quoted(removed.name)}`)
      options.output(itemOf({ id: removed.id, name: removed.name, deleted: true }), this)
    })

  const exporting = annotate(rules.command("export"), {
    effects: LOCAL_WRITE,
    examples: [`${app.command} recordings rules export "sales calls" --output sales-calls.wirecat.json`],
  })
  exporting
    .summary("a rule as a file, with your own prompts it uses; never keys")
    .description(
      "a rule as a file, with the text of your own prompts it uses, to import on another computer; it carries no key and no recording",
    )
    .argument("<rule>", "the rule's name or id")
    .addOption(ownerOnlyOption("--output <file>", "write it to this new file instead of printing it"))
  writesNewFileOnlyWith(exporting, "output").action(async function (
    this: Command,
    ref: string,
    given: { output?: string },
  ) {
    const document = await withStore(
      options.env(),
      (store) => {
        const rule = ruleOf(store, ref, app)
        return { format: EXPORT_FORMAT, name: rule.name, rule: rule.body, prompts: ownPrompts(store, rule.body) }
      },
      { readOnly: true },
    )
    if (given.output !== undefined) {
      const path = resolve(given.output)
      try {
        writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx", mode: 0o600 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new CliError(
            "validation_error",
            `${path} exists; an export never replaces a file. Name a new one: ${app.command} recordings rules export ${quoted(document.name)} --output <new file>`,
            { reason: "recordings.file-exists", param: "--output" },
          )
        throw error
      }
      options.diagnostic(`wrote rule ${quoted(document.name)} to ${path}`)
    }
    options.output(
      itemOf(given.output === undefined ? document : { name: document.name, file: resolve(given.output) }),
      this,
    )
  })

  grantsAuthority(
    annotate(rules.command("import"), {
      effects: LOCAL_WRITE,
      examples: [
        `${app.command} recordings rules import sales-calls.wirecat.json`,
        `${app.command} recordings rules import sales-calls.wirecat.json --name "sales calls 2"`,
      ],
    }),
  )
    .summary("add a rule from an exported file, switched off; owner only")
    .description(
      "add a rule from a file `export` wrote, with its prompts; it lands switched off. Every source and profile is checked against this computer. Owner only",
    )
    .argument("<file>", "the exported rule; - reads stdin")
    .option("--name <name>", "save it under this name; needed when the name is taken")
    .action(async function (this: Command, file: string, given: { name?: string }) {
      const env = options.env()
      refuseAgent(this, env)
      const document = readJson(file) as { format?: unknown; name?: unknown; rule?: unknown; prompts?: unknown }
      if (document?.format !== EXPORT_FORMAT || typeof document.name !== "string")
        throw new CliError(
          "validation_error",
          `${file} is not a rule file; write one with: ${app.command} recordings rules export <rule> --output <file>`,
          { reason: "recordings.rule-invalid", param: "file" },
        )
      const name = given.name ?? document.name
      refuseName(name)
      const prompts = importedPrompts(document.prompts, document.rule, file, app)
      for (const [prompt, bodies] of Object.entries(prompts))
        for (const body of Object.values(bodies)) await refuseBadPrompt(promptKey(prompt), body, file)
      const retry = `${app.command} recordings rules import ${file}${given.name ? ` --name ${quoted(given.name)}` : ""}`
      const rule = await withStore(env, async (store) => {
        if (store.recordingRules.get(name))
          throw new CliError(
            "conflict",
            `rule ${quoted(name)} exists already; import it under another name: ${app.command} recordings rules import ${file} --name "${name} 2"`,
            { reason: "recordings.rule-exists", rule: name },
          )
        const saved = store.templates.list().filter((one) => one.channel === PROMPT_CHANNEL)
        const clashes = Object.entries(prompts).flatMap(([prompt, bodies]) => {
          const mine = saved.filter((one) => one.key === promptKey(prompt))
          const same =
            mine.length === Object.keys(bodies).length && mine.every((one) => bodies[one.language] === one.body)
          return mine.length > 0 && !same ? [{ key: promptKey(prompt), language: mine[0]?.language ?? "en" }] : []
        })
        if (clashes.length > 0)
          throw new CliError(
            "conflict",
            `rule ${quoted(name)} was not imported: your prompt ${clashes.map((one) => one.key).join(", ")} has other text than the file's. Rename the prompt in ${file} (its "prompts" and the steps' "prompt"), or make yours the same with: ${app.command} templates edit ${clashes[0]?.key} --locale ${clashes[0]?.language} --file <file>`,
            { reason: "recordings.prompt-conflict", rule: name, prompts: clashes.map((one) => one.key) },
          )
        const body = await checked(store, name, document.rule, retry, app.command, Object.keys(prompts))
        for (const [prompt, bodies] of Object.entries(prompts))
          for (const [language, body] of Object.entries(bodies))
            if (!store.templates.get({ key: promptKey(prompt), channel: PROMPT_CHANNEL, language }))
              store.templates.save({ key: promptKey(prompt), channel: PROMPT_CHANNEL, language }, body, app.command)
        return store.recordingRules.create({ name, body, enabled: false }, app.command)
      })
      options.diagnostic(
        `imported rule ${quoted(name)}, switched off; switch it on with: ${app.command} recordings rules update ${quoted(name)} --status enabled`,
      )
      options.output(itemOf({ ...shown(rule), created: true }), this)
    })

  return recordings
}
