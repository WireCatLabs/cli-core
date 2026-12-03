import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { memoryKeyring } from "@wirecat/cli-base"
import { Command } from "commander"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Ran, ServerSystem } from "../background/system.js"
import { provide } from "../cli/context.js"
import type { Body } from "../cli/envelope.js"
import { acquireLock } from "../files/lock.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import { aiSettingOf, aiSettingPath, writeAiSetting } from "../models/ai.js"
import { writeChatSending } from "../models/chat-sending.js"
import { openStore } from "../store/store.js"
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

const fixture = async ({ model = (prompt: string): Answer => noteOrTasks(prompt), usage = 1_000 } = {}) => {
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
    const key = { provider: "beeline", account: "acme-test-pbx" }
    const accountId = await store.accounts.saveAccount(key, { name: null })
    await store.accounts.saveProfile("beeline", "work", key)
    return accountId
  }
  const store = await openStore({ env })
  await signIn(store)
  await store.close()
  const call = async (
    id: string,
    { text = "I need a quote.", seconds = 300 }: { text?: string; seconds?: number } = {},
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
        },
        participants: [
          {
            ...input.participants[0],
            identity: { provider: "beeline", externalId: "phone:+15550100", name: "Casey Client", metadata: null },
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
  const machine: { answer: (argv: string[]) => Ran | Promise<Ran> } = {
    answer: () => ({ code: 0, stdout: "", stderr: "" }),
  }
  const system: ServerSystem = {
    platform: "linux",
    uid: 501,
    entry: ["/usr/bin/node", "/opt/fixture.js"],
    run: async (argv) => {
      ran.push(argv)
      return machine.answer(argv)
    },
    spawn: () => 0,
    pause: async () => {},
  }
  const keyring = memoryKeyring()
  const answers: Body[] = []
  const lines: string[] = []
  const run = async (...words: string[]) => {
    const program = new Command("fixture").exitOverride()
    program.addCommand(
      recordingsCommand(app, {
        env: () => env,
        output: (body) => answers.push(body),
        diagnostic: (line) => lines.push(line),
        fetch,
        keyring,
      }).exitOverride(),
    )
    provide(program, { app, env, system } as Parameters<typeof provide>[1])
    await program.parseAsync(["recordings", ...words], { from: "user" })
    const last = answers.at(-1) as { item?: Record<string, unknown>; items?: Record<string, unknown>[] }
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
  return { root, env, call, run, rule, failure, logOf, asked, lines, ran, machine }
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
    writeAiSetting(aiSettingPath(env), undefined)
    await rule(RULE, "shared")
    expect((await failure("rules", "run", "shared")).details.reason).toBe("recordings.model-not-set")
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
  })

  it("leaves a step for the owner's agent and goes on without it only once it is written", async () => {
    const { call, run, rule, asked } = await fixture()
    await rule({ ...RULE, steps: [{ id: "summary", prompt: "call-summary", output: "note", model: "agent" }] })
    const ref = await call("a")
    await run("rules", "run")
    await run("rules", "run")
    expect((await run("list", "status:pending")).items).toEqual([
      expect.objectContaining({ ref, steps: { summary: "pending" } }),
    ])
    expect(asked).toHaveLength(0)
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
    const { env, rule, failure } = await fixture()
    await rule()
    const lock = await acquireLock(`${env.MESSAGING_STORE}.recordings`)
    expect((await failure("rules", "run")).details.reason).toBe("recordings.busy")
    await lock.release()
    env.CLAUDECODE = "1"
    for (const words of ["start", "stop", "rules run", "rules test calls"])
      expect((await failure(...words.split(" "))).details.reason).toBe("recordings.owner-only")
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
