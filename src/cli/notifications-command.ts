import { existsSync, readFileSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { type Predicate, type QueryRegistry, queryError, queryFieldsOf } from "@wirecat/cli-base/query"
import { Command, Option } from "commander"
import { notification as notificationEntity, notificationRule } from "../entities/notification.js"
import {
  DEFAULT_DEDUPE,
  matches,
  type NotificationRule,
  type RuleBody,
  ruleProblems,
  rulesInForce,
  SHIPPED_RULES,
} from "../notifications/rules.js"
import type { AppIdentity } from "../ports/app.js"
import { agentOf } from "../runs/run-context.js"
import type { MessageStore } from "../store/message-store.js"
import { storePath } from "../store/path.js"
import { openStore, type StoredNotification } from "../store/store.js"
import { SYSTEM_EVENT_LEVELS, systemEventType } from "../system-events/types.js"
import { environmentOf, outputFor } from "./context.js"
import { grantsAuthority, LOCAL_READ, LOCAL_WRITE, ownerOnlyOption } from "./effects.js"
import { itemOf, listOf, renderAnswer } from "./envelope.js"
import { LIST_QUERY_GUIDE, type QueryWords, typedQuery, withQuery } from "./list-query.js"
import { positiveCount } from "./paging.js"
import { lineOf } from "./steps.js"
import { systemEventMatch, valuesByField } from "./system-events-query.js"
import { upkeepCommand } from "./upkeep.js"

const FIELDS = ["level", "tool", "rule", "read"] as const

export const NOTIFICATIONS_QUERY: QueryRegistry = {
  entity: "notification",
  backend: "native",
  fields: queryFieldsOf(notificationEntity, {
    native: [...FIELDS],
    examples: { level: "level:error", tool: "tool:tg", rule: "rule:sign-in", read: "read:false" },
  }).map((field) => (field.native ? { ...field, operators: field.operators.filter((one) => one === "term") } : field)),
}

const RULE_FIELDS = ["name", "enabled", "shipped"] as const

const RULES_QUERY: QueryRegistry = {
  entity: "notification_rule",
  backend: "native",
  fields: queryFieldsOf(notificationRule, {
    native: [...RULE_FIELDS],
    examples: { name: "name:sign-in", enabled: "enabled:false", shipped: "shipped:true" },
  }).map((field) => (field.native ? { ...field, operators: field.operators.filter((one) => one === "term") } : field)),
}

const STATUSES = ["enabled", "disabled"] as const
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())

const shown = (one: StoredNotification) => ({
  id: one.id,
  rule: one.rule,
  event_seq: one.eventSeq,
  key: one.key,
  level: one.level,
  tool: one.tool,
  profile: one.profile,
  subject: one.subject,
  title: one.title,
  body: one.body,
  read: one.readAt !== null,
  deliveries: one.deliveries.map((delivery) => ({
    route: delivery.route,
    status: delivery.status,
    attempts: delivery.attempts,
    error_code: delivery.errorCode,
    sent_at: iso(delivery.sentAt),
    next_at: iso(delivery.nextAt),
  })),
  created_at: iso(one.createdAt),
  read_at: iso(one.readAt),
})

const ruleShown = (rule: NotificationRule) => ({
  name: rule.name,
  enabled: rule.enabled,
  shipped: rule.shipped,
  changed: rule.changed,
  match: rule.body.match,
  to: rule.body.to,
  quiet_hours: rule.body.quiet_hours ?? null,
  bypass_quiet: rule.body.bypass_quiet === true,
  dedupe: rule.body.dedupe ?? DEFAULT_DEDUPE,
})

const envOf = (command: Command) => environmentOf(command).env ?? process.env

const withStore = async <T>(command: Command, work: (store: MessageStore) => T | Promise<T>, write = false) => {
  const env = envOf(command)
  if (!write && !existsSync(storePath(env))) return undefined
  const store = await openStore({ env, ...(write ? {} : { readOnly: true }) })
  try {
    return await work(store)
  } finally {
    await store.close()
  }
}

/** What the owner is told and where it goes are the owner's; an agent reads them and changes none of it. */
const refuseAgent = (command: Command, what: string) => {
  // --from-app is Desktop saying the owner clicked; like the other owner-only guards, it stops mistakes, not attacks.
  if ((environmentOf(command).agent || agentOf(envOf(command))) && !command.opts<{ fromApp?: boolean }>().fromApp)
    throw new CliError(
      "permission_error",
      `only the owner ${what}, not an agent; ask the owner to run \`${lineOf(command, commandPath(command))}\` in a ` +
        "terminal or in WireCat Desktop",
      { reason: "notifications.owner-only" },
    )
}

/** Kept out of MCP tools, so an agent there cannot pass it to get past `refuseAgent`. */
const fromAppOption = () => ownerOnlyOption("--from-app", "you did this in WireCat Desktop")

const commandPath = (command: Command): string => {
  const words: string[] = []
  for (let at: Command | null = command; at?.parent; at = at.parent) words.unshift(at.name())
  return [...words, ...command.args].join(" ")
}

const idOf = (value: string, command: Command): number => {
  if (!/^\d+$/.test(value))
    throw new CliError(
      "validation_error",
      `"${value}" is not a notification id; ids are whole numbers, shown by \`${lineOf(command, "notifications list")}\``,
      { reason: "notifications.not-found", param: "id" },
    )
  return Number(value)
}

const notFound = (id: number, command: Command) =>
  new CliError(
    "not_found",
    `there is no notification ${id}: it never was, or it was removed 30 days after it was made; ` +
      `\`${lineOf(command, "notifications list")}\` shows those kept`,
    { reason: "notifications.not-found", id },
  )

const ruleNamed = (store: MessageStore, name: string, command: Command): NotificationRule => {
  const all = rulesInForce(store.notificationRules.list())
  const rule = all.find((one) => one.name === name)
  if (rule) return rule
  throw new CliError(
    "not_found",
    `there is no notification rule "${name}"; the rules are ${all.map((one) => `"${one.name}"`).join(", ")}, ` +
      `listed by \`${lineOf(command, "notifications rules list")}\``,
    { reason: "notifications.rule-not-found", rule: name },
  )
}

const RULE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

const refuseName = (name: string) => {
  if (!RULE_NAME.test(name))
    throw new CliError(
      "validation_error",
      `"${name}" is not a rule name; use up to 64 lower-case letters, digits and dashes, such as "tg-errors"`,
      { reason: "notifications.rule-invalid", param: "name" },
    )
}

const readJson = (file: string, retry: string): unknown => {
  let text: string
  try {
    text = readFileSync(file === "-" ? 0 : file, "utf8")
  } catch (error) {
    throw new CliError(
      "validation_error",
      `cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}; ` +
        `give the path of a rule file such as ${EXAMPLE}, then run: ${retry}`,
      { reason: "notifications.rule-invalid", param: "--file", fix: retry },
    )
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    // The parser's message quotes the file, which may come from someone else.
    throw new CliError(
      "validation_error",
      `${file} is not valid JSON; a rule file looks like ${EXAMPLE}. Fix it, then run: ${retry}`,
      { reason: "notifications.rule-invalid", param: "--file", fix: retry },
    )
  }
}

const BODY_KEYS = ["match", "to", "quiet_hours", "bypass_quiet", "dedupe"]
const EXAMPLE = '{"match": "level:error tool:tg", "to": ["os", "desktop"], "quiet_hours": "22:00-08:00"}'

/** The rule as saved, or every problem at once, each with where it is and how to fix it, and the command to retry. */
const checkedBody = (name: string, input: unknown, retry: string, tool: string): RuleBody => {
  const problems: { field: string; problem: string; fix: string }[] = []
  if (typeof input !== "object" || input === null || Array.isArray(input))
    problems.push({ field: "file", problem: "not a JSON object", fix: `write one such as ${EXAMPLE}` })
  const given = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>
  for (const key of Object.keys(given))
    if (!BODY_KEYS.includes(key))
      problems.push({
        field: key,
        problem: "not a rule field",
        fix: `remove it; the fields are ${BODY_KEYS.join(", ")}`,
      })
  let filter: RuleBody["filter"] = {}
  if (typeof given.match !== "string" || given.match.trim() === "")
    problems.push({
      field: "match",
      problem: "missing",
      fix: 'write a system-events query, such as "type:sync.failed"',
    })
  else
    try {
      filter = systemEventMatch(given.match, "notifications rules", tool)
    } catch (error) {
      problems.push({
        field: "match",
        problem: (error as Error).message.split("\n")[0] ?? "not a query",
        fix: `write it as \`${tool} system-events list\` takes it; \`${tool} system-events types\` lists the types`,
      })
    }
  const body = {
    match: String(given.match ?? ""),
    to: (Array.isArray(given.to) ? given.to.map(String) : []) as string[],
    ...(given.quiet_hours === undefined ? {} : { quiet_hours: given.quiet_hours as string }),
    ...(given.bypass_quiet === undefined ? {} : { bypass_quiet: given.bypass_quiet as boolean }),
    ...(given.dedupe === undefined ? {} : { dedupe: given.dedupe as string }),
  }
  for (const problem of ruleProblems(body)) problems.push(problem)
  if (problems.length > 0) {
    const lines = problems.map((one) => `- ${one.field}: ${one.problem}. Fix: ${one.fix}`)
    throw new CliError(
      "validation_error",
      `rule "${name}" was not saved: ${problems.length === 1 ? "one problem" : `${problems.length} problems`}\n` +
        `${lines.join("\n")}\nNothing changed. Once fixed, run: ${retry}`,
      { reason: "notifications.rule-invalid", rule: name, problems, fix: retry },
    )
  }
  return { ...body, filter }
}

/** `notifications`: what the tools told the owner, on which routes it went, and the rules that decide it. */
export const notificationsCommand = upkeepCommand((app: AppIdentity): Command => {
  const tool = app.command
  const command = new Command("notifications").description(
    "what the tools told you, such as an expired sign-in or a failed sync, where each went, and the rules for it",
  )

  withQuery(
    annotate(command.command("list"), {
      examples: [`${tool} notifications list read:false`, `${tool} notifications list level:error --limit 20`],
      effects: LOCAL_READ,
    }),
    NOTIFICATIONS_QUERY,
  )
    .description("notifications, newest first, with each route's state: sent, pending, held, failed")
    .option("--cursor <cursor>", "go on after the previous page: its page.next_cursor")
    .option("--limit <n>", "notifications at most, 1–200; 50 if not given", positiveCount("--limit"))
    .action(async function (this: Command, words: QueryWords) {
      const flags = this.opts<{ cursor?: string; limit?: number }>()
      if (flags.cursor !== undefined && !/^\d+$/.test(flags.cursor))
        throw new CliError(
          "validation_error",
          `--cursor takes the page.next_cursor of the page before, a whole number, not "${flags.cursor}"; ` +
            `start from the newest with \`${lineOf(this, "notifications list")}\``,
          { param: "cursor" },
        )
      const offset = Number(flags.cursor ?? 0)
      const limit = Math.min(flags.limit ?? 50, 200)
      const context = { command: "notifications list", guide: LIST_QUERY_GUIDE }
      const values = valuesByField(
        typedQuery(words),
        NOTIFICATIONS_QUERY,
        "notifications list",
        FIELDS,
        (node: Predicate) => {
          const value = node.field === "tool" || node.field === "rule" ? node.value : node.value.toLowerCase()
          if (node.field === "read" && value !== "true" && value !== "false")
            queryError("query.unsupported-placement", node.span, "read is true or false", context)
          if (node.field === "level" && !(SYSTEM_EVENT_LEVELS as readonly string[]).includes(value))
            queryError("query.unsupported-placement", node.span, `level is ${SYSTEM_EVENT_LEVELS.join(", ")}`, context)
          return value
        },
      )
      const read = values.get("read")
      const page = await withStore(this, (store) =>
        store.notifications.list({
          ...(values.get("level") ? { levels: values.get("level") } : {}),
          ...(values.get("tool") ? { tools: values.get("tool") } : {}),
          ...(values.get("rule") ? { rules: values.get("rule") } : {}),
          ...(read?.length === 1 ? { unread: read[0] === "false" } : {}),
          limit,
          offset,
        }),
      )
      const items = page?.items ?? []
      const more = page?.hasMore ?? false
      renderAnswer(
        this,
        outputFor(this),
        listOf("notifications list", {
          items: items.map(shown),
          limit,
          has_more: more,
          paging: "cursor",
          ...(more ? { cursor: String(offset + items.length) } : {}),
          args: typedQuery(words) ? { query: typedQuery(words) } : {},
        }),
      )
    })

  annotate(command.command("show"), { examples: [`${tool} notifications show 12`], effects: LOCAL_READ })
    .description("one notification in full, with every route it went to and why one failed")
    .argument("<id>", "the notification's id, from notifications list")
    .action(async function (this: Command, given: string) {
      const id = idOf(given, this)
      const one = await withStore(this, (store) => store.notifications.get(id))
      if (!one) throw notFound(id, this)
      renderAnswer(this, outputFor(this), itemOf(shown(one)))
    })

  grantsAuthority(
    annotate(command.command("mark-read"), {
      examples: [`${tool} notifications mark-read 12`, `${tool} notifications mark-read all`],
      effects: LOCAL_WRITE,
    }),
  )
    .description("mark notifications read, here and in WireCat Desktop; nobody else sees it. Owner only")
    .argument("<ids...>", "notification ids, or all")
    .addOption(fromAppOption())
    .action(async function (this: Command, given: string[]) {
      refuseAgent(this, "marks notifications read")
      const ids = given.includes("all") ? ("all" as const) : given.map((one) => idOf(one, this))
      const marked = await withStore(
        this,
        (store) => {
          if (ids !== "all") for (const id of ids) if (!store.notifications.get(id)) throw notFound(id, this)
          return store.notifications.markRead(ids)
        },
        true,
      )
      renderAnswer(this, outputFor(this), itemOf({ marked: marked ?? 0 }))
    })

  grantsAuthority(
    annotate(command.command("retry"), { examples: [`${tool} notifications retry 12`], effects: LOCAL_WRITE }),
  )
    .description(
      "send a notification again on the routes where it failed, at the end of this command; the failed tries stay " +
        "in its record. Owner only",
    )
    .argument("<id>", "the notification's id, from notifications list")
    .addOption(fromAppOption())
    .action(async function (this: Command, given: string) {
      refuseAgent(this, "sends a notification again")
      const id = idOf(given, this)
      const again = await withStore(
        this,
        (store) => {
          const one = store.notifications.get(id)
          if (!one) throw notFound(id, this)
          const failed = one.deliveries.filter((delivery) => delivery.status === "failed").map((one) => one.route)
          if (failed.length === 0)
            throw new CliError(
              "conflict",
              `notification ${id} failed on no route, so there is nothing to send again; ` +
                `\`${lineOf(this, `notifications show ${id}`)}\` shows where it went`,
              { reason: "notifications.nothing-failed", id },
            )
          store.notifications.retry(id)
          return failed
        },
        true,
      )
      renderAnswer(this, outputFor(this), itemOf({ id, routes: again ?? [], pending: true }))
    })

  const rules = annotate(command.command("rules"), { effects: LOCAL_READ }).description(
    "the rules that turn system events into notifications: which events, which routes, quiet hours, repeats",
  )

  withQuery(
    annotate(rules.command("list"), {
      examples: [`${tool} notifications rules list`, `${tool} notifications rules list enabled:false`],
      effects: LOCAL_READ,
    }),
    RULES_QUERY,
  )
    .description("every rule, the shipped ones first, with what each takes and where it sends")
    .action(async function (this: Command, words: QueryWords) {
      const values = valuesByField(typedQuery(words), RULES_QUERY, "notifications rules list", RULE_FIELDS, (node) =>
        node.value.toLowerCase(),
      )
      const saved = (await withStore(this, (store) => store.notificationRules.list())) ?? []
      const items = rulesInForce(saved)
        .map(ruleShown)
        .filter((rule) =>
          RULE_FIELDS.every((field) => {
            const wanted = values.get(field)
            return !wanted || wanted.includes(String(rule[field]).toLowerCase())
          }),
        )
      renderAnswer(
        this,
        outputFor(this),
        listOf("notifications rules list", { items, limit: items.length, has_more: false }),
      )
    })

  annotate(rules.command("show"), { examples: [`${tool} notifications rules show sign-in`], effects: LOCAL_READ })
    .description("one rule in full, the defaults filled in")
    .argument("<rule>", "the rule's name")
    .action(async function (this: Command, name: string) {
      const rule =
        (await withStore(this, (store) => ruleNamed(store, name, this))) ??
        SHIPPED_RULES.find((one) => one.name === name)
      if (!rule)
        throw new CliError(
          "not_found",
          `there is no notification rule "${name}"; \`${lineOf(this, "notifications rules list")}\` lists them`,
          {
            reason: "notifications.rule-not-found",
            rule: name,
          },
        )
      renderAnswer(this, outputFor(this), itemOf(ruleShown(rule)))
    })

  grantsAuthority(
    annotate(rules.command("create"), {
      examples: [`${tool} notifications rules create tg-errors --file tg-errors.json`],
      effects: LOCAL_WRITE,
    }),
  )
    .description(
      `save a new rule from a JSON file such as ${EXAMPLE}; checked first, and a failed check saves nothing. Owner only`,
    )
    .argument("<name>", "the rule's name: lower-case letters, digits and dashes")
    .requiredOption("--file <file>", "the rule as JSON; - reads stdin")
    .addOption(fromAppOption())
    .addOption(new Option("--status <state>", "enabled (the default) or disabled").choices(STATUSES))
    .action(async function (this: Command, name: string, given: { file: string; status?: (typeof STATUSES)[number] }) {
      refuseAgent(this, "creates a notification rule")
      refuseName(name)
      const retry = lineOf(this, `notifications rules create ${name} --file ${given.file}`)
      const body = checkedBody(name, readJson(given.file, retry), retry, tool)
      const saved = await withStore(
        this,
        (store) => {
          if (rulesInForce(store.notificationRules.list()).some((one) => one.name === name))
            throw new CliError(
              "conflict",
              `rule "${name}" exists already; change it with: ${lineOf(this, `notifications rules update ${name} --file ${given.file}`)}`,
              { reason: "notifications.rule-exists", rule: name },
            )
          store.notificationRules.save({ name, body: { ...body }, enabled: given.status !== "disabled" }, tool)
          return ruleNamed(store, name, this)
        },
        true,
      )
      renderAnswer(this, outputFor(this), itemOf({ ...ruleShown(saved as NotificationRule), created: true }))
    })

  grantsAuthority(
    annotate(rules.command("update"), {
      examples: [
        `${tool} notifications rules update sign-in --status disabled`,
        `${tool} notifications rules update tg-errors --file tg-errors.json`,
      ],
      effects: LOCAL_WRITE,
    }),
  )
    .description(
      "change a rule from a file, or switch it on or off; a shipped rule is changed for you only. Owner only",
    )
    .argument("<rule>", "the rule's name")
    .option("--file <file>", "the whole rule as JSON; - reads stdin")
    .addOption(
      new Option("--status <state>", "enabled or disabled; a disabled rule is kept and does nothing").choices(STATUSES),
    )
    .addOption(fromAppOption())
    .action(async function (this: Command, name: string, given: { file?: string; status?: (typeof STATUSES)[number] }) {
      refuseAgent(this, "changes a notification rule")
      if (given.file === undefined && given.status === undefined)
        throw new CliError(
          "validation_error",
          `nothing to change in rule "${name}"; give --file <rule.json> or --status enabled|disabled, such as: ` +
            lineOf(this, `notifications rules update ${name} --status disabled`),
          { reason: "notifications.rule-invalid" },
        )
      const retry = lineOf(
        this,
        `notifications rules update ${name}${given.file ? ` --file ${given.file}` : ""}${given.status ? ` --status ${given.status}` : ""}`,
      )
      const input = given.file === undefined ? undefined : readJson(given.file, retry)
      const saved = await withStore(
        this,
        (store) => {
          const old = ruleNamed(store, name, this)
          const body = input === undefined ? old.body : checkedBody(name, input, retry, tool)
          store.notificationRules.save(
            { name, body: { ...body }, enabled: given.status === undefined ? old.enabled : given.status === "enabled" },
            tool,
          )
          return ruleNamed(store, name, this)
        },
        true,
      )
      renderAnswer(this, outputFor(this), itemOf({ ...ruleShown(saved as NotificationRule), updated: true }))
    })

  grantsAuthority(
    annotate(rules.command("delete"), {
      examples: [`${tool} notifications rules delete tg-errors`],
      effects: LOCAL_WRITE,
    }),
  )
    .description(
      "remove your rule; for a shipped rule, undo your changes to it. Notifications it made stay. Owner only",
    )
    .argument("<rule>", "the rule's name")
    .addOption(fromAppOption())
    .action(async function (this: Command, name: string) {
      refuseAgent(this, "deletes a notification rule")
      const result = await withStore(
        this,
        (store) => {
          const rule = ruleNamed(store, name, this)
          if (rule.shipped && !rule.changed)
            throw new CliError(
              "conflict",
              `"${name}" is a shipped rule and cannot be removed; switch it off with: ` +
                lineOf(this, `notifications rules update ${name} --status disabled`),
              { reason: "notifications.rule-shipped", rule: name },
            )
          store.notificationRules.remove(name)
          return rule.shipped ? "restored" : "deleted"
        },
        true,
      )
      renderAnswer(this, outputFor(this), itemOf({ name, [result as string]: true }))
    })

  annotate(rules.command("test"), {
    examples: [
      `${tool} notifications rules test sign-in`,
      `${tool} notifications rules test tg-errors --file tg-errors.json`,
    ],
    effects: LOCAL_READ,
  })
    .description(
      "run a rule over the stored events and say which it would have told you about; sends nothing and saves nothing",
    )
    .argument("<rule>", "the rule's name; with --file, the name the file would be saved under")
    .option("--file <file>", "try this rule file instead of the saved rule")
    .option("--limit <n>", "the newest events to try, 1–1000; 200 if not given", positiveCount("--limit"))
    .action(async function (this: Command, name: string, given: { file?: string; limit?: number }) {
      const limit = Math.min(given.limit ?? 200, 1000)
      const retry = lineOf(this, `notifications rules test ${name} --file ${given.file}`)
      const fromFile =
        given.file === undefined ? undefined : checkedBody(name, readJson(given.file, retry), retry, tool)
      const result = await withStore(this, async (store) => {
        const rule = fromFile ? { name, enabled: true, body: fromFile } : ruleNamed(store, name, this)
        const events = (await store.systemEvents.list({ limit })).items
        return {
          rule,
          tried: events.length,
          items: events
            .filter((event) => systemEventType(event.type)?.notifiable && matches(rule.body.filter, event))
            .map((event) => ({
              seq: event.seq,
              type: event.type,
              level: event.level,
              tool: event.tool,
              at: new Date(event.at).toISOString(),
            })),
        }
      })
      const items = result?.items ?? []
      renderAnswer(
        this,
        outputFor(this),
        itemOf({
          rule: name,
          enabled: result?.rule.enabled ?? false,
          events_tried: result?.tried ?? 0,
          would_notify: items.length,
          to: result?.rule.body.to ?? [],
          events: items,
        }),
      )
    })

  return command
})
