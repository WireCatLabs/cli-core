import { existsSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { type QueryRegistry, queryFieldsOf } from "@wirecat/cli-base/query"
import { defineSteps, type NextStep, type StepDefinition, stepOf } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import { lastRun, readSchedule, scheduleFile } from "../background/schedules.js"
import { type ServerSystem, thisMachine } from "../background/system.js"
import { type BaseEnvironment, environmentOf } from "../cli/context.js"
import {
  FETCH,
  grantsAuthority,
  LOCAL_READ,
  LOCAL_WRITE,
  ownerOnlyOption,
  reachesOtherService,
  refuseUnderReadOnly,
} from "../cli/effects.js"
import { itemOf, listOf } from "../cli/envelope.js"
import { type QueryWords, queryTerms, typedQuery, withQuery } from "../cli/list-query.js"
import { positiveCount } from "../cli/paging.js"
import {
  commandSchedule,
  removeSchedule,
  type ScheduleSite,
  scheduleState,
  writeSchedule,
} from "../cli/schedule/schedule-command.js"
import { recordingRun } from "../entities/recording-rule.js"
import { parseMeetingReference } from "../meetings/index.js"
import type { AppIdentity } from "../ports/app.js"
import { momentOf } from "../services/moment.js"
import type { RecordingOutcome, StoredRecording } from "../store/sqlite/recording-outcomes.js"
import type { StoredRecordingRule } from "../store/sqlite/recording-rules.js"
import type { MessageStore } from "../store/store.js"
import { addAgentCommands } from "./agent-commands.js"
import { stepsWaitingFor } from "./agent-input.js"
import {
  fromAppOption,
  type RecordingsOptions,
  refuseAgent,
  ruleOf,
  withRunLock,
  withStore,
} from "./command-support.js"
import { addDeliveryCommands, REJECTED_KEPT_MS } from "./delivery-commands.js"
import { crmLookupOf, recordOf } from "./destinations.js"
import { failureError, failureText, lastMidnight, type RecordingFailure, recordingRef } from "./failures.js"
import { providerSummaryOf, type Subject, sourcesOf, subjectOf, transcriptOf } from "./recording-view.js"
import { destinationName, type RuleBody, type RuleDestination, raiseLimitCommand, ruleArgument } from "./rule.js"
import { askModel, matching, modelOf, type RuleRun, type RunnerDeps, requestOf, runRule, takenOf } from "./runner.js"
import { agentWrites, modelName, type StepOutput, stepWriter } from "./steps.js"

const JOB = "recordings"
const EVERY_MINUTES = 15
/** The schedule that runs the owner's agent for the steps a rule leaves to it; Desktop makes it under this name. */
const AGENT_JOB = "recordings-agent"
/**
 * The prompt of that schedule. Its input lists the waiting steps (`recordingsAgentInput`); the prompt still names
 * the commands, for a run whose input could not be read.
 * @experimental
 */
export const recordingsAgentPrompt = (command: string) =>
  `Write the recording steps that wait for you, as your input says. Without one, list them with: ${command} recordings list status:pending; read each with: ${command} recordings show <ref>; save each with the recordings update command it names.`

const STATUS_HELP = "done, failed, skipped, pending (your agent writes it) or waiting (the next run goes on)"

const RUNS_QUERY: QueryRegistry = {
  entity: "recording_run",
  backend: "native",
  fields: queryFieldsOf(recordingRun, {
    native: ["status", "rule", "provider"],
    exclude: ["ref", "title", "started_at", "steps", "tokens", "cost_usd", "problem", "updated_at", "untrusted"],
    examples: { status: "status:failed", rule: 'rule:"sales calls"', provider: "provider:beeline" },
  }).map((field) => ({
    ...field,
    operators: field.operators.filter((operator) => operator === "term" || operator === "phrase"),
  })),
}

const stateOf = (rows: RecordingOutcome[]): string => {
  const marker = rows.find((one) => one.kind === "recording")
  if (marker && marker.status !== "pending") return marker.status
  return rows.some((one) => one.kind === "step" && one.status === "pending") ? "pending" : "waiting"
}

/** The first of these a place's writes are in is the place's state: one failed write is what the owner must see. */
const WORST_FIRST = ["failed", "outcome_unknown", "proposed", "pending", "done", "rejected"] as const

/**
 * A CRM place skipped at first keeps its row, with no write of its own, and its writes get rows once it is fixed. That
 * row says what the newest attempt of each write is in now, not that they were sent.
 */
const shownStatus = (row: RecordingOutcome, rows: RecordingOutcome[]): string => {
  if (row.kind !== "delivery" || row.output !== null || row.status === "skipped") return row.status
  const newest = new Map<string, RecordingOutcome>()
  for (const one of rows)
    if (one.kind === "delivery" && one.ruleId === row.ruleId && one.what.startsWith(`${row.what}:`))
      newest.set(one.what, one)
  const statuses = [...newest.values()].map((one) => one.status)
  return WORST_FIRST.find((status) => statuses.includes(status)) ?? row.status
}

const problemOf = (row: RecordingOutcome | undefined) => {
  const error = row?.error as { message?: string; why?: string } | null | undefined
  return error ? [error.message, error.why].filter(Boolean).join(": ") : null
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())

const runItem = (recording: StoredRecording, rule: string, rows: RecordingOutcome[]) => ({
  ref: recordingRef(recording),
  title: recording.title,
  provider: recording.provider,
  started_at: iso(recording.startedAt),
  rule,
  status: stateOf(rows),
  steps: Object.fromEntries(rows.filter((one) => one.kind === "step").map((one) => [one.what, one.status])),
  tokens: rows.reduce((sum, one) => sum + (one.tokens ?? 0), 0),
  cost_usd: rows.some((one) => one.tokens !== null && one.cost === null)
    ? null
    : rows.reduce((sum, one) => sum + (one.cost ?? 0), 0),
  problem: problemOf(rows.find((one) => one.kind === "recording") ?? rows.findLast((one) => one.error !== null)),
  updated_at: new Date(rows.reduce((latest, one) => Math.max(latest, one.updatedAt), 0)).toISOString(),
  untrusted: ["title"],
})

/** The stored recording a `meeting:<account>/<id>` reference names. */
const recordingFor = (store: MessageStore, ref: string): StoredRecording => {
  const { meetingId, accountId } = parseMeetingReference(ref)
  const found = store.recordingOutcomes.recording({ meetingId })
  if (found && found.accountId === accountId) return found
  throw new CliError("not_found", `there is no stored recording ${ref}; list calls and meetings to find its ref`, {
    reason: "recordings.recording-not-found",
  })
}

/** The recording with the rule's source it came from; a rule never works on another account's recordings. */
const takenBy = async (store: MessageStore, rule: StoredRecordingRule, ref: string) => {
  const recording = recordingFor(store, ref)
  const { sources } = rule.body as RuleBody
  const source = (await sourcesOf(store, rule.body as RuleBody)).find((one) =>
    one.accountIds.includes(recording.accountId),
  )
  if (source) return { recording, source }
  throw new CliError(
    "validation_error",
    `${ref} is from ${recording.provider} ${recording.account}, and rule ${ruleArgument(rule.name)} does not take it; its sources are ${sources.map((one) => `${one.tool} ${one.profile}`).join(", ")}`,
    { reason: "recordings.source-unknown", rule: rule.name },
  )
}

/** Whether this CLI's `schedule agent` takes `--on-pending-recordings`: only a host that gives `pendingRecordings`. */
const gateOffered = (command: Command): boolean => {
  let root = command
  while (root.parent) root = root.parent
  const offers = (one: Command): boolean =>
    (one.name() === "agent" &&
      one.parent?.name() === "schedule" &&
      one.options.some((option) => option.long === "--on-pending-recordings")) ||
    one.commands.some(offers)
  return offers(root)
}

/** `recordings list|show|start|stop|status` and `recordings rules test|run`. */
export const addRunCommands = (
  recordings: Command,
  rules: Command,
  app: AppIdentity,
  options: RecordingsOptions,
): void => {
  const now = () => Date.now()
  const systemOf = (command: Command) =>
    environmentOf<BaseEnvironment & { system?: ServerSystem }>(command).system ?? thisMachine()
  const siteOf = (command: Command): ScheduleSite => ({
    app,
    system: systemOf(command),
    env: options.env(),
    profile: "",
  })
  const depsOf = (command: Command, store: MessageStore, sendAllowed = false): RunnerDeps => ({
    app,
    env: options.env(),
    store,
    system: systemOf(command),
    now,
    sendAllowed,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(environmentOf(command).signal ? { signal: environmentOf(command).signal } : {}),
  })
  const sinceOf = (given: string | undefined) => (given === undefined ? undefined : momentOf(given, "--since", now()))

  withQuery(
    annotate(recordings.command("list"), {
      effects: LOCAL_READ,
      examples: [`${app.command} recordings list`, `${app.command} recordings list status:failed`],
    }),
    RUNS_QUERY,
  )
    .summary("the recordings your rules worked on, with what each rule did")
    .description(`the recordings your rules worked on, newest first. The status is ${STATUS_HELP}`)
    .option("--limit <n>", "how many per page", positiveCount("--limit"), 50)
    .option("--page <n>", "which page, starting at 1", positiveCount("--page"), 1)
    .action(async function (this: Command, words: QueryWords, given: { limit: number; page: number }) {
      const terms = [...queryTerms(words, RUNS_QUERY, "recordings list")]
      const offset = (given.page - 1) * given.limit
      const found = await withStore(
        options.env(),
        (store) => {
          const outcomes = store.recordingOutcomes
          const names = new Map(store.recordingRules.list().map((one) => [one.id, one.name]))
          const items: ReturnType<typeof runItem>[] = []
          for (const { ruleId, recordingKey, meetingId } of outcomes.taken()) {
            if (items.length > offset + given.limit) break
            const known = meetingId === null ? undefined : outcomes.recording({ meetingId })
            // A recording synced again has a new id, and the key finds it.
            const recording = known?.key === recordingKey ? known : outcomes.recording({ key: recordingKey })
            if (!recording) continue
            const item = runItem(recording, names.get(ruleId) ?? String(ruleId), outcomes.latest(ruleId, recordingKey))
            const fits = ([field, value]: [string, string]) =>
              String(item[field as keyof typeof item]).toLowerCase() === value.toLowerCase()
            if (terms.every(fits)) items.push(item)
          }
          return items
        },
        { readOnly: true },
      )
      options.output(
        listOf("recordings list", {
          items: found.slice(offset, offset + given.limit),
          limit: given.limit,
          page: given.page,
          has_more: found.length > offset + given.limit,
          ...(terms.length > 0 ? { args: { query: typedQuery(words) } } : {}),
        }),
        this,
      )
    })

  annotate(recordings.command("show"), {
    effects: LOCAL_READ,
    examples: [`${app.command} recordings show meeting:1/42`],
  })
    .summary("one recording's run log: each step, what it made, its cost, and where it went")
    .description(
      "one recording's run log: for each rule every step and delivery, with its output, prompt version, model, tokens and cost, and why it failed",
    )
    .argument("<recording>", "the recording, as recordings list or meetings list gives it")
    .action(async function (this: Command, ref: string) {
      const item = await withStore(
        options.env(),
        (store) => {
          const recording = recordingFor(store, ref)
          const rows = store.recordingOutcomes.history(recording.key)
          const names = new Map(store.recordingRules.list().map((one) => [one.id, one.name]))
          return {
            ref: recordingRef(recording),
            title: recording.title,
            provider: recording.provider,
            started_at: iso(recording.startedAt),
            rules: [...new Set(rows.map((one) => one.ruleId))].map((id) => ({
              rule: names.get(id) ?? String(id),
              status: stateOf(store.recordingOutcomes.latest(id, recording.key)),
              log: rows
                .filter((one) => one.ruleId === id)
                .map((one) => ({
                  id: one.id,
                  kind: one.kind,
                  what: one.what,
                  attempt: one.attempt,
                  status: shownStatus(one, rows),
                  output: one.output,
                  result: one.ref,
                  error: one.error,
                  prompt_version: one.promptVersion,
                  model: one.model,
                  tokens: one.tokens,
                  cost_usd: one.cost,
                  at: new Date(one.updatedAt).toISOString(),
                })),
            })),
            untrusted: ["title", "rules.log.output"],
          }
        },
        { readOnly: true },
      )
      options.output(itemOf(item), this)
    })

  const agentOf = (command: Command, store: MessageStore) => {
    const file = scheduleFile(scheduleState(siteOf(command)), AGENT_JOB)
    const saved = existsSync(file) ? readSchedule(file) : undefined
    const on = saved !== undefined && !saved.paused && saved.onPendingRecordings === true
    const harness = saved?.agent?.harness ?? null
    // Steps that name another agent wait for nobody under this schedule, so they count as unscheduled.
    const waiting = stepsWaitingFor(store, app).length
    const unwritten = on && harness !== null ? waiting - stepsWaitingFor(store, app, harness).length : waiting
    const start = gateOffered(command)
      ? `start one: ${app.command} schedule agent ${AGENT_JOB} <agent> ${JSON.stringify(recordingsAgentPrompt(app.command))} --every 15m --on-pending-recordings`
      : `${app.command} cannot schedule one, so ask your agent to list them with ${app.command} recordings list status:pending, read each with ${app.command} recordings show <ref>, and save each with ${app.command} recordings update <ref> <rule> <step> --file -`
    return {
      schedule: AGENT_JOB,
      on,
      harness,
      steps_waiting: waiting,
      last_run_at: saved ? (lastRun(file)?.at ?? null) : null,
      problem:
        unwritten > 0
          ? on
            ? `${unwritten === 1 ? "1 step names" : `${unwritten} steps name`} another agent than ${harness}, so ${AGENT_JOB} never writes ${unwritten === 1 ? "it" : "them"}; schedule that agent under another name with --on-pending-recordings, or change the rule's step`
            : `${unwritten === 1 ? "1 step waits" : `${unwritten} steps wait`} for your agent, and no agent is scheduled to write them; ${start}`
          : null,
    }
  }

  const statusOf = async (command: Command, store: MessageStore) => {
    const file = scheduleFile(scheduleState(siteOf(command)), JOB)
    const deps = depsOf(command, store)
    const last = lastRun(file)
    return {
      on: existsSync(file),
      every_minutes: EVERY_MINUTES,
      last_run_at: last?.at ?? null,
      last_exit_code: last?.exitCode ?? null,
      agent: agentOf(command, store),
      rules: await Promise.all(
        store.recordingRules
          .list()
          .filter((rule) => rule.enabled)
          .map(async (rule) => {
            const body = rule.body as RuleBody
            const refusal = body.steps
              .filter((step) => !agentWrites(step, deps) && step.provider_summary !== "only")
              .map((step) => modelOf(step, deps).refusal)
              .find((one) => one !== undefined)
            return {
              rule: rule.name,
              waiting: (await takenOf(rule, await matching(deps, rule))).length,
              tokens_today: store.recordingOutcomes.tokensSince(rule.id, lastMidnight(now())),
              tokens_per_day: body.limits.tokens_per_day,
              problem: refusal ? `${refusal.message}: ${refusal.why}. Fix: ${refusal.fix}` : null,
            }
          }),
      ),
    }
  }
  const report = (status: Awaited<ReturnType<typeof statusOf>>) => {
    if (status.agent.problem) options.diagnostic(status.agent.problem)
    for (const rule of status.rules)
      if (rule.problem) options.diagnostic(`rule ${ruleArgument(rule.rule)}: ${rule.problem}`)
  }

  grantsAuthority(
    annotate(recordings.command("start"), { effects: LOCAL_WRITE, examples: [`${app.command} recordings start`] }),
  )
    .summary("process recordings in the background from now on; owner only")
    .description(
      `process recordings in the background: every ${EVERY_MINUTES} minutes each enabled rule takes the recordings that arrived since it was made. It is off until you start it, and then asks nothing unless a rule says so. Owner only`,
    )
    .addOption(fromAppOption())
    .action(async function (this: Command) {
      const env = options.env()
      refuseAgent(this, env, "starts or stops processing recordings")
      const site = siteOf(this)
      await writeSchedule(site, commandSchedule(site, JOB, ["recordings", "rules", "run"], EVERY_MINUTES))
      const status = await withStore(env, (store) => statusOf(this, store))
      options.diagnostic(
        status.rules.length === 0
          ? `recordings processing is on, and there is no enabled rule; make one with: ${app.command} recordings rules create <name> --file <rule.json>`
          : "recordings processing is on",
      )
      report(status)
      options.output(itemOf(status), this)
    })

  grantsAuthority(
    annotate(recordings.command("stop"), { effects: LOCAL_WRITE, examples: [`${app.command} recordings stop`] }),
  )
    .summary("stop processing recordings in the background; owner only")
    .description("stop processing recordings in the background; rules, prompts and what was made stay. Owner only")
    .addOption(fromAppOption())
    .action(async function (this: Command) {
      const env = options.env()
      refuseAgent(this, env, "starts or stops processing recordings")
      const site = siteOf(this)
      if (existsSync(scheduleFile(scheduleState(site), JOB))) await removeSchedule(site, JOB)
      options.diagnostic("recordings processing is off")
      options.output(itemOf(await withStore(env, (store) => statusOf(this, store))), this)
    })

  annotate(recordings.command("status"), {
    effects: LOCAL_READ,
    examples: [`${app.command} recordings status`],
  })
    .summary("whether recordings are processed in the background, the last run, and what waits")
    .description(
      "whether recordings are processed in the background, the last run, and for each enabled rule how many recordings wait, the tokens used today and what stops it",
    )
    .action(async function (this: Command) {
      const status = await withStore(options.env(), (store) => statusOf(this, store), { readOnly: true })
      report(status)
      options.output(itemOf(status), this)
    })

  grantsAuthority(
    reachesOtherService(
      annotate(rules.command("test"), {
        effects: FETCH,
        examples: [
          `${app.command} recordings rules test "sales calls" --since 7d`,
          `${app.command} recordings rules test "sales calls" --meeting meeting:1/42 --draft`,
        ],
      }),
    ),
  )
    .summary("what a rule would do with stored recordings; saves and sends nothing")
    .description(
      "what a rule would do with stored recordings: who writes each step (a model, or your agent when no AI model is set), which recordings it takes, whether each has a transcript, about how many tokens, and for one recording the whole prompt. Nothing is saved, and no model is called without --draft. Owner only",
    )
    .argument("<rule>", "the rule's name or id")
    .option("--meeting <id>", "only this recording, with the whole prompt: its ref from recordings list")
    .option("--since <time>", "recordings from this time on: 7d ago, or a date", "7d")
    .option(
      "--account <account>",
      "a CRM account as <tool>/<profile>, such as b24/work: also show the record each note would go on there, as the rule's deliver: crm place there chooses it, or one it does not have yet; asks the CRM once a number, writes nothing",
    )
    .addOption(
      ownerOnlyOption("--draft", "with --meeting: also ask the model, which costs tokens, and show what it writes"),
    )
    .option("--yes", "send the transcript to a model outside this computer when `models chats` is ask")
    .addOption(fromAppOption())
    .action(async function (
      this: Command,
      ref: string,
      given: { meeting?: string; since: string; account?: string; draft?: boolean; yes?: boolean },
    ) {
      const env = options.env()
      refuseAgent(this, env, "tests a recording rule")
      const [crmTool, crmProfile, ...rest] = given.account?.split("/") ?? []
      if (given.account !== undefined && (!crmTool || !crmProfile || rest.length))
        throw new CliError("validation_error", "--account takes a CRM's <tool>/<profile>, such as b24/work", {
          reason: "recordings.rule-invalid",
          param: "--account",
        })
      if (given.draft && given.meeting === undefined)
        throw new CliError("validation_error", "--draft needs --meeting <id>: it asks the model about one recording", {
          reason: "recordings.rule-invalid",
          param: "--draft",
        })
      const item = await withStore(
        env,
        async (store) => {
          const deps = depsOf(this, store, given.yes)
          const rule = ruleOf(store, ref, app)
          const body = rule.body as RuleBody
          const writers = body.steps.map((step) => stepWriter(step, deps, app.command))
          for (const one of writers) options.diagnostic(one.says)
          // Only on request: each number asked costs the CRM requests from its daily limit.
          const own = body.deliver.find(
            (one): one is Extract<RuleDestination, { to: "crm" }> =>
              one.to === "crm" && one.tool === crmTool && one.profile === crmProfile,
          )
          const places =
            crmTool && crmProfile
              ? [own ?? { to: "crm" as const, tool: crmTool, profile: crmProfile, on: "contact" as const }]
              : []
          const lookup = crmLookupOf(deps.system, deps.env)
          // The record each CRM place would write on, chosen as a run chooses it; nothing is sent.
          const recordsOf = async (subject: Subject) => {
            const found = []
            for (const place of places) {
              const record = await recordOf(store, place, subject, lookup)
              found.push({ place: destinationName(place), ...record })
            }
            return found
          }
          if (given.meeting === undefined) {
            const queue = await matching(deps, rule, { since: sinceOf(given.since) as number, again: true })
            const found = []
            for (const one of queue) {
              const subject = await one.subject()
              if (!subject) continue
              let tokens = 0
              for (const step of body.steps)
                if (!agentWrites(step, deps) && !(step.provider_summary && providerSummaryOf(subject)))
                  tokens += (await requestOf(store, rule, step, subject, {})).tokens
              found.push({
                ref: recordingRef(one.recording),
                title: one.recording.title,
                transcript: transcriptOf(subject).text !== "",
                tokens,
                ...(places.length ? { crm: await recordsOf(subject) } : {}),
              })
            }
            return {
              rule: rule.name,
              writers,
              recordings: found,
              tokens: found.reduce((sum, one) => sum + one.tokens, 0),
              untrusted: ["recordings.title"],
            }
          }
          const { recording, source } = await takenBy(store, rule, given.meeting)
          const subject = await subjectOf(store, recording, source)
          const outputs: Record<string, StepOutput> = {}
          const steps = []
          for (const step of body.steps) {
            const request = await requestOf(store, rule, step, subject, outputs)
            const byAgent = agentWrites(step, deps)
            const { setting, refusal } = byAgent ? { setting: undefined, refusal: undefined } : modelOf(step, deps)
            let output: StepOutput | { problem: string } | null = null
            const summary = step.provider_summary ? providerSummaryOf(subject) : undefined
            if (given.draft && summary) output = { shape: "text", text: summary.overview ?? summary.content ?? "" }
            else if (given.draft && (step.provider_summary === "only" || !transcriptOf(subject).text))
              output = {
                problem: step.provider_summary === "only" ? "there is no summary yet" : "there is no transcript",
              }
            else if (given.draft && !byAgent) {
              if (refusal)
                throw new CliError("permission_error", `${refusal.message}: ${refusal.why}. Fix: ${refusal.fix}`, {
                  reason: refusal.reason,
                })
              const { tokens_per_run: most } = body.limits
              if (request.tokens > most)
                throw new CliError(
                  "rate_limited",
                  `step ${step.id} needs about ${request.tokens} tokens, and one run of the rule takes at most ${most}. Fix: ${raiseLimitCommand(app.command, rule.name, "tokens_per_run", request.tokens * 2)}`,
                  { reason: "recordings.limit-reached", rule: rule.name, step: step.id },
                )
              refuseUnderReadOnly(this, "send a transcript to a model")
              const answer = await askModel(deps, setting as NonNullable<typeof setting>, step, request)
              output = answer.output
            }
            if (output && !("problem" in output)) outputs[step.id] = output
            steps.push({
              step: step.id,
              model: setting ? modelName(setting) : byAgent ? "agent" : null,
              writer: byAgent ? "agent" : "model",
              tokens: request.tokens,
              prompt: request.prompt,
              output,
              problem: refusal ? `${refusal.message}: ${refusal.why}. Fix: ${refusal.fix}` : null,
            })
          }
          return {
            rule: rule.name,
            ref: recordingRef(recording),
            transcript: transcriptOf(subject).text !== "",
            ...(places.length ? { crm: await recordsOf(subject) } : {}),
            steps,
            untrusted: ["steps.prompt", "steps.output"],
          }
        },
        { readOnly: true },
      )
      options.output(itemOf(item), this)
    })

  grantsAuthority(
    reachesOtherService(
      annotate(rules.command("run"), {
        effects: FETCH,
        partial: true,
        examples: [
          `${app.command} recordings rules run "sales calls"`,
          `${app.command} recordings rules run "sales calls" --since 30d`,
          `${app.command} recordings rules run "sales calls" --meeting meeting:1/42 --replace`,
        ],
      }),
    ),
  )
    .summary("run your rules now, as the background job does; owner only")
    .description(
      "run one rule, or every enabled one, now: transcribe what is missing, call each step's model and keep the results on the recording. A limit, a refusal or a failure says what to do. Owner only",
    )
    .argument("[rule]", "the rule's name or id; every enabled rule without it")
    .option("--meeting <id>", "only this recording, by its ref, even one the rule's filter leaves out")
    .option("--since <time>", "older recordings too, from this time on: 30d ago, or a date")
    .option("--replace", "make the outputs again where there are some, after a prompt changed; nothing is posted twice")
    .option("--yes", "send transcripts to a model outside this computer when `models chats` is ask")
    .addOption(fromAppOption())
    .action(async function (
      this: Command,
      ref: string | undefined,
      given: { meeting?: string; since?: string; replace?: boolean; yes?: boolean },
    ) {
      const env = options.env()
      refuseAgent(this, env, "runs recording rules")
      refuseUnderReadOnly(this, "run recording rules")
      if (ref === undefined && (given.meeting ?? given.since ?? given.replace) !== undefined)
        throw new CliError(
          "validation_error",
          `--meeting, --since and --replace need the rule's name: ${app.command} recordings rules run <rule> …`,
          { reason: "recordings.rule-invalid", param: "rule" },
        )
      if (given.replace && given.meeting === undefined && given.since === undefined)
        throw new CliError("validation_error", "--replace needs --meeting <id> or --since <time>", {
          reason: "recordings.rule-invalid",
          param: "--replace",
        })
      await withRunLock(env, async () => {
        let asked: string | undefined
        const found: RuleRun[] = await withStore(env, async (store) => {
          store.recordingOutcomes.forgetRejected(now() - REJECTED_KEPT_MS)
          const deps = depsOf(this, store, given.yes)
          const background = (rule: StoredRecordingRule) =>
            rule.enabled && (rule.body as RuleBody).trigger.on !== "manual"
          const picked = ref === undefined ? store.recordingRules.list().filter(background) : [ruleOf(store, ref, app)]
          const since = sinceOf(given.since)
          const ran: RuleRun[] = []
          for (const rule of picked) {
            const knownBy = ref === undefined ? lastDue(rule, now()) : undefined
            const taken =
              given.meeting === undefined ? undefined : (await takenBy(store, rule, given.meeting)).recording
            if (taken) asked = recordingRef(taken)
            ran.push(
              await runRule(deps, rule, {
                ...(taken === undefined ? {} : { meetingId: taken.meetingId }),
                ...(since === undefined ? {} : { since }),
                ...(knownBy === undefined ? {} : { knownBy }),
                ...(given.replace ? { again: true } : {}),
              }),
            )
          }
          return ran
        })
        // Waiting for the owner's agent is how a step with no model is written, not a failure: the run lists the
        // recording under `waiting` and names the two commands that finish it.
        const forAgent = found.flatMap((run) => run.failures.filter(waitsForAgent))
        for (const one of forAgent) options.diagnostic(failureText(one))
        const runs = found.map((run) => ({ ...run, failures: run.failures.filter((one) => !waitsForAgent(one)) }))
        const first = forAgent[0]
        const next =
          first && asked !== undefined && first.step !== null ? agentSteps(asked, first.rule, first.step) : []
        const problems = [...new Set(runs.flatMap((run) => [...run.failures, ...(run.stopped ? [run.stopped] : [])]))]
        // Nothing was made: a failed command. A limit in the background is the rule working as the owner set it.
        const fatal =
          runs.every((run) => run.done.length === 0) &&
          problems.findLast((one) => ref !== undefined || one.reason !== "recordings.limit-reached")
        for (const one of problems) if (one !== fatal) options.diagnostic(failureText(one))
        if (fatal) throw failureError(fatal)
        options.output(
          listOf("recordings rules run", {
            items: runs,
            limit: Math.max(1, runs.length),
            has_more: false,
            next,
            ...(runs.some((run) => run.stopped || run.failures.length > 0) ? { meta: { complete: false } } : {}),
          }),
          this,
        )
      })
    })

  addDeliveryCommands(recordings, app, options, systemOf, recordingFor)
  addAgentCommands(recordings, app, options, recordingFor)
}

const waitsForAgent = (failure: RecordingFailure) => failure.reason === "recordings.agent-pending"

const [SHOW_STEP, UPDATE_STEP] = defineSteps([
  {
    id: "recordings.show",
    command: "recordings show",
    args: [{ name: "recording", required: true }],
    why: "the prompt your agent answers, and the shape the answer takes",
  },
  {
    id: "recordings.update",
    command: "recordings update",
    args: [
      { name: "ref", required: true },
      { name: "rule", required: true },
      { name: "step", required: true },
      { name: "file", required: true },
    ],
    why: "saves your agent's answer to step {step}; the next run goes on from it",
  },
]) as [StepDefinition, StepDefinition]

const agentSteps = (ref: string, rule: string, step: string): NextStep[] => [
  stepOf(SHOW_STEP, { args: { recording: ref } }),
  stepOf(UPDATE_STEP, { args: { ref, rule, step, file: "-" } }),
]

/** The last time a rule with a set hour was due; undefined for a rule that runs at any time. */
const lastDue = (rule: StoredRecordingRule, now: number): number | undefined => {
  const { on, at = "" } = (rule.body as RuleBody).trigger
  if (on !== "schedule") return undefined
  const [hours = 0, minutes = 0] = at.split(":").map(Number)
  const timeOn = (midnight: number) => midnight + (hours * 60 + minutes) * 60_000
  const today = timeOn(lastMidnight(now))
  return today <= now ? today : timeOn(lastMidnight(lastMidnight(now) - 1))
}
