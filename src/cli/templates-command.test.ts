import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describeProgram } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, expect, it, vi } from "vitest"
import { defaultTemplate, prepareReport } from "../background/report/render.js"
import { reportKeysOf } from "../background/report/stored-templates.js"
import { toolsFromCommands } from "../mcp/agent.js"
import { openCache, openFile } from "../store/open.js"
import { openStore, storedTemplateBodies } from "../store/store.js"
import { readsAsIs, rollBackTo } from "../testing/older-store.js"
import { provide } from "./context.js"
import type { Body } from "./envelope.js"
import { templatesCommand } from "./templates-command.js"

const stdin = vi.hoisted(() => ({ text: "" }))
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>()
  const readFileSync = ((path: unknown, ...rest: unknown[]) =>
    path === 0
      ? stdin.text
      : (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)) as typeof fs.readFileSync
  return { ...fs, default: { ...fs, readFileSync }, readFileSync }
})

const app = { command: "fixture", appName: "fixture", envPrefix: "FIXTURE", description: "synthetic", version: "1.0.0" }
const KEY = "report/morning-digest"
const SAMPLE = readFileSync(
  new URL("../background/report/templates/morning-digest.sample.json", import.meta.url),
  "utf8",
)

const fixture = (extra: NodeJS.ProcessEnv = {}, { mcp = false } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "templates-command-"))
  const env: NodeJS.ProcessEnv = {
    WIRECAT_STATE_DIR: root,
    FIXTURE_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "store.db"),
    ...extra,
  }
  const answers: Body[] = []
  const lines: string[] = []
  let edited = (_path: string) => {}
  const run = (...words: string[]) => {
    const program = new Command("fixture").exitOverride().addCommand(
      templatesCommand(app, {
        env: () => env,
        output: (body) => answers.push(body),
        diagnostic: (line) => lines.push(line),
        editor: (path) => edited(path),
      }),
    )
    if (mcp) provide(program, { agent: { result: () => {}, failure: () => {}, authority: true } })
    return program.parseAsync(["templates", ...words], { from: "user" })
  }
  const item = () => {
    const last = answers.at(-1)
    return last && "item" in last ? (last.item as Record<string, unknown>) : {}
  }
  const file = (name: string, text: string) => {
    const path = join(root, name)
    writeFileSync(path, text)
    return path
  }
  return { env, root, run, item, file, lines, answers, onEdit: (fn: (path: string) => void) => (edited = fn) }
}

const shipped = (channel: "telegram" | "email" | "text", language = "ru") =>
  defaultTemplate("morning-digest", channel, language)

describe("templates", () => {
  it("keeps the draft file of preview to the owner, off MCP", () => {
    const program = new Command("fixture").addCommand(
      templatesCommand(app, { env: () => ({}), output: () => {}, diagnostic: () => {} }),
    )
    const preview = toolsFromCommands(describeProgram(program)).find((tool) => tool.command === "templates preview")

    expect(preview).toBeDefined()
    expect(Object.keys(preview?.input.entries ?? {})).not.toContain("file")
  })

  it("list, show and preview read a store they can read as it is without migrating it", async () => {
    const { env, run, answers } = fixture()
    const path = env.MESSAGING_STORE as string
    await (await openStore({ path })).close()
    const database = await openFile(path)
    rollBackTo(database, readsAsIs() + 1)
    database.close()

    await run("list")
    await run("show", KEY, "--channel", "telegram")
    await run("preview", KEY, "--channel", "telegram")

    expect(answers).toHaveLength(3)
    const after = await openFile(path)
    expect(after.prepare("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
      version: readsAsIs(),
    })
    after.close()
  })

  it("reads the template from stdin when --file is -", async () => {
    const { run, item } = fixture()
    stdin.text = `<b>From stdin</b>\n${shipped("telegram")}`

    await run("edit", KEY, "--channel", "telegram", "--file", "-")
    expect(item()).toMatchObject({ changed: true })
    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ source: "stored", body: stdin.text })

    await run("preview", KEY, "--channel", "telegram", "--file", "-")
    expect(item()).toMatchObject({ template: "-", template_failed: false })
  })

  it("saves a checked template, keeps the replaced body, and undo and reset bring the old ones back", async () => {
    const { run, item, file, answers } = fixture()
    const mine = `<b>Мой дайджест</b> {{ date.date }}\n${shipped("telegram")}`

    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ source: "default", language: "ru", body: shipped("telegram"), history: [] })

    await run("edit", KEY, "--channel", "telegram", "--file", file("mine.liquid", mine))
    expect(item()).toMatchObject({ changed: true, updated_by: "fixture", checked_against: ["sample"] })
    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ source: "stored", body: mine, history: [] })

    const second = mine.replace("Мой", "Наш")
    await run("edit", KEY, "--channel", "telegram", "--file", file("second.liquid", second))
    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ body: second, history: [expect.objectContaining({ chars: mine.length })] })

    await run("edit", KEY, "--channel", "telegram", "--undo")
    await run("show", KEY, "--channel", "telegram")
    expect(item().body).toBe(mine)

    await run("reset", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ changed: true })
    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ source: "default", body: shipped("telegram") })
    await run("edit", KEY, "--channel", "telegram", "--undo")
    await run("show", KEY, "--channel", "telegram")
    expect(item().body).toBe(mine)

    await run("list")
    const rows = (answers.at(-1) as { items: Record<string, unknown>[] }).items
    expect(rows).toContainEqual(
      expect.objectContaining({ key: KEY, channel: "telegram", language: "ru", source: "stored" }),
    )
    expect(rows).toContainEqual(
      expect.objectContaining({ key: "report/weekly-gaps", channel: "text", language: "ru", source: "default" }),
    )

    await run("list", "source:stored", "channel:telegram")
    expect((answers.at(-1) as { items: Record<string, unknown>[] }).items).toEqual([
      expect.objectContaining({ key: KEY, channel: "telegram", language: "ru", source: "stored" }),
    ])
    await expect(run("list", "updated_by:fixture")).rejects.toThrow(/updated_by/)
  })

  it.each([
    ["telegram", "<u>{{ summary }}</u>", /would remove <u>/],
    ["telegram", '<a href="https://elsewhere.example/">x</a> {{ summary }}', /href that is not a link of the report/],
    ["email", "<img src=x> {{ summary }}", /would remove <img>/],
    ["text", "{% if %}", /does not render/],
    ["text", "{{ sections[0].nothing_here }}", /does not render/],
    ["text", "   ", /renders nothing/],
    ["telegram", `{{ "${"x".repeat(5000)}" }}`, /every item left out; Telegram takes 4096/],
  ] as const)("refuses a %s template that breaks a rule (%s) and stores nothing", async (channel, body, why) => {
    const { run, file, env } = fixture()

    await expect(run("edit", KEY, "--channel", channel, "--file", file("bad.liquid", body))).rejects.toThrow(why)

    const database = await openCache(env.MESSAGING_STORE as string)
    try {
      expect(storedTemplateBodies(database, KEY, "ru")).toEqual({})
    } finally {
      database.close()
    }
  })

  it("checks a save against the last real report too, and previews from it", async () => {
    const { run, item, file, env } = fixture()
    const runs = join(env.FIXTURE_STATE_DIR as string, "schedules", "digest", "runs")
    mkdirSync(runs, { recursive: true })
    const real = JSON.parse(SAMPLE) as { sections: { items: unknown[] }[] }
    real.sections = []
    writeFileSync(join(runs, "20261107-0800.report.json"), JSON.stringify(real))

    // The sample has sections; this real report has none, so only it catches the bad index.
    const fragile = "{{ sections[0].kind }}"
    await expect(run("edit", KEY, "--channel", "text", "--file", file("fragile.liquid", fragile))).rejects.toThrow(
      /20261107-0800\.report\.json: it does not render/,
    )

    await run("preview", KEY, "--channel", "text")
    expect(item()).toMatchObject({ template: "default", against: join(runs, "20261107-0800.report.json") })
    expect(item().problems).toEqual([])
    expect(String(item().text).length).toBeGreaterThan(0)

    await run("preview", KEY, "--channel", "telegram", "--file", file("draft.liquid", "<u>{{ summary }}</u>"))
    expect(item()).toMatchObject({ template_failed: false })
    expect(item().problems).toEqual(["the telegram rules would remove <u>", "the telegram rules would remove </u>"])
  })

  it("opens the editor on the template that applies, and keeps the draft when the check fails", async () => {
    const { run, item, lines, onEdit } = fixture({ VISUAL: "unused" })
    let seen = ""
    onEdit((path) => {
      seen = readFileSync(path, "utf8")
    })
    await run("edit", KEY, "--channel", "email", "--locale", "en")
    expect(seen).toBe(shipped("email", "en"))
    expect(item()).toMatchObject({ changed: false })
    expect(lines.at(-1)).toMatch(/unchanged; nothing saved/)

    let draft = ""
    onEdit((path) => {
      draft = path
      writeFileSync(path, "<script>x</script>{{ summary }}")
    })
    await expect(run("edit", KEY, "--channel", "email", "--locale", "en")).rejects.toThrow(
      /not saved — sample: the email rules would remove <script> and its content\. Your text is in .*--file/,
    )
    expect(readFileSync(draft, "utf8")).toMatch(/<script>/)
  })

  it("lets only the owner change a template, and refuses unknown keys and languages never used", async () => {
    const agent = fixture({ CLAUDECODE: "1" })
    await expect(
      agent.run("edit", KEY, "--channel", "text", "--file", agent.file("a", "{{ summary }}")),
    ).rejects.toThrow(/only the owner changes a template or a prompt/)
    await expect(agent.run("reset", KEY, "--channel", "text")).rejects.toThrow(/only the owner/)
    await agent.run("show", KEY, "--channel", "text")

    const mcp = fixture({}, { mcp: true })
    await expect(mcp.run("edit", KEY, "--channel", "text", "--file", mcp.file("a", "{{ summary }}"))).rejects.toThrow(
      /only the owner changes a template or a prompt/,
    )
    await expect(mcp.run("reset", KEY, "--channel", "text")).rejects.toThrow(/only the owner/)

    const { run } = fixture()
    await expect(run("show", "report/nope", "--channel", "text")).rejects.toThrow(/no template report\/nope/)
    await expect(run("show", KEY, "--channel", "text", "--locale", "de")).rejects.toThrow(
      /en, ru; a de one would never/,
    )
  })

  it.each([
    [
      "report/weekly-gaps",
      "weekly-gaps",
      "{{ runs }} · {% for item in items %}{{ item.what }}{% endfor %}",
      "{{ summary }}",
    ],
    ["notice/schedule-failed", "schedule-failed", "{{ schedule }} · {{ cause }}", "{{ items[0].what }}"],
  ] as const)(
    "edits %s against its own sample, and refuses a body its sample cannot render",
    async (key, kind, good, bad) => {
      const { run, item, file } = fixture()
      await run("show", key, "--channel", "telegram")
      expect(item()).toMatchObject({ source: "default", body: defaultTemplate(kind, "telegram", "ru") })

      await run("edit", key, "--channel", "telegram", "--file", file("good.liquid", good))
      expect(item()).toMatchObject({ changed: true, checked_against: ["sample"] })
      await run("preview", key, "--channel", "telegram")
      expect(item()).toMatchObject({ template: "stored", against: "sample", problems: [] })

      await expect(run("edit", key, "--channel", "text", "--file", file("bad.liquid", bad))).rejects.toThrow(
        /sample: it does not render/,
      )
      await expect(
        run("edit", key, "--channel", "telegram", "--file", file("u.liquid", `<u>${good}</u>`)),
      ).rejects.toThrow(/would remove <u>/)
    },
  )

  it("delivers with a stored template, and falls back to the shipped one when a stored body fails", async () => {
    const { env } = fixture()
    const store = await openStore({ env })
    store.templates.save({ key: KEY, channel: "text", language: "ru" }, "МОЙ {{ summary }}", "fixture")
    store.templates.save({ key: KEY, channel: "telegram", language: "ru" }, "{{ nothing_here }}", "fixture")
    await store.close()
    const templates = async (kind: string, language: string) => {
      const database = await openCache(env.MESSAGING_STORE as string)
      try {
        return storedTemplateBodies(database, `report/${kind}`, language)
      } finally {
        database.close()
      }
    }

    const prepared = await prepareReport(SAMPLE, {
      language: "ru",
      now: Date.parse("2026-11-06T08:30:00+03:00"),
      templates,
    })

    expect(prepared?.text).toBe("МОЙ Two replies are waiting, one payment is overdue.")
    expect(prepared?.telegram).toEqual([expect.stringMatching(/Two replies are waiting/)])
    expect(prepared?.run.reasons).toEqual(["report.template-failed"])
    const failing = await prepareReport(SAMPLE, {
      language: "ru",
      now: 0,
      templates: async () => {
        throw new Error("store locked")
      },
    })
    expect(failing?.run.reasons).toEqual(["report.template-failed"])
  })
})

describe("templates of one digest schedule", () => {
  const withSchedule = (name: string) => {
    const made = fixture()
    const file = join(made.env.FIXTURE_STATE_DIR ?? "", "schedules", name, "schedule.json")
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, JSON.stringify({ name, kind: "agent", argv: [], when: { daily: "08:30" }, environment: {} }))
    return made
  }

  it("takes report/<schedule> for an agent schedule, falls back to the morning digest's, and keeps them apart", async () => {
    const { run, item, file, env, answers } = withSchedule("weekly")
    const morning = `<b>Morning</b>\n${shipped("telegram")}`
    await run("edit", KEY, "--channel", "telegram", "--file", file("m.liquid", morning))
    await run("show", "report/weekly", "--channel", "telegram")
    expect(item()).toMatchObject({ key: "report/weekly", source: "inherited", body: morning })

    const weekly = `<b>Week</b>\n${shipped("telegram")}`
    await run("edit", "report/weekly", "--channel", "telegram", "--file", file("w.liquid", weekly))
    expect(item()).toMatchObject({ changed: true })
    await run("show", KEY, "--channel", "telegram")
    expect(item()).toMatchObject({ body: morning })
    await run("list", "channel:telegram")
    const listed = answers.at(-1) as { items: { key: string; language: string; source: string }[] }
    expect(listed.items).toContainEqual(
      expect.objectContaining({ key: "report/weekly", language: "ru", source: "stored" }),
    )

    const database = await openCache(env.MESSAGING_STORE ?? "")
    try {
      expect(storedTemplateBodies(database, "report/weekly", "ru").telegram).toBe(weekly)
    } finally {
      database.close()
    }
  })

  it("keeps a removed schedule's templates reachable, and gives a schedule named after a message no key", async () => {
    const { run, item, file, root } = withSchedule("weekly")
    await run("edit", "report/weekly", "--channel", "text", "--file", file("w.liquid", `Week\n${shipped("text")}`))
    rmSync(join(root, "state", "schedules", "weekly"), { recursive: true })
    await run("reset", "report/weekly", "--channel", "text")
    expect(item()).toMatchObject({ key: "report/weekly", changed: true })
    expect(reportKeysOf("morning-digest", "weekly-gaps")).toEqual(["report/morning-digest"])
  })

  it("refuses report/<name> when no agent schedule has that name", async () => {
    const { run } = withSchedule("weekly")
    await expect(run("show", "report/daily", "--channel", "telegram")).rejects.toThrow("no template report/daily")
  })
})
