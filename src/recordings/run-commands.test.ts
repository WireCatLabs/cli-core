import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { CliError, memoryKeyring } from "@wirecat/cli-base"
import { Command } from "commander"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_INPUT_MAX_CHARS, scheduleFile } from "../background/schedules.js"
import type { Ran, ServerSystem } from "../background/system.js"
import { outputFor, provide } from "../cli/context.js"
import type { Body } from "../cli/envelope.js"
import { scheduleCommandFor, scheduleState } from "../cli/schedule/schedule-command.js"
import { acquireLock } from "../files/lock.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import { aiSettingOf, aiSettingPath, writeAiSetting } from "../models/ai.js"
import { writeChatSending } from "../models/chat-sending.js"
import { showMeetingEntry } from "../services/listings.js"
import { openStore } from "../store/store.js"
import { recordingsAgentHooks, recordingsAgentInput, stepsWaitingFor } from "./agent-input.js"
import { recordingsCommand } from "./rules-command.js"

const app = { command: "fixture", appName: "fixture", envPrefix: "FIXTURE", description: "synthetic", version: "1.0.0" }
const START = Date.parse("2026-12-03T20:40:00Z")
const HOUR = 3_600_000

const RULE = {
  sources: [{ tool: "beeline", profile: "work" }],
  match: { kind: "call", min_seconds: 60 },
  steps: [
    { id: "summary", prompt: "call-summary", output: "note" },
    { id: "todo", prompt: "action-items", output: "tasks" },
  ],
}

beforeEach(() => {
  vi.stubEnv("TZ", "UTC")
  vi.useFakeTimers({ toFake: ["Date"], now: START })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

type Answer = string | { status: number } | Error

const noteOrTasks = (prompt: string) =>
  prompt.includes('"tasks"')
    ? '{"tasks": [{"title": "Send the quote", "due": "2026-12-04", "assignee": null}]}'
    : '{"overview": "The client asked for a quote.", "next_steps": ["Send the quote"]}'

const BEELINE = { tool: "beeline", provider: "beeline", account: "acme-test-pbx" }

const fixture = async ({
  model = (prompt: string): Answer => noteOrTasks(prompt),
  usage = 1_000,
  source = BEELINE,
} = {}) => {
  const root = mkdtempSync(join(tmpdir(), "recordings-run-"))
  const env: NodeJS.ProcessEnv = {
    WIRECAT_STATE_DIR: root,
    WIRECAT_CONFIG_DIR: join(root, "wirecat"),
    FIXTURE_STATE_DIR: join(root, "state"),
    FIXTURE_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "store.db"),
    HOME: root,
    PATH: root,
  }
  const local = { provider: "openai", model: "synthetic", baseUrl: "http://127.0.0.1:9/v1" }
  writeAiSetting(aiSettingPath(env), aiSettingOf(local))
  const signIn = async (store: Awaited<ReturnType<typeof openStore>>) => {
    const key = { provider: source.provider, account: source.account }
    const accountId = await store.accounts.saveAccount(key, { name: null })
    await store.accounts.saveProfile(source.tool, "work", key)
    return accountId
  }
  const store = await openStore({ env })
  await signIn(store)
  await store.close()
  const call = async (
    id: string,
    {
      text = "I need a quote.",
      seconds = 300,
      meeting = {},
    }: { text?: string; seconds?: number; meeting?: { metadata?: Record<string, unknown>; timezone?: string } } = {},
  ) => {
    const sample = sampleMeeting()
    delete sample.meeting.series
    const { chat: _, summaries: __, ...input } = sample
    const [row] = input.transcripts[0].rows
    const store = await openStore({ env })
    try {
      const accountId = await signIn(store)
      const saved = await store.meetings.saveMeeting({
        ...input,
        now: Date.now(),
        meeting: {
          ...input.meeting,
          accountId,
          externalId: id,
          title: `Call ${id}`,
          startedAt: Date.now(),
          durationMs: seconds * 1000,
          direction: "in",
          clientPhone: "+15550100",
          ...meeting,
        } as typeof input.meeting,
        participants: [
          {
            ...input.participants[0],
            identity: {
              provider: source.provider,
              externalId: "phone:+15550100",
              name: "Casey Client",
              metadata: null,
            },
            displayName: "Casey Client",
            email: null,
            role: "client",
            externalId: null,
          },
        ],
        transcripts: text ? [{ ...input.transcripts[0], rows: [{ ...row, speakerName: "Casey Client", text }] }] : [],
      })
      return `meeting:${accountId}/${saved.meeting.id}`
    } finally {
      await store.close()
    }
  }
  const asked: string[] = []
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const prompt = String(init?.body)
    asked.push(prompt)
    const answer = model(JSON.stringify(JSON.parse(prompt)).replaceAll('\\"', '"'))
    if (answer instanceof Error) throw answer
    if (typeof answer !== "string") return new Response("{}", { status: answer.status })
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: answer } }],
      usage: { total_tokens: usage, prompt_tokens: usage - 100, completion_tokens: 100 },
    })
  }) as typeof globalThis.fetch
  const ran: string[][] = []
  const fed: (string | undefined)[] = []
  const looked: (string | undefined)[] = []
  const machine: { answer: (argv: string[]) => Ran | Promise<Ran>; find: (argv: string[]) => Ran } = {
    answer: () => ({ code: 0, stdout: "", stderr: "" }),
    // A CRM CLI from before `records lookup`, as commander refuses it.
    find: () => ({
      code: 2,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "validation_error", message: "unknown command 'records'" } }),
    }),
  }
  const system: ServerSystem = {
    platform: "linux",
    uid: 501,
    entry: ["/usr/bin/node", "/opt/fixture.js"],
    run: async (argv, _env, options) => {
      // Saving a rule asks each CRM's CLI what it takes (rules-command.test.ts covers that); these tests count sends.
      if (argv[1] === "commands") return { code: 1, stdout: "", stderr: "" }
      if (argv[2] === "records") {
        looked.push(options?.input)
        return machine.find(argv)
      }
      ran.push(argv)
      fed.push(options?.input)
      return machine.answer(argv)
    },
    spawn: () => 0,
    pause: async () => {},
  }
  const keyring = memoryKeyring()
  const answers: Body[] = []
  const lines: string[] = []
  const stdin: { text?: string } = {}
  // A host gives the recordings agent's gate by handing scheduleCommandFor the hooks; without them its schedule agent
  // has no --on-pending-recordings.
  const host = { gated: false }
  const run = async (...words: string[]) => {
    const program = new Command("fixture").exitOverride()
    program.addCommand(
      scheduleCommandFor({
        app,
        context: (command) => ({ ...outputFor(command), env, profile: "" }),
        ...(host.gated ? recordingsAgentHooks(app, env) : {}),
      }),
    )
    program.addCommand(
      recordingsCommand(app, {
        env: () => env,
        output: (body) => answers.push(body),
        diagnostic: (line) => lines.push(line),
        fetch,
        keyring,
      }).exitOverride(),
    )
    const input = stdin.text === undefined ? {} : { stdin: Readable.from([stdin.text]) }
    provide(program, { app, env, system, ...input } as unknown as Parameters<typeof provide>[1])
    await program.parseAsync(["recordings", ...words], { from: "user" })
    const last = answers.at(-1) as {
      item?: Record<string, unknown>
      items?: Record<string, unknown>[]
      page?: Record<string, unknown>
      next?: { args?: Record<string, unknown> }[]
    }
    return last
  }
  const failure = async (...words: string[]) => {
    try {
      await run(...words)
    } catch (error) {
      return error as Error & { code: string; details: Record<string, unknown> }
    }
    throw new Error(`${words.join(" ")} did not fail`)
  }
  const rule = async (body: object = RULE, name = "sales calls") => {
    const file = join(root, "rule.json")
    writeFileSync(file, JSON.stringify(body))
    await run("rules", "create", name, "--file", file)
  }
  const logOf = async (ref: string) => {
    const rules = (await run("show", ref)).item?.rules as { log: Record<string, unknown>[] }[]
    return rules.flatMap((one) => one.log)
  }
  return { root, env, call, run, rule, failure, logOf, asked, lines, ran, fed, machine, stdin, host, looked }
}

describe("recordings rules run", () => {
  it("makes each step's output once, keeps it on the recording and shows the run log", async () => {
    const { call, run, rule, asked, logOf } = await fixture()
    await rule()
    const ref = await call("a")
    await call("short", { seconds: 5 })
    const first = await run("rules", "run")
    expect(first.items?.[0]).toMatchObject({
      rule: "sales calls",
      done: [ref],
      failures: [],
      tokens: 2_000,
      stopped: null,
    })
    expect(asked).toHaveLength(2)
    expect(asked[0]).toContain("Casey Client: I need a quote.")

    await run("rules", "run")
    expect(asked).toHaveLength(2)

    const list = await run("list")
    expect(list.items).toEqual([
      expect.objectContaining({ ref, status: "done", steps: { summary: "done", todo: "done" }, tokens: 2_000 }),
    ])
    expect((await logOf(ref))[0]).toMatchObject({
      what: "summary",
      model: "openai/synthetic",
      prompt_version: "shipped",
      output: { overview: "The client asked for a quote." },
    })
  })

  it("makes the outputs again with --replace, with the earlier output as context for the client's next call", async () => {
    const { call, run, rule, asked, logOf } = await fixture()
    await rule()
    const ref = await call("a")
    await run("rules", "run")
    await run("rules", "run", "sales calls", "--meeting", ref, "--replace")
    expect(asked).toHaveLength(4)
    const log = await logOf(ref)
    expect(log.filter((one) => one.what === "summary").map((one) => one.attempt)).toEqual([1, 2])
  })

  it("goes on in the background with an older recording and a --replace that a limit interrupted", async () => {
    const { call, run, rule, failure, asked } = await fixture({ usage: 9_000 })
    const old = await call("old")
    vi.setSystemTime(START + HOUR / 60)
    await rule({ ...RULE, limits: { tokens_per_day: 10_000 } })
    expect((await failure("rules", "run", "sales calls", "--since", "1d")).code).toBe("rate_limited")
    expect((await run("status")).item).toMatchObject({ rules: [{ waiting: 1 }] })
    expect((await run("list")).items).toEqual([expect.objectContaining({ ref: old, status: "waiting" })])
    vi.setSystemTime(START + 4 * HOUR)
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [old] })
    expect(asked).toHaveLength(2)

    vi.setSystemTime(START + 28 * HOUR)
    expect((await failure("rules", "run", "sales calls", "--meeting", old, "--replace")).code).toBe("rate_limited")
    expect(asked).toHaveLength(3)
    vi.setSystemTime(START + 52 * HOUR)
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [old] })
    expect(asked).toHaveLength(4)
  })

  it("stops at the daily token limit with the numbers, the reset time and the command that raises it", async () => {
    const { call, run, rule, failure, lines } = await fixture({ usage: 9_000 })
    await rule({ ...RULE, limits: { tokens_per_day: 19_000 } })
    const done = await call("a")
    const waits = await call("b")
    const { items } = await run("rules", "run")
    expect(items?.[0]).toMatchObject({ done: [done], waiting: [waits] })
    const text = lines.at(-1) as string
    expect(text).toMatch(
      /^Rule "sales calls": daily token limit reached \(18,000 of 19,000 tokens used today\)\nWhy: the next step needs about 1,\d{3} tokens, which would go over 19,000\n/,
    )
    expect(text).toContain('Fix: fixture recordings rules update "sales calls" --field tokens_per_day=38000')
    expect(text).toContain("Next: 1 recording waits and runs after the limit resets at 00:00 (in 3 h 20 min)")

    const error = await failure("rules", "run", "sales calls")
    expect(error).toMatchObject({
      code: "rate_limited",
      details: {
        reason: "recordings.limit-reached",
        limit: { limit: "tokens_per_day", used: 18_000, max: 19_000, resets_at: "2026-12-04T00:00:00.000Z" },
      },
    })

    vi.setSystemTime(START + 4 * HOUR)
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [waits] })
  })

  it("stops at each limit of one run and goes on in the next", async () => {
    const { call, run, rule, lines } = await fixture({ usage: 4_000 })
    await rule({ ...RULE, limits: { recordings_per_run: 1 } })
    const first = await call("a")
    const second = await call("b")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [first], waiting: [second] })
    expect(lines.at(-1)).toContain("recordings limit of one run reached (1 of 1 recordings used in this run)")
    expect(lines.at(-1)).toContain("--field recordings_per_run=2")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [second] })

    await run("rules", "update", "sales calls", "--field", "tokens_per_run=5000", "--field", "recordings_per_run=20")
    const third = await call("c")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [], waiting: [third] })
    expect(lines.at(-1)).toContain("token limit of one run reached (4,000 of 5,000 tokens used in this run)")
    expect(lines.at(-1)).toContain("Next: 1 recording waits and runs in the next run")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [third] })
  })

  it("leaves out a recording too long for the limits, names it, and goes on with the others", async () => {
    const { call, run, rule, lines } = await fixture()
    await rule({ ...RULE, limits: { tokens_per_run: 4_000 } })
    const long = await call("long", { text: "word ".repeat(5_000) })
    const short = await call("short")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ failed: [long], done: [short] })
    expect(lines.at(-1)).toContain(`${long} of 2026-12-03 20:40, step summary: the recording alone is over the limit`)
    expect(lines.at(-1)).toContain(`fixture recordings rules run "sales calls" --meeting ${long}`)
  })

  it("says what is wrong with an unusable answer, then redoes only that step", async () => {
    let broken = true
    const { call, run, rule, failure, asked } = await fixture({
      model: (prompt) => (broken && prompt.includes('"tasks"') ? "no tasks, sorry" : noteOrTasks(prompt)),
    })
    await rule()
    const ref = await call("a")
    const error = await failure("rules", "run", "sales calls")
    expect(error.details.reason).toBe("recordings.answer-invalid")
    expect(error.message).toContain(`beeline ${ref} of 2026-12-03 20:40, step todo: the model's answer is not a tasks`)
    expect(error.message).toContain("the answer is not the JSON the step asked for")
    expect(error.message).toContain("fixture templates edit prompt/action-items")
    expect((await run("list", "status:failed")).items).toHaveLength(1)
    broken = false
    expect((await run("rules", "run", "sales calls", "--meeting", ref)).items?.[0]).toMatchObject({ done: [ref] })
    expect(asked).toHaveLength(3)
  })

  it("keeps recordings waiting while the model does not answer, and ends the run after two", async () => {
    let down = true
    const { call, run, rule, failure, lines, asked } = await fixture({
      model: (prompt) => (down ? new Error("connect ECONNREFUSED") : noteOrTasks(prompt)),
    })
    await rule()
    const refs = [await call("a"), await call("b"), await call("c")]
    const error = await failure("rules", "run")
    expect(asked).toHaveLength(2)
    expect(error.message).toContain("openai/synthetic at 127.0.0.1:9 did not answer")
    expect(lines.filter((line) => line.includes("did not answer"))).toHaveLength(1)
    expect((await run("list", "status:waiting")).items).toHaveLength(3)
    down = false
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: refs })
  })

  it("sends nothing outside this computer until the owner allows it, and says how", async () => {
    const { env, call, rule, failure, asked, run } = await fixture()
    const own = { provider: "openai", base_url: "https://llm.acme-test.org/v1", model: "m" }
    await rule({ ...RULE, steps: [{ id: "summary", prompt: "call-summary", output: "note", model: own }] })
    await call("a")
    const error = await failure("rules", "run", "sales calls")
    expect(error).toMatchObject({ code: "permission_error", details: { reason: "recordings.model-not-allowed" } })
    expect(error.message).toContain("Fix: fixture models chats set allowed")
    expect(error.message).toContain("Next: 1 recording waits")
    expect((await run("status")).item).toMatchObject({
      rules: [{ problem: expect.stringContaining("llm.acme-test.org") }],
    })
    writeChatSending(env, "denied")
    expect((await failure("rules", "run", "sales calls", "--yes")).details.reason).toBe("recordings.model-not-allowed")
    expect(asked).toHaveLength(0)
  })

  it("leaves a step on the shared model to the owner's agent while no AI model is set, and calls one once set", async () => {
    const { root, env, call, run, rule, asked, lines, logOf, failure } = await fixture()
    writeAiSetting(aiSettingPath(env), undefined)
    await rule({ ...RULE, steps: [{ id: "summary", prompt: "call-summary", output: "text" }] })
    const ref = await call("a")
    expect((await run("rules", "test", "sales calls")).item?.writers).toEqual([
      expect.objectContaining({ step: "summary", writer: "agent", model: "agent" }),
    ])
    expect(lines).toContain(
      "step summary: your agent writes it (no AI model is set; for a model instead: fixture models ai set <provider> --model <model>)",
    )
    await run("rules", "run")
    expect(asked).toHaveLength(0)
    expect((await run("list", "status:pending")).items).toEqual([
      expect.objectContaining({ ref, steps: { summary: "pending" } }),
    ])
    expect((await logOf(ref)).find((one) => one.what === "summary")?.output).toMatchObject({ shape: "text" })
    expect((await run("status")).item).toMatchObject({ agent: { steps_waiting: 1 }, rules: [{ problem: null }] })

    const answer = join(root, "answer.txt")
    writeFileSync(answer, "Asked for a quote.")
    env.CLAUDECODE = "1"
    expect((await run("update", ref, "sales calls", "summary", "--file", answer)).item).toMatchObject({
      status: "done",
      model: "claude-code",
    })
    delete env.CLAUDECODE

    writeAiSetting(
      aiSettingPath(env),
      aiSettingOf({ provider: "openai", model: "synthetic", baseUrl: "http://127.0.0.1:9/v1" }),
    )
    const next = await call("b")
    await run("rules", "run")
    expect(asked).toHaveLength(1)
    expect((await run("list")).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ ref: next, status: "done", steps: { summary: "done" } })]),
    )

    writeFileSync(aiSettingPath(env), JSON.stringify({ ai: { provider: "nope", model: "m" } }))
    await call("c")
    expect((await failure("rules", "run")).details.reason).toBe("recordings.model-not-set")
  })

  it("shows a text step's answer on the meeting, written by a model or by the agent a one-recording run names", async () => {
    const { root, env, call, run, rule, lines } = await fixture({ model: () => "The client asked for a quote." })
    await rule({ ...RULE, steps: [{ id: "note", prompt: "call-summary", output: "text" }] }, "b24 test")
    const summaryOf = async (ref: string) => {
      const store = await openStore({ env })
      try {
        return (await showMeetingEntry(store, ref, { offset: 0, limit: 1 })).summaries
      } finally {
        await store.close()
      }
    }
    const byModel = await call("a")
    await run("rules", "run")
    expect(await summaryOf(byModel)).toEqual([
      expect.objectContaining({ source: expect.stringMatching(/\/note$/), content: "The client asked for a quote." }),
    ])

    writeAiSetting(aiSettingPath(env), undefined)
    const byAgent = await call("b")
    const waits = await run("rules", "run", "b24 test", "--meeting", byAgent)
    expect(waits.items?.[0]).toMatchObject({ done: [], waiting: [byAgent], failures: [] })
    expect((waits as { meta?: unknown }).meta).toBeUndefined()
    expect(waits.next).toEqual([
      expect.objectContaining({ command: "recordings show", args: { recording: byAgent } }),
      expect.objectContaining({
        command: "recordings update",
        args: { ref: byAgent, rule: "b24 test", step: "note", file: "-" },
      }),
    ])
    expect(lines.join("\n")).toContain("step note: it waits for your agent")

    const answer = join(root, "answer.txt")
    writeFileSync(answer, "Asked for a quote by Friday.")
    await run("update", byAgent, "b24 test", "note", "--file", answer)
    expect((await summaryOf(byAgent))[0]).toMatchObject({ overview: null, content: "Asked for a quote by Friday." })
  })

  it("keeps a step with its own model away from the agent when that model cannot be used", async () => {
    const { env, call, run, rule, failure, asked } = await fixture()
    writeAiSetting(aiSettingPath(env), undefined)
    const own = { provider: "openai", model: "m" }
    await rule({ ...RULE, steps: [{ id: "summary", prompt: "call-summary", output: "note", model: own }] })
    await call("a")
    const error = await failure("rules", "run", "sales calls")
    expect(error.details.reason).not.toBe("recordings.agent-pending")
    expect(error.message).toContain("Fix: ")
    expect((await run("list", "status:pending")).items).toEqual([])
    expect(asked).toHaveLength(0)
  })

  it("asks the source's CLI for a missing transcript once an hour, then says why there is none", async () => {
    const { root, call, run, rule, ran, machine, failure } = await fixture()
    writeFileSync(join(root, "beeline"), "")
    chmodSync(join(root, "beeline"), 0o755)
    machine.answer = () => ({
      code: 0,
      stdout: '{"item":{"failed":[{"message":"the speech model is missing","fix":"beeline models download m"}]}}',
      stderr: "",
    })
    await rule()
    const ref = await call("a", { text: "" })
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ waiting: [ref], failures: [] })
    await run("rules", "run")
    expect(ran).toEqual([[join(root, "beeline"), "work", "meetings", "transcribe", 'provider_id:"a"', "--json"]])
    vi.setSystemTime(START + 25 * HOUR)
    const error = await failure("rules", "run", "sales calls")
    expect(error.details.reason).toBe("recordings.transcription-failed")
    expect(error.message).toContain("Why: the speech model is missing\nFix: beeline models download m")
    expect(ran).toHaveLength(2)
    expect((await run("list", "status:skipped")).items).toEqual([expect.objectContaining({ ref })])
    vi.setSystemTime(START + 27 * HOUR)
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [], waiting: [], failures: [] })
    expect(ran).toHaveLength(2)
  })

  it("leaves a step for the owner's agent, takes its answer, and goes on with the next step", async () => {
    const { root, env, call, run, rule, asked, failure, logOf } = await fixture()
    await rule({
      ...RULE,
      steps: [
        { id: "summary", prompt: "call-summary", output: "note", model: "agent", agent: "claude-code" },
        RULE.steps[1],
      ],
    })
    const ref = await call("a")
    await run("rules", "run")
    await run("rules", "run")
    expect((await run("list", "status:pending")).items).toEqual([
      expect.objectContaining({ ref, steps: { summary: "pending" } }),
    ])
    expect(asked).toHaveLength(0)
    const pending = (await logOf(ref)).find((one) => one.what === "summary")
    expect(pending?.output).toMatchObject({ shape: "note", prompt: expect.stringContaining("I need a quote.") })

    const answer = join(root, "answer.json")
    writeFileSync(answer, "not json")
    env.CLAUDECODE = "1"
    const words = ["update", ref, "sales calls", "summary", "--file", answer]
    expect((await failure(...words)).details.reason).toBe("recordings.agent-answer-invalid")
    env.CODEX_THREAD_ID = "t-1"
    delete env.CLAUDECODE
    expect((await failure(...words)).message).toContain("is written by claude-code, and this is codex")
    delete env.CODEX_THREAD_ID
    expect((await failure(...words)).message).toContain(
      'and this is not an agent; nothing was saved. Run it from a claude-code session, or have the owner remove "agent"',
    )
    env.CLAUDECODE = "1"
    writeFileSync(answer, '{"overview": "Asked for a quote.", "next_steps": ["Send it"]}')
    expect((await run(...words)).item).toMatchObject({ step: "summary", status: "done", model: "claude-code" })
    expect((await failure(...words)).details.reason).toBe("recordings.step-not-pending")
    env.FIXTURE_READ_ONLY = "1"
    expect((await failure("rules", "update", "sales calls", "--status", "disabled")).details.reason).toBe(
      "recordings.owner-only",
    )
    delete env.CLAUDECODE
    delete env.FIXTURE_READ_ONLY

    await run("rules", "run")
    expect(asked).toHaveLength(1)
    expect((await run("list")).items).toEqual([
      expect.objectContaining({ ref, status: "done", steps: { summary: "done", todo: "done" } }),
    ])
  })

  it("lets a read-only scheduled agent write a pending step", async () => {
    const { root, env, call, run, rule } = await fixture()
    await rule({ ...RULE, steps: [{ id: "summary", prompt: "call-summary", output: "text", model: "agent" }] })
    const ref = await call("a")
    await run("rules", "run")
    const answer = join(root, "answer.txt")
    writeFileSync(answer, "Asked for a quote.")
    env.FIXTURE_READ_ONLY = "1"
    expect((await run("update", ref, "sales calls", "summary", "--file", answer)).item).toMatchObject({
      status: "done",
    })
  })

  it("lists what waits for which agent, as its schedule reads it, and says when no agent is scheduled", async () => {
    const { root, env, call, run, rule, lines, logOf, host } = await fixture()
    await rule({
      ...RULE,
      steps: [{ id: "summary", prompt: "call-summary", output: "text", model: "agent", agent: "codex" }],
    })
    const ref = await call("a")
    await run("rules", "run")
    expect((await run("status")).item?.agent).toMatchObject({
      schedule: "recordings-agent",
      on: false,
      steps_waiting: 1,
      problem: expect.stringContaining("cannot schedule one, so ask your agent to list them"),
    })
    expect(lines.join("\n")).not.toContain("--on-pending-recordings")
    host.gated = true
    expect((await run("status")).item?.agent).toMatchObject({
      problem: expect.stringContaining("start one: fixture schedule agent recordings-agent <agent>"),
    })
    expect(lines.at(-1)).toContain("--on-pending-recordings")

    const saved = scheduleFile(scheduleState({ app, env }), "recordings-agent")
    mkdirSync(dirname(saved), { recursive: true })
    const schedule = { name: "recordings-agent", kind: "agent", when: { every: 15 }, onPendingRecordings: true }
    writeFileSync(saved, JSON.stringify({ ...schedule, agent: { harness: "claude" } }))
    expect((await run("status")).item?.agent).toMatchObject({
      on: true,
      harness: "claude",
      problem: expect.stringContaining("1 step names another agent than claude"),
    })
    writeFileSync(saved, JSON.stringify({ ...schedule, agent: { harness: "codex" } }))
    expect((await run("status")).item?.agent).toMatchObject({ on: true, steps_waiting: 1, problem: null })

    const store = await openStore({ env })
    try {
      expect(stepsWaitingFor(store, app, "claude")).toEqual([])
      const [one] = stepsWaitingFor(store, app, "codex")
      expect(one).toMatchObject({
        ref,
        rule: "sales calls",
        step: "summary",
        shape: "text",
        prompt: expect.stringContaining("I need a quote."),
        update: `fixture recordings update ${ref} "sales calls" summary --file -`,
        show: `fixture recordings show ${ref} --json`,
      })
      const step = one as NonNullable<typeof one>
      const input = recordingsAgentInput([step, step], step.prompt.length + step.system.length + 1_000)
      expect(input).toContain(`Save: ${step.update}`)
      expect(input.match(/### Prompt/g)).toHaveLength(1)
      expect(input).toMatch(/1 more wait; the next run gives them\.$/)
      expect(recordingsAgentInput([step])).toBe(recordingsAgentInput([step]))

      const long = { ...step, prompt: "x".repeat(70_000) }
      const cut = recordingsAgentInput([long, step])
      expect(cut.length).toBeLessThanOrEqual(AGENT_INPUT_MAX_CHARS)
      expect(cut).toContain(`Save: ${step.update}`)
      expect(cut).toMatch(
        new RegExp(
          `\\[This step is cut at \\d+ of \\d+ characters\\. Before you answer, read it whole: fixture recordings show ${ref} --json`,
        ),
      )
      expect(cut).toMatch(/1 more wait; the next run gives them\.$/)
      const short = { ...step, system: "", prompt: "y".repeat(100) }
      expect(recordingsAgentInput(Array(1_000).fill(short)).length).toBeLessThanOrEqual(AGENT_INPUT_MAX_CHARS)
    } finally {
      await store.close()
    }

    const hooks = recordingsAgentHooks(app, env)
    const gated = { name: "recordings-agent", onPendingRecordings: true } as Parameters<typeof hooks.agentInput>[0]
    const by = (harness: string) => ({ ...gated, agent: { harness } }) as typeof gated
    expect(await hooks.pendingRecordings(new Command(), by("codex"))).toBe(1)
    expect(await hooks.pendingRecordings(new Command(), by("claude"))).toBe(0)
    expect(await hooks.agentInput(by("codex"), async () => "")).toContain("1 recording step waits for you.")
    expect(await hooks.agentInput({ ...by("codex"), onPendingRecordings: undefined }, async () => "")).toBeUndefined()
    const open = vi.fn(() => openStore({ env, readOnly: true }))
    const hosted = recordingsAgentHooks(app, env, AGENT_INPUT_MAX_CHARS, open)
    expect(await hosted.pendingRecordings(new Command(), by("codex"))).toBe(1)
    expect(await hosted.agentInput(by("codex"), async () => "")).toContain("1 recording step waits for you.")
    expect(open).toHaveBeenCalledTimes(2)

    // An agent allowed only this CLI answers on one line, so its text with lines in it is a JSON string.
    const answer = join(root, "answer.txt")
    writeFileSync(answer, '"Asked for a quote.\\nSend it on Friday."')
    env.CODEX_THREAD_ID = "t-1"
    await run("update", ref, "sales calls", "summary", "--file", answer)
    delete env.CODEX_THREAD_ID
    expect((await logOf(ref)).find((row) => row.what === "summary")?.output).toMatchObject({
      text: "Asked for a quote.\nSend it on Friday.",
    })
    expect((await run("status")).item?.agent).toMatchObject({ steps_waiting: 0, problem: null })
  })

  it("leaves what arrives after a scheduled rule's hour for the next day, and misses no day", async () => {
    const { call, run, rule } = await fixture()
    await rule({ ...RULE, trigger: { on: "schedule", at: "21:00" } })
    const before = await call("before")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [], waiting: [] })
    vi.setSystemTime(START + HOUR)
    const after = await call("after")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [before] })
    vi.setSystemTime(START + 30 * HOUR)
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [after] })
  })

  it("takes a recording once, also when its account was removed and synced again", async () => {
    const { env, call, run, rule, asked } = await fixture()
    await rule()
    await call("a")
    await run("rules", "run")
    const store = await openStore({ env })
    await store.accounts.purge({ provider: "beeline", account: "acme-test-pbx" })
    await store.close()
    const again = await call("a")
    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [] })
    expect(asked).toHaveLength(2)
    expect(JSON.stringify((await run("show", again)).item)).not.toContain("asked for a quote")
  })

  it("is the owner's alone, and one run works at a time", async () => {
    const { env, rule, failure, run } = await fixture()
    await rule()
    const lock = await acquireLock(`${env.MESSAGING_STORE}.recordings`)
    expect((await failure("rules", "run")).details.reason).toBe("recordings.busy")
    expect((await failure("confirm", "1")).details.reason).toBe("recordings.busy")
    await lock.release()
    env.CLAUDECODE = "1"
    for (const words of [
      "start",
      "stop",
      "rules run",
      "rules test calls",
      "retry meeting:1/1",
      "confirm 1",
      "reject 1",
    ]) {
      expect((await failure(...words.split(" "))).details.reason).toBe("recordings.owner-only")
      // Desktop gets past the guard to the next check: no such rule, recording or proposal here.
      const desktop = await run(...words.split(" "), "--from-app").catch((error: unknown) => error)
      if (desktop instanceof Error) {
        expect(desktop).toBeInstanceOf(CliError)
        expect((desktop as CliError).details?.reason).not.toBe("recordings.owner-only")
      }
    }
  })

  it("lets Desktop start and stop processing with --from-app, and not past the read-only lock", async () => {
    const { env, rule, run, failure } = await fixture()
    await rule()
    env.CLAUDECODE = "1"
    expect((await run("start", "--from-app")).item).toMatchObject({ on: true })
    expect((await run("stop", "--from-app")).item).toMatchObject({ on: false })
    env.FIXTURE_READ_ONLY = "1"
    expect((await failure("rules", "run", "--from-app")).message).toContain("read-only (FIXTURE_READ_ONLY)")
    expect((await failure("confirm", "1", "--from-app")).message).toContain("read-only (FIXTURE_READ_ONLY)")
  })

  it("refuses an unknown recording, and a recording without the rule's name", async () => {
    const { rule, failure } = await fixture()
    await rule()
    expect((await failure("rules", "run", "sales calls", "--meeting", "meeting:1/99")).details.reason).toBe(
      "recordings.recording-not-found",
    )
    expect((await failure("rules", "run", "--since", "7d")).message).toContain("need the rule's name")
  })
})

describe("recordings list", () => {
  it("pages with --limit and --page, and its next step runs as given", async () => {
    const { call, run, rule } = await fixture()
    await rule()
    for (const id of ["a", "b", "c"]) await call(id)
    await run("rules", "run")

    const first = await run("list", "status:done", "--limit", "2")
    expect(first.items).toHaveLength(2)
    expect(first.page).toMatchObject({ mode: "page", limit: 2, has_more: true, next_page: 2 })
    const args = first.next?.[0]?.args as { query: string; page: number; limit: number }
    expect(args).toEqual({ query: "status:done", page: 2, limit: 2 })

    const second = await run("list", args.query, "--limit", String(args.limit), "--page", String(args.page))
    expect(second.items).toHaveLength(1)
    expect(second.page).toMatchObject({ has_more: false })
    expect(second.next ?? []).toEqual([])
    const refs = [...(first.items ?? []), ...(second.items ?? [])].map((one) => one.ref)
    expect(new Set(refs).size).toBe(3)
    expect((await run("list", "--page", "3", "--limit", "2")).items).toEqual([])
  })
})

describe("recordings rules test", () => {
  it("shows what a rule would take and the whole prompt, and saves nothing even with --draft", async () => {
    const { call, run, rule, asked } = await fixture()
    const ref = await call("a")
    await rule()
    const { item } = await run("rules", "test", "sales calls")
    expect(item).toMatchObject({ recordings: [{ ref, transcript: true }] })
    expect(asked).toHaveLength(0)
    const draft = await run("rules", "test", "sales calls", "--meeting", ref, "--draft")
    expect(draft.item?.steps).toEqual([
      expect.objectContaining({ step: "summary", output: expect.objectContaining({ shape: "note" }) }),
      expect.objectContaining({ step: "todo", prompt: expect.stringContaining("I need a quote.") }),
    ])
    expect((await run("list")).items).toEqual([])
  })
})

describe("a Bitrix24 source", () => {
  const B24 = { tool: "b24", provider: "bitrix24", account: "acme-test.bitrix24.example" }
  const NOTE = {
    sources: [{ tool: "b24", profile: "work" }],
    match: { kind: "call", min_seconds: 60 },
    trigger: { on: "manual" },
    steps: [{ id: "note", prompt: "crm-note", output: "text" }],
  }

  it("takes a stored call, and its CRM note asks to mark a doubtful sum instead of stating it", async () => {
    const { call, run, rule } = await fixture({ source: B24 })
    const ref = await call("b24-call-1", { text: "Let us settle on one and a half million for the order." })
    await rule(NOTE, "b24 calls")
    expect((await run("rules", "test", "b24 calls")).item).toMatchObject({ recordings: [{ ref, transcript: true }] })
    const draft = await run("rules", "test", "b24 calls", "--meeting", ref, "--draft")
    expect(draft.item?.steps).toEqual([
      expect.objectContaining({
        step: "note",
        prompt: expect.stringMatching(
          /check every price and sum[\s\S]*next step from the end of the call[\s\S]*check numbers against each other[\s\S]*leave out personal requests[\s\S]*one and a half million for the order/,
        ),
      }),
    ])
  })

  it("asks b24 for a call's missing transcript", async () => {
    const { root, call, run, rule, ran } = await fixture({ source: B24 })
    writeFileSync(join(root, "b24"), "")
    chmodSync(join(root, "b24"), 0o755)
    await rule(NOTE, "b24 calls")
    await call("b24-call-2", { text: "" })
    await run("rules", "run", "b24 calls")
    expect(ran).toEqual([[join(root, "b24"), "work", "meetings", "transcribe", 'provider_id:"b24-call-2"', "--json"]])
  })
})

describe("deliveries", () => {
  const HUB = { provider: "hubspot", account: "acme-hub" }

  const withStore = async (
    env: NodeJS.ProcessEnv,
    work: (store: Awaited<ReturnType<typeof openStore>>) => Promise<unknown>,
  ) => {
    const store = await openStore({ env })
    try {
      await work(store)
    } finally {
      await store.close()
    }
  }

  /** The tools are on PATH and signed in as `work`. */
  const signedIn = (root: string, env: NodeJS.ProcessEnv, ...tools: string[]) => {
    for (const tool of tools) {
      writeFileSync(join(root, tool), "")
      chmodSync(join(root, tool), 0o755)
    }
    return withStore(env, async (store) => {
      for (const tool of tools) {
        const key = tool === "hubspot" ? HUB : { provider: tool, account: `acme-${tool}` }
        await store.accounts.saveAccount(key, { name: null })
        await store.accounts.saveProfile(tool, "work", key)
      }
    })
  }

  /** The client's person gets one contact in HubSpot, as a CRM sync links it. */
  const withContact = (env: NodeJS.ProcessEnv) =>
    withStore(env, async (store) => {
      await store.people.savePeople(HUB, [{ id: "acme-hub/contact/501", name: "Casey Client" }])
      await store.people.savePeople({ provider: "beeline", account: "acme-test-pbx" }, [
        { id: "phone:+15550100", name: "Casey Client" },
      ])
      await store.people.linkIdentities(
        { provider: "hubspot", id: "acme-hub/contact/501" },
        { provider: "beeline", id: "phone:+15550100" },
        { method: "manual", by: "owner" },
      )
    })

  const sending = (root: string, folder: string) => ({
    ...RULE,
    deliver: [
      { to: "wirecat" },
      { to: "crm", tool: "hubspot", profile: "work", comment: "summary", tasks: "todo" },
      { to: "notion", profile: "work", parent: "calls-page" },
      { to: "folder", path: join(root, folder), format: "obsidian" },
    ],
  })

  it("sends a comment and tasks to the client's CRM contact, a Notion page and a note file, each once", async () => {
    let asked = "a quote"
    const { root, env, call, run, rule, ran, fed, machine, logOf } = await fixture({
      model: (prompt) => noteOrTasks(prompt).replace("a quote", asked),
    })
    await signedIn(root, env, "hubspot", "notion")
    await rule(sending(root, "Calls"))
    machine.answer = (argv) => ({
      code: 0,
      stdout: JSON.stringify({
        item: argv[0]?.endsWith("notion") ? { url: "https://notion.test/p1" } : { activity: { external_id: "a-9" } },
      }),
      stderr: "",
    })
    const ref = await call("a")
    await withContact(env)

    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [ref], failures: [] })
    const sent = ran.map((argv) => argv.slice(1))
    const comment = [
      "work",
      "activities",
      "create",
      "comment",
      "--subject=person:crm:501",
      "--text-file",
      "-",
      "--json",
    ]
    expect(sent).toContainEqual(comment)
    expect(fed[sent.findIndex((argv) => argv.join(" ") === comment.join(" "))]).toBe(
      "Note on the call of December 3, 20:40 UTC, WireCat:\n\nThe client asked for a quote.\n\n- Send the quote",
    )
    expect(ran.flat().join(" ")).not.toContain("asked for a quote")
    expect(sent).toContainEqual(
      expect.arrayContaining(["task", "--subject=person:crm:501", "--title=Send the quote", "--due=2026-12-04"]),
    )
    expect(sent).toContainEqual([
      "work",
      "documents",
      "create",
      "--parent",
      "calls-page",
      "--title",
      "2026-12-03 Casey Client",
      "--file",
      "-",
      "--json",
    ])
    const note = readFileSync(join(root, "Calls", "2026-12-03 Casey Client.md"), "utf8")
    expect(note).toContain('client: "[[Casey Client]]"')
    expect(note).toContain("## summary\n\nThe client asked for a quote.")

    const deliveries = (await logOf(ref)).filter((one) => one.kind === "delivery")
    expect(deliveries.map((one) => [one.what, one.status, one.result])).toEqual([
      ["hubspot/work:comment:contact", "done", "a-9"],
      ["hubspot/work:task:1", "done", "a-9"],
      [`notion/work:calls-page`, "done", "https://notion.test/p1"],
      [`folder:${join(root, "Calls")}`, "done", join(root, "Calls", "2026-12-03 Casey Client.md")],
    ])
    const before = ran.length
    asked = "a discount"
    await run("rules", "run", "sales calls", "--meeting", ref, "--replace")
    expect(ran.length).toBe(before)
    expect(existsSync(join(root, "Calls", "2026-12-03 Casey Client 2.md"))).toBe(false)
    expect(readFileSync(join(root, "Calls", "2026-12-03 Casey Client.md"), "utf8")).toContain("asked for a discount")
  })

  it("keeps the outputs when the client has no CRM contact, says how to link one, and sends once it is linked", async () => {
    const { root, env, call, run, rule, ran, logOf, asked } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    const ref = await call("a")

    expect((await run("rules", "run")).items?.[0]).toMatchObject({ done: [ref], failures: [] })
    expect(ran).toEqual([])
    expect((await logOf(ref)).find((one) => one.kind === "delivery")).toMatchObject({
      what: "hubspot/work",
      status: "skipped",
      error: expect.objectContaining({
        fix: "hubspot work people list",
        next: `once fixed: fixture recordings rules run "sales calls" --meeting ${ref}`,
      }),
    })

    await withContact(env)
    await run("rules", "run", "sales calls", "--meeting", ref)
    await run("rules", "run", "sales calls", "--meeting", ref)
    expect(ran.map((argv) => argv[4])).toEqual(["comment"])
    expect(asked).toHaveLength(2)
    expect((await logOf(ref)).filter((one) => one.kind === "delivery").map((one) => one.status)).not.toContain(
      "skipped",
    )
  })

  it("a skipped CRM place shows what its writes ended in once fixed: failed, then done on retry", async () => {
    const { root, env, call, run, rule, ran, machine, logOf } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    const ref = await call("a")
    await run("rules", "run")
    const place = async () => (await logOf(ref)).find((one) => one.what === "hubspot/work")
    expect(await place()).toMatchObject({ status: "skipped" })

    await withContact(env)
    machine.answer = () => ({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "rate_limited", message: "rate limited" } }),
    })
    await run("rules", "run", "sales calls", "--meeting", ref).catch(() => undefined)
    expect(await place()).toMatchObject({ status: "failed" })

    machine.answer = () => ({
      code: 0,
      stdout: JSON.stringify({ item: { activity: { external_id: "a-9" } } }),
      stderr: "",
    })
    await run("retry", ref)
    expect(await place()).toMatchObject({ status: "done" })
    const sends = ran.length
    await run("rules", "run", "sales calls", "--meeting", ref)
    expect(ran).toHaveLength(sends)
  })

  it("a Notion page and a note file show what their writes ended in: failed, then done on retry", async () => {
    const { root, env, call, run, rule, machine, logOf } = await fixture()
    await signedIn(root, env, "notion")
    const locked = join(root, "locked")
    mkdirSync(locked, { mode: 0o500 })
    const folder = `folder:${join(locked, "Calls")}`
    await rule({
      ...RULE,
      deliver: [
        { to: "notion", profile: "work", parent: "calls-page" },
        { to: "folder", path: join(locked, "Calls") },
      ],
    })
    const ref = await call("a")
    machine.answer = () => ({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "rate_limited", message: "rate limited" } }),
    })
    await run("rules", "run")
    const shown = async (what: string) => (await logOf(ref)).filter((one) => one.what === what).map((one) => one.status)
    expect(await shown("notion/work:calls-page")).toEqual(["failed"])
    expect(await shown(folder)).toEqual(["failed"])

    machine.answer = () => ({ code: 0, stdout: '{"item":{"url":"https://notion.test/p1"}}', stderr: "" })
    chmodSync(locked, 0o700)
    await run("retry", ref)
    expect(await shown("notion/work:calls-page")).toEqual(["failed", "done"])
    expect(await shown(folder)).toEqual(["failed", "done"])
  })

  it("says a CRM CLI too old to read the comment on stdin needs an upgrade, and puts no text on its command line", async () => {
    const { root, env, call, run, rule, ran, machine, logOf } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    const ref = await call("a")
    await withContact(env)
    // What hubspot 0.11.2 prints for the flag it does not know, before it reaches the CRM.
    machine.answer = () => ({
      code: 2,
      stdout: "",
      stderr: JSON.stringify({
        error: {
          code: "validation_error",
          reason: "usage.unknown-option",
          message: "unknown option '--text-file'",
          retry: { safe: false },
        },
      }),
    })

    const [result] = (await run("rules", "run")).items as { failures: Record<string, unknown>[] }[]
    expect(result?.failures).toEqual([
      expect.objectContaining({
        message: "hubspot/work:comment:contact did not take the outputs",
        why: "the installed hubspot is too old to read the text from stdin, and WireCat does not put it on the command line, where other programs see it",
        fix: "hubspot upgrade",
      }),
    ])
    expect(ran.flat().join(" ")).not.toContain("asked for a quote")
    expect((await logOf(ref)).find((one) => one.what === "hubspot/work:comment:contact")).toMatchObject({
      status: "failed",
    })
  })

  it("says what failed for a missing CLI, a folder it may not write to and a client with two contacts", async () => {
    const { root, env, call, run, rule } = await fixture()
    await signedIn(root, env, "hubspot")
    await withStore(env, async (store) => {
      await store.accounts.saveAccount({ provider: "notion", account: "acme-notion" }, { name: null })
      await store.accounts.saveProfile("notion", "work", { provider: "notion", account: "acme-notion" })
    })
    const locked = join(root, "locked")
    mkdirSync(locked, { mode: 0o500 })
    await rule({
      ...RULE,
      deliver: [
        { to: "notion", profile: "work", parent: "calls-page" },
        { to: "folder", path: join(locked, "Calls") },
        { to: "crm", tool: "hubspot", profile: "work", comment: "summary" },
      ],
    })
    const ref = await call("a")
    await withContact(env)
    await withStore(env, async (store) => {
      await store.people.savePeople(HUB, [{ id: "acme-hub/contact/502", name: "Casey Client" }])
      await store.people.linkIdentities(
        { provider: "hubspot", id: "acme-hub/contact/502" },
        { provider: "beeline", id: "phone:+15550100" },
        { method: "manual", by: "owner" },
      )
    })

    const [result] = (await run("rules", "run")).items as { failures: Record<string, unknown>[] }[]
    const failures = result?.failures
    const common = {
      reason: "recordings.delivery-failed",
      rule: "sales calls",
      recording: expect.stringContaining(ref),
    }
    expect(failures).toEqual([
      expect.objectContaining({
        ...common,
        message: "notion/work:calls-page did not take the outputs",
        why: "notion is not installed, or not on PATH",
        fix: "install notion, then run the command under Next",
        next: `then send it again: fixture recordings retry ${ref} notion/work:calls-page; the other places got theirs`,
      }),
      expect.objectContaining({
        ...common,
        why: `WireCat may not write to ${join(locked, "Calls")}`,
        fix: `make ${join(locked, "Calls")} a folder you can write to, or change the rule's path`,
      }),
    ])
    expect((await run("show", ref)).item?.rules).toEqual([
      expect.objectContaining({
        log: expect.arrayContaining([
          expect.objectContaining({
            what: "hubspot/work",
            status: "skipped",
            error: expect.objectContaining({
              why: "the installed hubspot does not find records by phone, so only the client's one contact in WireCat's copy was looked for, and the client has 2 contacts in hubspot work",
            }),
          }),
        ]),
      }),
    ])
  })

  const found = (items: object[]): Ran => ({ code: 0, stdout: JSON.stringify({ items }), stderr: "" })
  const done = () => ({ code: 0, stdout: JSON.stringify({ item: { activity: { external_id: "a-9" } } }), stderr: "" })

  it("writes on the record the call's own source bound it to, with a first line in the portal's zone", async () => {
    const { root, env, call, run, rule, ran, fed, machine, looked } = await fixture({
      source: { tool: "b24", provider: "b24", account: "acme-b24" },
    })
    await signedIn(root, env, "b24")
    await rule({
      ...RULE,
      sources: [{ tool: "b24", profile: "work" }],
      language: "ru",
      deliver: [{ to: "crm", tool: "b24", profile: "work", comment: "summary" }],
    })
    machine.answer = done
    const asked: string[][] = []
    machine.find = (argv) => {
      asked.push(argv)
      return found([
        { kind: "lead", id: "78", status: "open", created_at: new Date(START).toISOString() },
        { kind: "person", id: "501", status: null, created_at: null },
      ])
    }
    await call("a", { meeting: { metadata: { crmRecord: { kind: "lead", externalId: "77" } }, timezone: "Etc/GMT-3" } })

    await run("rules", "run")
    expect(looked).toEqual(["+15550100"])
    expect(asked[0]?.slice(2)).toEqual(["records", "lookup", "--file", "-", "--target", "lead:crm:77", "--json"])
    expect(ran.map((argv) => argv[5])).toEqual(["--subject=lead:crm:77"])
    expect(fed[0]).toMatch(/^Заметка по звонку 3 декабря, 23:40 МСК, WireCat:\n\n\S/)
  })

  it.each([
    ["a CRM CLI without --target", 2, "unknown option '--target'", "the call's own binding in b24 work"],
    ["a failed lookup", 1, "sign-in expired", "the call's own binding in b24 work; b24 work could not look up"],
  ])("writes a bound call on its binding after %s", async (_case, code, message, by) => {
    const { root, env, call, run, rule, ran, machine, logOf } = await fixture({
      source: { tool: "b24", provider: "b24", account: "acme-b24" },
    })
    await signedIn(root, env, "b24")
    await rule({
      ...RULE,
      sources: [{ tool: "b24", profile: "work" }],
      deliver: [{ to: "crm", tool: "b24", profile: "work", comment: "summary" }],
    })
    machine.answer = done
    machine.find = () => ({
      code,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "validation_error", message } }),
    })
    const ref = await call("a", { meeting: { metadata: { crmRecord: { kind: "deal", externalId: "77" } } } })

    await run("rules", "run")
    expect(ran.map((argv) => argv[5])).toEqual(["--subject=deal:crm:77"])
    expect((await logOf(ref)).find((one) => one.kind === "delivery")).toMatchObject({
      status: "done",
      output: expect.objectContaining({ by: expect.stringContaining(by), level: "open deal" }),
    })
  })

  it("asks the CRM for the records under the number once, picks by level, and logs the level and the others", async () => {
    const { root, env, call, run, rule, ran, machine, looked, logOf } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    machine.answer = done
    const at = (hours: number) => new Date(START + hours * HOUR).toISOString()
    machine.find = () =>
      found([
        { kind: "lead", id: "10", status: "open", created_at: at(-48) },
        { kind: "lead", id: "11", status: "open", created_at: at(0.5) },
        { kind: "lead", id: "12", status: "open", created_at: at(2) },
        { kind: "lead", id: "13", status: "closed", created_at: at(-1) },
        { kind: "person", id: "501", status: null, created_at: null },
      ])
    const ref = await call("a")

    await run("rules", "run")
    expect(looked).toEqual(["+15550100"])
    expect(ran.flat().join(" ")).not.toContain("15550100")
    expect(ran.map((argv) => argv[5])).toEqual(["--subject=lead:crm:11"])
    expect((await logOf(ref)).find((one) => one.kind === "delivery")).toMatchObject({
      status: "done",
      output: expect.objectContaining({
        by: "the newest open lead under the call's number",
        level: "open lead",
        others: [
          { kind: "lead", id: "10", level: "open lead" },
          { kind: "person", id: "501", level: "contact" },
          { kind: "lead", id: "13", level: "closed lead" },
        ],
      }),
    })
    await run("rules", "run")
    expect(looked).toHaveLength(1)
  })

  it("passes over an open deal the CRM last changed over three months before the call for a fresh open lead", async () => {
    const { root, env, call, run, rule, ran, machine, logOf } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    machine.answer = done
    const at = (hours: number) => new Date(START + hours * HOUR).toISOString()
    machine.find = () =>
      found([
        { kind: "deal", id: "20", status: "open", created_at: at(-24 * 160), updated_at: at(-24 * 120) },
        { kind: "lead", id: "21", status: "open", created_at: at(-2), updated_at: at(-2) },
      ])
    const ref = await call("a")

    await run("rules", "run")
    expect(ran.map((argv) => argv[5])).toEqual(["--subject=lead:crm:21"])
    expect((await logOf(ref)).find((one) => one.kind === "delivery")).toMatchObject({
      output: expect.objectContaining({
        level: "open lead",
        others: [{ kind: "deal", id: "20", level: "closed deal" }],
      }),
    })
  })

  it("writes on the newest closed lead when nothing else is under the number, and skips only with no record", async () => {
    const { root, env, call, run, rule, ran, machine, logOf } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    machine.answer = done
    machine.find = () =>
      found([
        { kind: "lead", id: "13", status: "closed", created_at: "2026-12-01T10:00:00Z" },
        // What bitrix24-cli 0.36.9 says for a converted lead.
        { kind: "lead", id: "14", status: "converted", created_at: "2026-11-01T10:00:00Z" },
      ])
    await call("a")
    await run("rules", "run")
    expect(ran.map((argv) => argv[5])).toEqual(["--subject=lead:crm:13"])

    machine.find = () => found([])
    const none = await call("b")
    await run("rules", "run")
    expect((await logOf(none)).find((one) => one.kind === "delivery")).toMatchObject({
      status: "skipped",
      error: expect.objectContaining({ why: expect.stringMatching(/^no CRM record: /) }),
    })
    expect(ran).toHaveLength(1)
  })

  it("looks the number up when the binding is another account's, and reports a CRM that does not answer", async () => {
    const { root, env, call, run, rule, ran, machine, looked } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({ ...RULE, deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }] })
    machine.find = () => ({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "rate_limited", message: "rate limited" } }),
    })
    const ref = await call("a", { meeting: { metadata: { crmRecord: { kind: "lead", externalId: "77" } } } })

    const [result] = (await run("rules", "run")).items as { failures: Record<string, unknown>[] }[]
    expect(looked).toEqual(["+15550100"])
    expect(ran).toEqual([])
    expect(result?.failures).toEqual([
      expect.objectContaining({
        reason: "recordings.delivery-failed",
        why: "hubspot work could not look up the call's number: rate limited",
        next: `once fixed: fixture recordings rules run "sales calls" --meeting ${ref}`,
      }),
    ])
  })

  it("rules test shows the record a CRM place would write on, and sends nothing", async () => {
    const { root, env, call, run, rule, ran, machine } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule()
    machine.find = () => found([{ kind: "person", id: "501", status: null, created_at: null }])
    const ref = await call("a")

    const tested = await run("rules", "test", "sales calls", "--account", "hubspot/work")
    expect(tested.item?.recordings).toEqual([
      expect.objectContaining({
        ref,
        crm: [
          {
            place: "hubspot/work",
            subject: "person:crm:501",
            by: "the newest contact under the call's number",
            level: "contact",
            others: [],
          },
        ],
      }),
    ])
    expect(ran).toEqual([])
  })

  it("says why a write failed and how to fix it, sends it again with retry, and never repeats one that may be there", async () => {
    const { root, env, call, run, rule, machine, lines, failure } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({
      ...RULE,
      deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary", tasks: "todo" }],
    })
    const ref = await call("a")
    await withContact(env)
    machine.answer = (argv) =>
      argv.includes("comment")
        ? {
            code: 1,
            stdout: "",
            stderr: JSON.stringify({
              error: { code: "confirmation_required", message: "activities.create asks before it acts" },
            }),
          }
        : { code: 124, stdout: "", stderr: "" }

    const first = (await run("rules", "run")).items?.[0] as { failures: Record<string, unknown>[] }
    expect(first.failures).toEqual([
      expect.objectContaining({
        reason: "recordings.delivery-failed",
        rule: "sales calls",
        recording: expect.stringContaining(`beeline ${ref}`),
        message: "hubspot/work:comment:contact did not take the outputs",
        why: "hubspot work asks before activities.create, and nobody can answer in the background",
        fix: "hubspot work config set permissions.activities.create allow, or set ask_first in the rule",
        next: `then send it again: fixture recordings retry ${ref} hubspot/work:comment:contact; the other places got theirs`,
      }),
      expect.objectContaining({
        why: "hubspot did not answer in 2 minutes",
        fix: "look in hubspot work whether it is there",
        next: expect.stringContaining("it is not sent again by itself, as it may be there"),
      }),
    ])
    expect(lines.join("\n")).toContain("Why: hubspot work asks before activities.create")

    machine.answer = () => ({ code: 0, stdout: '{"item":{"activity":{"external_id":"a-1"}}}', stderr: "" })
    const retried = await run("retry", ref)
    expect(retried.items).toEqual([
      expect.objectContaining({ to: "hubspot/work:comment:contact", attempt: 2, status: "done", result: "a-1" }),
    ])
    expect((await failure("retry", ref)).details.reason).toBe("recordings.outcome-not-found")
    expect((await run("retry", ref, "hubspot/work:task:1")).items).toEqual([
      expect.objectContaining({ to: "hubspot/work:task:1", attempt: 2, status: "done" }),
    ])
  })

  it("asks first: proposes each write, sends one as the owner edited it, drops another, and forgets its text in 30 days", async () => {
    const { root, env, call, run, rule, ran, fed, logOf, failure } = await fixture()
    await signedIn(root, env, "hubspot", "notion")
    await rule({
      ...RULE,
      ask_first: true,
      deliver: [
        { to: "crm", tool: "hubspot", profile: "work", comment: "summary" },
        { to: "notion", profile: "work", into: "calls-db" },
      ],
    })
    const ref = await call("a")
    await withContact(env)
    await run("rules", "run")
    expect(ran).toEqual([])
    const [comment, page] = (await logOf(ref)).filter((one) => one.kind === "delivery")
    expect(comment).toMatchObject({ status: "proposed", output: expect.objectContaining({ to: "crm" }) })

    const edited = join(root, "edited.md")
    writeFileSync(edited, "Quote sent on Friday.")
    expect((await run("confirm", String(comment?.id), "--file", edited)).item).toMatchObject({
      status: "done",
      edited: true,
    })
    expect(fed[0]).toBe("Quote sent on Friday.")
    expect((await run("reject", String(page?.id))).item).toMatchObject({ status: "rejected" })
    expect((await failure("confirm", String(page?.id))).message).toContain("is rejected, not waiting for you")
    await run("rules", "run")
    expect(ran).toHaveLength(1)

    vi.setSystemTime(START + 31 * 24 * HOUR)
    await run("rules", "run")
    expect((await logOf(ref)).find((one) => one.id === page?.id)).toMatchObject({ status: "rejected", output: null })
  })

  it("sends a proposal edited on stdin, marks it edited, and sends the edited text again on retry", async () => {
    const { root, env, call, run, rule, ran, fed, logOf, failure, machine, stdin } = await fixture()
    await signedIn(root, env, "hubspot")
    await rule({
      ...RULE,
      ask_first: true,
      deliver: [{ to: "crm", tool: "hubspot", profile: "work", comment: "summary" }],
    })
    const ref = await call("a")
    await withContact(env)
    await run("rules", "run")
    const [proposal] = (await logOf(ref)).filter((one) => one.kind === "delivery")
    const id = String(proposal?.id)

    stdin.text = "  \n"
    expect((await failure("confirm", id, "--file", "-")).details.reason).toBe("recordings.text-empty")
    expect(ran).toEqual([])

    stdin.text = "Quote sent on Friday."
    machine.answer = () => ({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({ error: { code: "rate_limited", message: "rate limited" } }),
    })
    const failed = await failure("confirm", id, "--file", "-")
    expect(failed.details.reason).toBe("recordings.delivery-failed")
    expect((await logOf(ref)).find((one) => one.id === proposal?.id)).toMatchObject({
      status: "failed",
      output: expect.objectContaining({ text: "Quote sent on Friday.", edited: true }),
    })

    delete stdin.text
    machine.answer = () => ({
      code: 0,
      stdout: JSON.stringify({ item: { activity: { external_id: "a-9" } } }),
      stderr: "",
    })
    const [retried] = (await run("retry", ref)).items ?? []
    expect(retried).toMatchObject({ status: "done", edited: true })
    expect(fed.at(-1)).toBe("Quote sent on Friday.")
  })

  it("names an unknown proposal and sends nothing for it", async () => {
    const { failure } = await fixture()
    expect((await failure("confirm", "99")).details.reason).toBe("recordings.outcome-not-found")
    expect((await failure("retry", "meeting:1/99")).details.reason).toBe("recordings.recording-not-found")
  })
})

describe("recordings start, stop and status", () => {
  it("is off until started, puts the job on a timer, and takes it off", async () => {
    const { run, rule, env, ran } = await fixture()
    await rule()
    expect((await run("status")).item).toMatchObject({ on: false })
    expect((await run("start")).item).toMatchObject({ on: true, every_minutes: 15, rules: [{ rule: "sales calls" }] })
    expect(existsSync(join(env.FIXTURE_STATE_DIR as string, "schedules", "recordings", "schedule.json"))).toBe(true)
    expect(ran.flat().join(" ")).toContain("recordings")
    expect((await run("stop")).item).toMatchObject({ on: false })
  })
})
