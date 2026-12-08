import { CliError } from "@wirecat/cli-base"
import type { ServerSystem } from "../background/system.js"
import { type AiCallDeps, type AiSetting, aiLeavesComputer, aiTextReaderFor } from "../models/ai.js"
import { chatSendingCommand, chatSendingMode } from "../models/chat-sending.js"
import { localOnly } from "../models/local-only.js"
import { costOf } from "../services/enrichment-setting.js"
import type { RecordingOutcome, StoredRecording } from "../store/sqlite/recording-outcomes.js"
import type { StoredRecordingRule } from "../store/sqlite/recording-rules.js"
import type { MessageStore } from "../store/store.js"
import { crmLookupOf, deliveryFailure, planned, sendRow, type Write } from "./destinations.js"
import { lastMidnight, limitFailure, type RecordingFailure, recordingName, recordingRef } from "./failures.js"
import { builtInPrompt, promptBody, promptKey, promptVersion, renderPrompt } from "./prompts.js"
import {
  leftOutBy,
  leftOutByPeople,
  promptView,
  providerSummaryOf,
  type Source,
  type Subject,
  sourcesOf,
  subjectOf,
  transcriptOf,
} from "./recording-view.js"
import { destinationName, type RuleBody, type RuleDestination, type RuleStep, ruleArgument } from "./rule.js"
import { canTranscribe, transcribeAtSource, transcribeCommand } from "./source-cli.js"
import {
  ANSWER_TOKENS,
  agentWrites,
  modelHost,
  modelName,
  parseOutput,
  type StepOutput,
  stepModel,
  stepSystem,
  storedOutput,
  tokensOf,
} from "./steps.js"

const HOUR = 3_600_000

export interface RunnerDeps extends AiCallDeps {
  store: MessageStore
  system: ServerSystem
  now: () => number
  /** The owner said yes to sending transcripts to a model outside this computer, for this run. */
  sendAllowed?: boolean
}

export interface RunOptions {
  /** Only this recording, whatever the rule's filter says of it. */
  meetingId?: number
  /** Recordings from this time on; without it, from when the rule was made. */
  since?: number
  /** Only what WireCat had by then: a rule that runs at 19:00 leaves later recordings for the next day. */
  knownBy?: number
  /** Steps done before are done again. */
  again?: boolean
}

/** @experimental */
export interface RuleRun {
  rule: string
  done: string[]
  failed: string[]
  skipped: string[]
  /** Wait for a transcript, the owner's agent or a limit. */
  waiting: string[]
  tokens: number
  cost_usd: number | null
  /** Why the run ended before its last recording. */
  stopped: RecordingFailure | null
  failures: RecordingFailure[]
}

type Ended = "done" | "failed" | "skipped" | "waiting"

/** Ends the rule's run: every later recording would meet the same refusal. */
class Stopped extends Error {
  /** `failure` is made once it is known how many recordings are left waiting. */
  constructor(readonly failure: (waiting: number) => RecordingFailure) {
    super("the rule's run stopped")
  }
}

/** Ends one recording; the rest go on. */
class Failed extends Error {
  constructor(
    readonly failure: RecordingFailure,
    readonly status: "failed" | "skipped" | "waiting" = "failed",
  ) {
    super(failure.message)
  }
}

export const outputSource = (ruleId: number, step: string) => `rule:${ruleId}/${step}`

type Refusal = Pick<RecordingFailure, "reason" | "message" | "why" | "fix" | "desktop">

/** The model a step calls, or why it may not be given a transcript now. */
export const modelOf = (
  step: RuleStep,
  deps: Pick<RunnerDeps, "env" | "app" | "sendAllowed">,
): { setting: AiSetting; refusal?: undefined } | { setting?: undefined; refusal: Refusal } => {
  const command = deps.app.command
  const unusable = { reason: "recordings.model-not-set", desktop: "Settings → AI model" }
  let setting: AiSetting | undefined
  try {
    setting = stepModel(step, deps)
  } catch (error) {
    return {
      refusal: {
        ...unusable,
        message: "the step's model cannot be used, so nothing was sent",
        why: (error as Error).message,
        fix:
          typeof step.model === "object"
            ? `correct the step's model in the rule's file, and run: ${command} recordings rules update <rule> --file <file>`
            : `${command} models ai set <provider> --model <model>`,
      },
    }
  }
  if (!setting)
    return {
      refusal: {
        ...unusable,
        message: "no AI model is chosen, so nothing was sent",
        why: "the step uses the shared AI model, and there is none",
        fix: `${command} models ai set <provider> --model <model>`,
      },
    }
  const refusal = sendingRefusal(setting, deps)
  return refusal ? { refusal } : { setting }
}

/** What `models local-only` and `models chats` say against a model outside this computer. */
const sendingRefusal = (
  setting: AiSetting,
  deps: Pick<RunnerDeps, "env" | "app" | "sendAllowed">,
): Refusal | undefined => {
  const command = deps.app.command
  if (!aiLeavesComputer(setting)) return undefined
  const refused = {
    reason: "recordings.model-not-allowed",
    message: `the transcript may not go to ${modelHost(setting)}, so nothing was sent`,
    desktop: "Settings → Privacy",
  }
  if (localOnly(deps.env))
    return {
      ...refused,
      why: "local only is on, and this model is not on this computer",
      fix: `choose a model on this computer, or run: ${command} models local-only set off`,
    }
  const mode = chatSendingMode(deps.env)
  if (mode === "allowed" || (mode === "ask" && deps.sendAllowed)) return undefined
  return {
    ...refused,
    why:
      mode === "denied"
        ? "sending conversations to a model outside this computer is denied"
        : "sending conversations to a model outside this computer asks first, and nobody can answer here",
    fix: `${chatSendingCommand(command, "allowed")}${mode === "ask" ? ", or run the rule yourself with --yes" : ""}`,
  }
}

/** The recordings a rule would take now, oldest first. */
export const matching = async (
  deps: Pick<RunnerDeps, "store">,
  rule: StoredRecordingRule,
  options: RunOptions = {},
): Promise<{ subject: () => Promise<Subject | undefined>; recording: StoredRecording }[]> => {
  const body = rule.body as RuleBody
  const { store } = deps
  const sources = await sourcesOf(store, body)
  const sourceOf = (accountId: number) => sources.find((one) => one.accountIds.includes(accountId)) as Source
  const found =
    options.meetingId === undefined
      ? store.recordingOutcomes.recordings({
          ruleId: rule.id,
          accountIds: sources.flatMap((one) => one.accountIds),
          since: options.since ?? rule.createdAt,
          ...(options.again ? { finished: true } : {}),
        })
      : [store.recordingOutcomes.recording({ meetingId: options.meetingId })].filter(
          (one): one is StoredRecording => one !== undefined && sourceOf(one.accountId) !== undefined,
        )
  const match = body.match ?? {}
  return found
    .filter((one) => options.knownBy === undefined || one.createdAt <= options.knownBy)
    .filter((one) => options.meetingId !== undefined || leftOutBy(match, one) === undefined)
    .map((recording) => ({
      recording,
      subject: async () => {
        const subject = await subjectOf(store, recording, sourceOf(recording.accountId))
        return options.meetingId === undefined && leftOutByPeople(match, subject) ? undefined : subject
      },
    }))
}

/** How many of them the rule takes; reads each recording's people only when the rule's filter asks about them. */
export const takenOf = async (rule: StoredRecordingRule, queue: Awaited<ReturnType<typeof matching>>) => {
  const { client, participants } = (rule.body as RuleBody).match ?? {}
  if (!client && !participants?.length) return queue.map((one) => one.recording)
  const taken: StoredRecording[] = []
  for (const one of queue) if (await one.subject()) taken.push(one.recording)
  return taken
}

/** A step's whole request, with about how many tokens it takes. */
export const requestOf = async (
  store: MessageStore,
  rule: StoredRecordingRule,
  step: RuleStep,
  subject: Subject,
  outputs: Record<string, StepOutput>,
) => {
  const wanted = (rule.body as RuleBody).language ?? "call"
  const language = wanted === "call" ? (transcriptOf(subject).language ?? "en").slice(0, 2) : wanted
  const body = promptBody(store.templates, step.prompt, language)
  if (body === undefined) throw new Error(`there is no prompt ${step.prompt}`)
  const shipped = builtInPrompt(promptKey(step.prompt))
  const system = stepSystem(step, wanted)
  const prompt = await renderPrompt(body, promptView(store, rule.id, subject, outputs, step.max_chars))
  return {
    system,
    prompt,
    version: promptVersion(body, shipped && (shipped.bodies[language as "en" | "ru"] ?? shipped.bodies.en)),
    tokens: tokensOf(system) + tokensOf(prompt) + ANSWER_TOKENS,
  }
}

/** Calls the step's model once; a refusal, an unreachable address and an unusable answer each say what to do. */
export const askModel = async (
  deps: RunnerDeps,
  setting: AiSetting,
  step: RuleStep,
  request: { system: string; prompt: string },
): Promise<{ output: StepOutput | { problem: string }; tokens: number; cost: number | null }> => {
  const reader = aiTextReaderFor(setting, deps)
  if ("refused" in reader)
    throw new CliError("configuration_error", `no API key is stored for ${modelHost(setting)}`, {
      reason: reader.refused,
    })
  const answer = await reader.answer({
    purpose: "recordings",
    system: request.system,
    prompt: request.prompt,
    maxTokens: 4096,
  })
  // A local model often counts nothing; an estimate keeps the daily limit true for it.
  const usage = answer.usage ?? {
    input: tokensOf(request.system) + tokensOf(request.prompt),
    output: tokensOf(answer.text),
  }
  return {
    output: parseOutput(step.output, answer.text),
    tokens: usage.input + usage.output,
    cost: reader.leavesComputer ? (answer.usage ? costOf(usage, setting) : null) : 0,
  }
}

/** `passing`: the next run may not meet it; two in a row end the run instead of failing every recording. */
const whyOf = (error: unknown, setting: AiSetting) => {
  const at = `${modelName(setting)} at ${modelHost(setting)}`
  if (!(error instanceof CliError)) return { why: `${at}: ${(error as Error).message}`, passing: false }
  const { reason, status } = (error.details ?? {}) as { reason?: string; status?: number }
  if (error.code === "rate_limited") return { why: `${at} says its rate limit is reached`, passing: true }
  if (reason === "ai.key-missing") return { why: `no API key is stored for ${modelHost(setting)}`, passing: true }
  if (reason === "model.key-rejected") return { why: `${at} refused the API key`, passing: true }
  if (reason === "model.unreachable") return { why: `${at} did not answer`, passing: true }
  if (reason === "model.empty-answer") return { why: `${at} answered with nothing`, passing: false }
  return {
    why: status ? `${at} answered with HTTP ${status}` : `${at}: ${error.message}`,
    // A keyring that is locked now is a `configuration_error`, and it opens when the owner signs in.
    passing: error.code === "configuration_error" || status === 402 || (status ?? 0) >= 500,
  }
}

/** Runs one rule over the recordings it takes; `deps.store` is open and no other run works at the same time. */
export const runRule = async (
  deps: RunnerDeps,
  rule: StoredRecordingRule,
  options: RunOptions = {},
): Promise<RuleRun> => {
  const { store, now } = deps
  const outcomes = store.recordingOutcomes
  const body = rule.body as RuleBody
  const command = deps.app.command
  const name = ruleArgument(rule.name)
  const run: RuleRun = {
    rule: rule.name,
    done: [],
    failed: [],
    skipped: [],
    waiting: [],
    tokens: 0,
    cost_usd: 0,
    stopped: null,
    failures: [],
  }
  const lookup = crmLookupOf(deps.system, deps.env)
  const againCommand = (recording: StoredRecording) =>
    `${command} recordings rules run ${name} --meeting ${recordingRef(recording)}`

  const failureOf = (
    subject: Subject | undefined,
    step: string | null,
    given: Omit<RecordingFailure, "rule" | "recording" | "step" | "desktop"> & { desktop?: string },
  ): RecordingFailure => ({
    rule: rule.name,
    recording: subject ? recordingName(subject.recording) : null,
    step,
    desktop: `Recordings → Rules → ${rule.name}`,
    ...given,
  })

  const redo = new Map<string, number>()
  /** Step rows up to this id are made again: all there are with `again`, and what an interrupted `again` left. */
  const redoUntil = (recording: StoredRecording): number => {
    const known = redo.get(recording.key)
    if (known !== undefined) return known
    const latest = outcomes.latest(rule.id, recording.key)
    const marker = latest.find((one) => one.kind === "recording")
    const left = (marker?.output as { redo_until?: number } | null | undefined)?.redo_until ?? 0
    const until = options.again ? latest.reduce((most, one) => Math.max(most, one.id), 0) : left
    redo.set(recording.key, until)
    return until
  }

  const checkLimits = (subject: Subject, step: RuleStep, needs: number) => {
    const { tokens_per_run: perRun, tokens_per_day: perDay } = body.limits
    const limited = (limit: "tokens_per_run" | "tokens_per_day", used: number, max: number, waiting = 1) =>
      limitFailure({ command, rule: rule.name, limit, used, max, needs, waiting, now: now() })
    for (const [limit, max] of [
      ["tokens_per_run", perRun],
      ["tokens_per_day", perDay],
    ] as const)
      if (needs > max)
        throw new Failed({
          ...limited(limit, 0, max),
          recording: recordingName(subject.recording),
          step: step.id,
          message: `the recording alone is over the limit ${limit} (about ${needs.toLocaleString("en-US")} of ${max.toLocaleString("en-US")} tokens)`,
          next: `the other recordings go on; once the limit is higher, run: ${againCommand(subject.recording)}`,
        })
    const today = outcomes.tokensSince(rule.id, lastMidnight(now()))
    if (today + needs > perDay) throw new Stopped((waiting) => limited("tokens_per_day", today, perDay, waiting))
    if (run.tokens + needs > perRun)
      throw new Stopped((waiting) => limited("tokens_per_run", run.tokens, perRun, waiting))
  }

  let transcribed = 0
  let untranscribed = 0
  /** A transcript the source can still make or send; tried at most once an hour. */
  const transcribe = async (subject: Subject, latest: RecordingOutcome[]): Promise<Subject> => {
    const { recording, source } = subject
    if (!body.transcribe.when_missing || !canTranscribe(source.tool)) return subject
    const earlier = latest.find((one) => one.kind === "step" && one.what === TRANSCRIBE)
    if (earlier && !options.meetingId && now() - earlier.updatedAt < HOUR) return subject
    // Each try may take half an hour, and a missing speech model fails them all alike.
    if (untranscribed >= 2 || transcribed >= body.limits.recordings_per_run) return subject
    transcribed += 1
    const failed = await transcribeAtSource(deps.system, deps.env, source, recording.externalId)
    const again = await subjectOf(store, recording, source)
    const error = transcriptOf(again).text
      ? null
      : { why: failed?.why ?? `${source.tool} made no transcript`, ...(failed?.fix ? { fix: failed.fix } : {}) }
    untranscribed = error ? untranscribed + 1 : 0
    const row = { status: error ? ("failed" as const) : ("done" as const), error, meetingId: recording.meetingId }
    if (earlier) outcomes.change(earlier.id, row)
    else outcomes.add({ ruleId: rule.id, recordingKey: recording.key, kind: "step", what: TRANSCRIBE, ...row })
    return again
  }

  const noSummary = ({ recording, source }: Subject, step: RuleStep, deadline: number): Failed =>
    new Failed(
      failureOf({ recording } as Subject, step.id, {
        reason: "recordings.no-summary",
        message: `${source.tool} sent no summary of it`,
        why: "the step uses the provider's own summary, and there is none yet",
        fix: `${source.tool} ${source.profile} ${source.tool === "mail" ? "sync" : "meetings sync"}`,
        next:
          now() < deadline
            ? `WireCat looks again in each run until ${new Date(deadline).toISOString()}`
            : `once it has one, run: ${againCommand(recording)}`,
      }),
      now() < deadline ? "waiting" : "skipped",
    )

  const noTranscript = (subject: Subject, deadline: number): Failed => {
    const { recording, source } = subject
    const tried = outcomes
      .latest(rule.id, recording.key)
      .find((one) => one.what === TRANSCRIBE && one.status === "failed")?.error as { why?: string; fix?: string } | null
    const make = canTranscribe(source.tool)
      ? transcribeCommand(source.tool, source.profile, recording.externalId)
      : `${source.tool} ${source.profile} meetings sync`
    return new Failed(
      failureOf(subject, null, {
        reason: tried ? "recordings.transcription-failed" : "recordings.no-transcript",
        message: tried ? `${source.tool} could not transcribe it` : "it has no transcript",
        why: tried?.why ?? `${source.tool} gave no transcript in ${body.transcribe.wait_hours} hours`,
        fix: tried?.fix ?? make,
        next:
          now() < deadline
            ? `WireCat looks again in each run until ${new Date(deadline).toISOString()}`
            : `once it has one, run: ${againCommand(recording)}`,
      }),
      now() < deadline ? "waiting" : "skipped",
    )
  }

  const runStep = async (
    subject: Subject,
    step: RuleStep,
    outputs: Record<string, StepOutput>,
    earlier: RecordingOutcome | undefined,
  ): Promise<StepOutput> => {
    const { recording } = subject
    const base = { ruleId: rule.id, recordingKey: recording.key, kind: "step" as const, what: step.id }
    const keep = (row: Parameters<typeof outcomes.change>[1] & Pick<RecordingOutcome, "status">) => {
      // A failure met again replaces its row, so an address that is down all night leaves one.
      if (earlier?.status === "failed" && row.status === "failed" && !earlier.tokens && !row.tokens)
        outcomes.change(earlier.id, row)
      else outcomes.add({ ...base, meetingId: recording.meetingId, ...row })
    }
    const request = await requestOf(store, rule, step, subject, outputs).catch((error: Error) => {
      throw new Failed(
        failureOf(subject, step.id, {
          reason: "recordings.prompt-failed",
          message: `the prompt ${step.prompt} could not be filled in`,
          why: error.message,
          fix: `${command} templates show ${promptKey(step.prompt)}`,
          next: `once the prompt is corrected, run: ${againCommand(recording)}`,
          desktop: `Recordings → Prompts → ${step.prompt}`,
        }),
      )
    })
    if (agentWrites(step, deps)) {
      // The agent reads what a model would have been given, so its answer follows the same prompt.
      if (earlier?.status !== "pending")
        outcomes.add({
          ...base,
          meetingId: recording.meetingId,
          status: "pending",
          promptVersion: request.version,
          output: { system: request.system, prompt: request.prompt, shape: step.output },
        })
      throw new Failed(
        failureOf(subject, step.id, {
          reason: "recordings.agent-pending",
          message: "it waits for your agent",
          why:
            step.model === "agent"
              ? "the step is written by your own agent, not by a model WireCat calls"
              : `no AI model is set, so your own agent writes the step; for a model instead: ${command} models ai set <provider> --model <model>`,
          fix: `your agent reads the prompt in ${command} recordings show ${recordingRef(recording)}, then writes the answer: ${command} recordings update ${recordingRef(recording)} ${name} ${step.id} --file <answer>`,
          next: "the rule goes on in the first run after the agent wrote it",
        }),
        "waiting",
      )
    }
    const { setting, refusal } = modelOf(step, deps)
    if (refusal)
      throw new Stopped((waiting) =>
        failureOf(undefined, step.id, {
          ...refusal,
          next: `${waiting === 1 ? "1 recording waits" : `${waiting} recordings wait`}, and the next run tries again`,
        }),
      )
    checkLimits(subject, step, request.tokens)
    const model = modelName(setting)
    const made = { promptVersion: request.version, model }
    let answer: Awaited<ReturnType<typeof askModel>>
    try {
      answer = await askModel(deps, setting, step, request)
    } catch (error) {
      if (deps.signal?.aborted) throw error
      const { why, passing } = whyOf(error, setting)
      const failure = failureOf(subject, step.id, {
        reason: "recordings.model-failed",
        message: "the model gave no answer",
        why,
        fix: `${command} models ai check`,
        next: passing
          ? "the recording waits, and the next run tries again"
          : `the other recordings go on; to try this one again, run: ${againCommand(recording)}`,
        desktop: "Settings → AI model",
      })
      keep({ status: "failed", error: { ...failure }, ...made })
      throw new Failed(failure, passing ? "waiting" : "failed")
    }
    run.tokens += answer.tokens
    run.cost_usd = answer.cost === null || run.cost_usd === null ? null : run.cost_usd + answer.cost
    const spent = { ...made, tokens: answer.tokens, cost: answer.cost }
    if ("problem" in answer.output) {
      const failure = failureOf(subject, step.id, {
        reason: "recordings.answer-invalid",
        message: `the model's answer is not a ${step.output}`,
        why: `${model}: ${answer.output.problem}`,
        fix: `${command} templates edit ${promptKey(step.prompt)} --file <file>, or choose another model for the step`,
        next: `the other recordings go on; to try this one again, run: ${againCommand(recording)}`,
        desktop: `Recordings → Prompts → ${step.prompt}`,
      })
      keep({ status: "failed", error: { ...failure }, ...spent })
      throw new Failed(failure)
    }
    outcomes.saveOutput(
      recording.meetingId,
      outputSource(rule.id, step.id),
      storedOutput(answer.output, { rule: rule.name, step: step.id, prompt: step.prompt, ...made }),
    )
    keep({ status: "done", output: answer.output, ref: outputSource(rule.id, step.id), ...spent })
    return answer.output
  }

  const fromProvider = (subject: Subject, step: RuleStep): StepOutput | undefined => {
    const summary = step.provider_summary && providerSummaryOf(subject)
    if (!summary) return undefined
    const output: StepOutput =
      step.output === "note"
        ? { shape: "note", overview: summary.overview ?? summary.content ?? "", next_steps: summary.nextSteps }
        : { shape: "text", text: summary.content ?? summary.overview ?? "" }
    const { recording } = subject
    outcomes.saveOutput(
      recording.meetingId,
      outputSource(rule.id, step.id),
      storedOutput(output, { rule: rule.name, step: step.id, from: summary.source }),
    )
    outcomes.add({
      ruleId: rule.id,
      recordingKey: recording.key,
      meetingId: recording.meetingId,
      kind: "step",
      what: step.id,
      status: "done",
      output,
      model: summary.source,
      ref: outputSource(rule.id, step.id),
    })
    return output
  }

  const process = async (first: Subject): Promise<void> => {
    let subject = first
    const { recording } = subject
    const latest = outcomes.latest(rule.id, recording.key)
    const old = redoUntil(recording)
    const deadline = recording.createdAt + body.transcribe.wait_hours * HOUR
    const outputs: Record<string, StepOutput> = {}
    for (const step of body.steps) {
      const earlier = latest.find((one) => one.kind === "step" && one.what === step.id)
      if (earlier?.status === "done" && earlier.id > old) {
        outputs[step.id] = earlier.output as StepOutput
        continue
      }
      const given = fromProvider(subject, step)
      if (given) {
        outputs[step.id] = given
        continue
      }
      if (step.provider_summary === "only" || (step.provider_summary === "use" && now() < deadline))
        throw noSummary(subject, step, deadline)
      if (!transcriptOf(subject).text) subject = await transcribe(subject, latest)
      if (!transcriptOf(subject).text) throw noTranscript(subject, deadline)
      outputs[step.id] = await runStep(subject, step, outputs, earlier)
    }
    for (const destination of body.deliver) await deliver(subject, destination, outputs, latest, old)
  }

  const deliveryRow = (recording: StoredRecording, what: string) => ({
    ruleId: rule.id,
    recordingKey: recording.key,
    meetingId: recording.meetingId,
    kind: "delivery" as const,
    what,
  })

  /** Each write once: one that failed or may have happened waits for `retry`, and only a file is written again. */
  const deliver = async (
    subject: Subject,
    destination: RuleDestination,
    outputs: Record<string, StepOutput>,
    latest: RecordingOutcome[],
    old: number,
  ) => {
    const { recording } = subject
    const name = destinationName(destination)
    const earlierOf = (what: string) =>
      latest.find((one) => one.kind === "delivery" && one.what === what && one.status !== "skipped")
    // A comment, a task or a page is never posted again: made again, the outputs could post a second one.
    const posted = latest.some(
      (one) =>
        one.kind === "delivery" && one.status !== "skipped" && (one.what === name || one.what.startsWith(`${name}:`)),
    )
    if (posted && destination.to !== "folder") return
    const plan = await planned(store, { name: rule.name, body }, destination, subject, outputs, lookup)
    const skipped = latest.find((one) => one.kind === "delivery" && one.what === name && one.status === "skipped")
    if (!Array.isArray(plan)) {
      const { failed, ...why } = plan
      const error = {
        message: "not sent; the outputs stay on the recording in WireCat",
        ...why,
        // Done steps are kept, so this sends without calling a model again.
        next: `once fixed: ${command} recordings rules run ${ruleArgument(rule.name)} --meeting ${recordingRef(recording)}`,
      }
      if (skipped) outcomes.change(skipped.id, { error })
      else outcomes.add({ ...deliveryRow(recording, name), status: "skipped", error })
      // The CRM did not answer: a passing fault the owner must hear of, as the recording is not taken again by itself.
      if (failed)
        run.failures.push(
          failureOf(subject, null, {
            reason: "recordings.delivery-failed",
            message: `${name} did not take the outputs`,
            why: error.why,
            fix: error.fix,
            next: error.next,
          }),
        )
      return
    }
    // The writes below carry their own rows; the skip they follow no longer holds.
    if (skipped) outcomes.change(skipped.id, { status: "done", error: null })
    for (const planned of plan) {
      const earlier = earlierOf(planned.what)
      const rewrite = planned.to === "folder" && earlier?.status === "done" && earlier.id <= old && earlier.ref
      if (earlier && !rewrite) continue
      const write = rewrite ? { ...planned, replaces: rewrite } : planned
      if (body.ask_first) {
        outcomes.add({ ...deliveryRow(recording, write.what), status: "proposed", output: write })
        continue
      }
      const sent = await sendWrite(recording, write)
      if (sent) run.failures.push(failureOf(subject, null, sent))
    }
  }

  const sendWrite = async (recording: StoredRecording, write: Write) => {
    const row = outcomes.add({ ...deliveryRow(recording, write.what), status: "outcome_unknown", output: write })
    const { written } = await sendRow(store, deps.system, deps.env, row, write)
    if (written.status === "done") return undefined
    return deliveryFailure({ command, recording, what: write.what, written })
  }

  const finish = (recording: StoredRecording, ended: Ended, failure?: RecordingFailure) => {
    const marker = outcomes.latest(rule.id, recording.key).find((one) => one.kind === "recording")
    const row = {
      status: ended === "waiting" ? ("pending" as const) : ended,
      meetingId: recording.meetingId,
      error: failure ? { ...failure } : null,
      output: ended === "waiting" ? { redo_until: redoUntil(recording) } : null,
    }
    if (marker) outcomes.change(marker.id, row)
    else outcomes.add({ ruleId: rule.id, recordingKey: recording.key, kind: "recording", what: "recording", ...row })
  }

  const queue = await matching(deps, rule, options)
  for (const source of await sourcesOf(store, body))
    if (!source.known)
      run.failures.push(
        failureOf(undefined, null, {
          reason: "recordings.source-unavailable",
          message: `${source.tool} ${source.profile} cannot be read`,
          why: `${source.tool} has no profile "${source.profile}" in WireCat any more`,
          fix: `${source.tool} ${source.profile} session start`,
          next: "the rule goes on with its other sources",
        }),
      )
  const stop = async (index: number, failure: (waiting: number) => RecordingFailure) => {
    for (const recording of await takenOf(rule, queue.slice(index))) {
      finish(recording, "waiting")
      run.waiting.push(recordingRef(recording))
    }
    run.stopped = failure(run.waiting.length)
  }
  // Marked before the first one is made again, so a run killed halfway is finished by the next.
  if (options.again) for (const recording of await takenOf(rule, queue)) finish(recording, "waiting")
  let taken = 0
  let unanswered = 0
  for (const [index, one] of queue.entries()) {
    deps.signal?.throwIfAborted()
    const subject = await one.subject()
    if (!subject) continue
    if (taken >= body.limits.recordings_per_run) {
      const max = body.limits.recordings_per_run
      await stop(index, (waiting) =>
        limitFailure({ command, rule: rule.name, limit: "recordings_per_run", used: taken, max, waiting, now: now() }),
      )
      break
    }
    const ref = recordingRef(one.recording)
    try {
      await process(subject)
      finish(one.recording, "done")
      run.done.push(ref)
      taken += 1
      unanswered = 0
    } catch (error) {
      if (error instanceof Stopped) {
        await stop(index, error.failure)
        break
      }
      if (!(error instanceof Failed)) throw error
      const { failure, status } = error
      const noAnswer = status === "waiting" && failure.reason === "recordings.model-failed"
      run[status].push(ref)
      // A recording that only waits its turn is no failure, unless the owner asked about this one.
      if (status !== "waiting" || noAnswer || options.meetingId !== undefined) run.failures.push(failure)
      finish(one.recording, status, failure)
      if (status !== "waiting") taken += 1
      unanswered = noAnswer ? unanswered + 1 : 0
      if (unanswered >= 2) {
        await stop(index + 1, () => failure)
        break
      }
    }
  }
  return run
}

/** No step id: those are letters, digits and dashes. */
export const TRANSCRIBE = ":transcribe"
