import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import { describeProgram } from "@wirecat/cli-base/commands"
import { timezoneOf } from "@wirecat/cli-base/query"
import { Command } from "commander"
import * as v from "valibot"
import { afterEach, describe, expect, it } from "vitest"
import { withoutLocal } from "../../../test/local-times.fixture.js"
import { answerEntitySchema } from "../../cli/answer-entity.js"
import { commandsCommand } from "../../cli/commands-command.js"
import { provide } from "../../cli/context.js"
import { run } from "../../cli/program.js"
import { runsCommand } from "../../cli/runs/command.js"
import type { CrmActivity, CrmStageEntry } from "../../domain/crm.js"
import type { DealKind } from "../../domain/deals.js"
import { dayIn } from "../../domain/moment.js"
import { CRM_OPENS } from "../../domain/providers.js"
import { toolsFromCommands } from "../../mcp/agent.js"
import { pull } from "../../meetings/index.js"
import { fakeMeetingSource } from "../../meetings/testing/index.js"
import type { AppIdentity } from "../../ports/app.js"
import { SendJournal, sendsPathFor } from "../../sends/journal.js"
import type { Level } from "../../sends/permissions.js"
import { dealContext } from "../../services/deal-context.js"
import { openCache } from "../../store/open.js"
import { crmSettingKey, saveCrmSetting } from "../../store/sqlite/crm-settings.js"
import { type MessageStore, openStore } from "../../store/store.js"
import type { CrmCallContext } from "../source.js"
import {
  exampleDeal,
  exampleLead,
  exampleOrganization,
  examplePerson,
  fakeCrmSource,
  SALES_PIPELINE,
} from "../testing/index.js"
import { type CrmWriteCapabilities, crmAlsoChecks } from "../writer.js"
import { addCrmCommands, type CrmCommandOptions, type CrmRun } from "./index.js"

const APP: AppIdentity = {
  command: "crm",
  appName: "example-crm-cli",
  envPrefix: "CRM",
  description: "synthetic",
  version: "1.0.0",
}
const PORTAL = { provider: "example-crm", account: "portal" }

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

const commandAt = (root: Command, argv: readonly string[]): Command => {
  let at = root
  for (const word of argv) {
    const next = at.commands.find((one) => one.name() === word)
    if (!next) break
    at = next
  }
  return at
}

const WRITES: CrmWriteCapabilities = {
  kinds: ["deal", "lead"],
  verbs: ["create", "update", "move", "close", "remove"],
  idempotent: false,
}

const setup = async (
  extra: Partial<CrmRun> = {},
  options: Partial<CrmCommandOptions> & {
    permissions?: Record<string, Level>
    idempotent?: boolean
    storeNow?: () => number
  } = {},
) => {
  const path = join(mkdtempSync(join(tmpdir(), "crm-cli-")), "store.db")
  const store = await openStore({ path, ...(options.storeNow ? { now: options.storeNow } : {}) })
  opened.push(store)
  await store.accounts.registerProvider({
    name: "example-crm",
    kind: "crm",
    aliases: [],
    command: "crm",
    opens: CRM_OPENS,
  })
  const source = fakeCrmSource({
    capabilities: {
      idempotent: options.idempotent ?? false,
      ...(options.writes?.activities ? { activities: options.writes.activities } : {}),
    },
  })
  const home = mkdtempSync(join(tmpdir(), "crm-writes-"))
  const env = { HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, CRM_STATE_DIR: home }
  const alsoChecks: { value?: (kind: string, verb: string) => readonly string[] } = {}
  const writes = () => ({
    ...(alsoChecks.value ? { alsoChecks: alsoChecks.value } : {}),
    writer: source,
    app: APP,
    self: "7",
    env,
    settings: () => ({
      profile: "work",
      permissions: options.permissions ?? {},
      permissionSources: {},
      // A CRM limits its own rate: a write never reads the profile's send limit, so 0 refuses nothing.
      sendsPerHour: 0,
    }),
  })
  const journal = () => new SendJournal(sendsPathFor(APP, "work", env)).entries()
  source.put("organization", exampleOrganization("c1"))
  source.put("person", examplePerson("p1", { email: "person@example.com" }))
  source.put(
    "deal",
    exampleDeal("d1", {
      title: "Example website",
      amount: "1500.50",
      currency: "EUR",
      organization: "c1",
      people: [{ externalId: "p1", role: "contact" }],
    }),
  )
  source.put("deal", exampleDeal("d2", { stage: "won" }))
  source.put("lead", exampleLead("l1"))
  const runOf: CrmRun = { profile: "work", account: PORTAL, user: null, store, source: () => source, writes, ...extra }
  let data = ""
  let root = new Command("crm")
  let stdin: string | undefined
  const printed = async (args: string[], tty = false) => {
    root = new Command("crm")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
      .option("--jsonl")
      .option("--offline")
      .option("--full")
      .option("--timeout <duration>")
      .option("--yes")
      .option("--dry-run")
    const { permissions: _permissions, idempotent: _idempotent, storeNow: _storeNow, ...mount } = options
    addCrmCommands(root, { app: APP, open: async () => runOf, ...mount })
    provide(root, {
      streams: { data: (text: string) => (data += text), diagnostic: () => undefined },
      tty,
      ...(stdin === undefined ? {} : { stdin: Readable.from([stdin]) }),
    } as never)
    data = ""
    await root.parseAsync(args, { from: "user" })
    return data
  }
  const cli = async (...args: string[]) => {
    await printed([...args, "--json"])
    const envelope = JSON.parse(data) as Record<string, unknown> & { item?: unknown; items?: unknown[] }
    const schema = answerEntitySchema(commandAt(root, args))
    if (!schema) throw new Error(`${args.join(" ")} declares no answer entity`)
    // A --dry-run answers the shared preview, never the command's own entity.
    for (const item of args.includes("--dry-run") ? [] : (envelope.items ?? [envelope.item])) {
      const parsed = v.safeParse(schema, item)
      if (!parsed.success)
        throw new Error(
          `${args.join(" ")}: ${parsed.issues.map((one) => `${v.getDotPath(one)} ${one.message}`).join("; ")}`,
        )
    }
    return envelope as Record<string, unknown> & { item: Record<string, unknown>; items: Record<string, unknown>[] }
  }
  const withStdin = async (text: string, ...args: string[]) => {
    stdin = text
    try {
      return await cli(...args)
    } finally {
      stdin = undefined
    }
  }
  return { path, store, source, cli, withStdin, printed, journal, alsoChecks, run: runOf }
}

describe("CRM commands", () => {
  it("sync, then read deals, leads, pipelines and stages from the store in the shared shapes", async () => {
    const { cli } = await setup()
    const synced = await cli("sync")
    expect(synced.item).toMatchObject({ state: "complete", complete: true, provider: "example-crm" })
    const status = await cli("store", "status")
    expect(status.items.find(({ kind }) => kind === "deal")).toMatchObject({
      scope: { setting: "mine", explicit: false, applied: { mode: "all" } },
    })
    const deals = await cli("deals", "list")
    expect(deals.items.map(({ external_id }) => external_id).sort()).toEqual(["d1", "d2"])
    const open = await cli("deals", "list", "status:open")
    expect(open.items).toHaveLength(1)
    expect(open.items[0]).toMatchObject({
      title: "Example website",
      amount: "1500.50",
      currency: "EUR",
      account: PORTAL,
      untrusted: expect.arrayContaining(["title"]),
    })
    const shown = await cli("deals", "show", open.items[0]?.ref as string)
    expect(shown.item).toMatchObject({ organization: { name: "Example company c1" }, people: [{ role: "contact" }] })
    expect((await cli("leads", "list")).items).toHaveLength(1)
    const pipelines = await cli("pipelines", "list")
    expect(pipelines.items.map(({ kind }) => kind).sort()).toEqual(["deal", "lead"])
    const funnel = await cli("pipelines", "show", pipelines.items.find(({ kind }) => kind === "deal")?.ref as string)
    expect(funnel.item).toMatchObject({ totals: { items: 2, open: 1, won: 1 } })
    const stages = await cli("stages", "list", "kind:lead")
    expect(stages.items.map(({ name }) => name)).toEqual(["New", "Converted", "Junk"])
  })

  it("deals show lists the calls of the deal's client, linked by the phone the call came from (NEED-2600)", async () => {
    const { cli, source, store } = await setup()
    source.put("person", examplePerson("p1", { email: "person@example.com", phone: "+7 916 123-45-67" }))
    await cli("sync")
    const accountId = await store.accounts.saveAccount({ provider: "pbx-example", account: "office" }, { name: null })
    const client = {
      identityExternalId: "phone:+79161234567",
      phone: "+79161234567",
      email: null,
      displayName: null,
      externalId: null,
      role: "client",
      joinedAt: null,
      leftAt: null,
      durationMs: null,
      sessions: null,
      metadata: null,
    }
    const calls = fakeMeetingSource({ provider: "pbx-example", participants: async () => [client] })
    await pull(calls, store.meetings, { accountId, now: 4000 })
    await store.people.scanMatches()

    const deal = (await cli("deals", "list", "status:open")).items[0] as { ref: string }
    const shown = (await cli("deals", "show", deal.ref)).item

    expect(shown.meetings).toMatchObject([
      {
        ref: expect.stringMatching(new RegExp(`^meeting:${accountId}/`)),
        account: { provider: "pbx-example", account: "office" },
        has_transcript: true,
        people: [(shown.people as { ref: string }[])[0]?.ref],
      },
    ])
    expect(shown.untrusted).toContain("meetings.title")
  })

  it("fields list answers a kind's synced fields in b24's shape, pages them, and refuses an unknown kind", async () => {
    const { cli, source } = await setup()
    source.setFields("person", [
      { code: "UF_NOTE", label: "Note", type: "string", multiple: true, filterable: false },
      { code: "UF_TIER", label: null, type: "integer", multiple: false, filterable: true },
    ])
    expect((await cli("fields", "list", "deals")).items).toEqual([])
    await cli("sync")
    expect((await cli("fields", "list", "deals")).items).toEqual([
      {
        code: "UF_SOURCE",
        label: "Source",
        type: "enumeration",
        multiple: false,
        filterable: true,
        options: [
          { id: "1", label: "Website" },
          { id: "2", label: "Fair" },
        ],
        untrusted: ["label", "options.label"],
      },
    ])
    const first = await cli("fields", "list", "people", "--limit", "1")
    expect(first.items.map(({ code }) => code)).toEqual(["UF_NOTE"])
    expect(first.page).toMatchObject({ has_more: true, limit: 1 })
    expect((await cli("fields", "list", "people", "--limit", "1", "--all")).items).toHaveLength(2)
    await expect(cli("fields", "list", "products")).rejects.toMatchObject({
      code: "validation_error",
      details: { reason: "field.unknown-kind", allowed: ["deals", "leads", "people", "organizations"] },
    })
  })

  it("pages a list, and shows only this profile's copies", async () => {
    const { cli, store } = await setup()
    await cli("sync")
    const first = await cli("deals", "list", "--limit", "1")
    expect(first.items).toHaveLength(1)
    expect(first.page).toMatchObject({ has_more: true })
    const own = await store.deals.add({ by: "owner", kind: "lead", title: "Owner's own lead" })
    await expect(cli("leads", "show", own.ref)).rejects.toMatchObject({ code: "not_found" })
    await expect(cli("deals", "show", "12")).rejects.toMatchObject({ code: "validation_error" })
  })

  it("pipelines show is the board: each stage's deals and their sum per currency, exact and apart", async () => {
    const { cli, printed, source } = await setup()
    source.setPipelines("lead", [])
    source.put("deal", exampleDeal("d3", { amount: "0.10", currency: "EUR" }))
    source.put("deal", exampleDeal("d4", { amount: "0.20", currency: "EUR" }))
    source.put("deal", exampleDeal("d5", { stage: "quote", amount: "200", currency: "USD" }))
    source.put("deal", exampleDeal("d6"))
    await cli("sync")
    const board = await cli("pipelines", "show")
    expect(board.item).toMatchObject({ name: "Example sales", kind: "deal", account: PORTAL })
    expect(board.item.stages).toEqual([
      expect.objectContaining({
        name: "New",
        outcome: "open",
        items: 4,
        amounts: [{ amount: "1500.80", currency: "EUR", items: 3 }],
      }),
      expect.objectContaining({
        name: "Quote sent",
        items: 1,
        amounts: [{ amount: "200.00", currency: "USD", items: 1 }],
      }),
      expect.objectContaining({ name: "Won", outcome: "won", items: 1, amounts: [] }),
      expect.objectContaining({ name: "Lost", outcome: "lost", items: 0, amounts: [] }),
    ])
    const text = await printed(["pipelines", "show"], true)
    expect(text).toContain("Example sales (pipeline:")
    expect(text).toContain("1 500.80 EUR")
    expect(text).toContain("in open stages: 5 · 1 500.80 EUR, 200.00 USD")
    expect(text).toContain("won: 1 · lost: 0 · win rate 100%")
  })

  it("a deal first synced already lost reached the first stage, and a removed stage nobody stands in leaves (BUG-7)", async () => {
    const { cli, source } = await setup()
    source.setPipelines("lead", [])
    source.put("deal", exampleDeal("d3", { stage: "lost" }))
    source.put("deal", exampleDeal("d4", { stage: "lost" }))
    await cli("sync")
    const funnel = (await cli("pipelines", "show")).item.stages as { name: string; reached: number }[]
    expect(funnel.find(({ name }) => name === "New")?.reached).toBe(4)

    source.setPipelines("deal", [
      { ...SALES_PIPELINE, stages: SALES_PIPELINE.stages.filter(({ externalId }) => externalId !== "quote") },
    ])
    await cli("sync")
    const names = ((await cli("pipelines", "show")).item.stages as { name: string }[]).map(({ name }) => name)
    expect(names).toEqual(["New", "Won", "Lost"])
  })

  it("a closed deal edited later keeps the day it closed (BUG-8)", async () => {
    const { cli, source } = await setup()
    const won = Date.UTC(2026, 9, 3, 12)
    source.put("deal", exampleDeal("d2", { stage: "won", updatedAt: won }))
    await cli("sync")
    source.put("deal", exampleDeal("d2", { stage: "won", title: "Renamed", updatedAt: Date.UTC(2026, 10, 14, 12) }))
    await cli("sync")
    const d2 = (await cli("deals", "list", "status:won")).items.find(({ external_id }) => external_id === "d2")
    expect(d2).toMatchObject({ title: "Renamed", closed_date: "2026-10-03" })

    const lost = Date.UTC(2026, 10, 14, 23, 30)
    source.put("deal", exampleDeal("d2", { stage: "lost", updatedAt: lost }))
    await cli("sync")
    const again = (await cli("deals", "list", "status:lost")).items.find(({ external_id }) => external_id === "d2")
    expect(again).toMatchObject({ closed_date: dayIn(lost, timezoneOf()) })
  })

  it("deals list narrows by when it changed, was made or closed, and by its owner", async () => {
    const { cli, path, source } = await setup()
    const DAY = 86_400_000
    const now = Date.now()
    source.put("deal", exampleDeal("d3", { assignee: "7", createdAt: now - 40 * DAY, updatedAt: now - 3_600_000 }))
    source.put("deal", exampleDeal("d4", { assignee: "9", createdAt: now - 2 * DAY, updatedAt: now - 3 * DAY }))
    source.put(
      "deal",
      exampleDeal("d5", { stage: "won", closedDate: new Date(now - 2 * DAY).toISOString().slice(0, 10) }),
    )
    await cli("sync")
    const ids = async (...query: string[]) =>
      (await cli("deals", "list", ...query)).items.map(({ external_id }) => external_id).sort()

    await expect(cli("deals", "list", "owner:me")).rejects.toMatchObject({ details: { reason: "crm.owner-unknown" } })
    const database = await openCache(path)
    saveCrmSetting(database, crmSettingKey(PORTAL, "self"), "7", now)
    database.close()
    expect(await ids("updated:>=1d", "owner:me")).toEqual(["d3"])
    expect(await ids("created:>=30d", "owner:9")).toEqual(["d4"])
    expect(await ids("closed:>=7d")).toEqual(["d5"])
    expect(await ids("owner:none", "status:open")).toEqual(["d1"])
    const listed = await cli("deals", "list", "updated:>=1d")
    expect(listed.meta).toMatchObject({ timezone: expect.any(String), window: { since: expect.any(String) } })
    const both = await cli("deals", "list", "updated:>=1d", "created:>=30d")
    expect(both.meta).toMatchObject({ timezone: expect.any(String) })
    expect(both.meta).not.toHaveProperty("window")
  })

  it("pipelines show over a window: the cohort, what closed in it, the cycle, owners and lost reasons", async () => {
    const { cli, printed, source } = await setup()
    const DAY = 86_400_000
    const now = Date.now()
    const today = (days: number) => new Date(now - days * DAY).toISOString().slice(0, 10)
    source.setPipelines("lead", [])
    source.put("deal", exampleDeal("d1", { createdAt: now - 400 * DAY }))
    source.put("deal", exampleDeal("d2", { stage: "won", createdAt: now - 400 * DAY, closedDate: today(400) }))
    source.put(
      "deal",
      exampleDeal("d3", {
        stage: "won",
        assignee: "7",
        createdAt: Date.parse(`${today(10)}T00:00:00Z`),
        closedDate: today(2),
      }),
    )
    source.put(
      "deal",
      exampleDeal("d4", {
        stage: "lost",
        assignee: "7",
        createdAt: now - 5 * DAY,
        closedDate: today(1),
        closedReason: "price",
      }),
    )
    source.put("deal", exampleDeal("d5", { assignee: "9", createdAt: now - 3 * DAY, amount: "10", currency: "EUR" }))
    await cli("sync")
    const shown = await cli("pipelines", "show", "--since-time", "30d")
    expect(shown.meta).toMatchObject({ timezone: expect.any(String), window: { since: expect.any(String) } })
    const report = shown.item
    expect(report.totals).toMatchObject({ items: 3, open: 1, won: 1, lost: 1, win_rate: 0.5 })
    expect(report.closed).toMatchObject({ won: 1, lost: 1, win_rate: 0.5 })
    expect(report.cycle).toEqual({ median_days: 8, items: 1 })
    expect(report.lost_reasons).toEqual([{ reason: "price", items: 1 }])
    expect(report.owners).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assignee: "portal/user/7", won: 1, lost: 1, open: 0 }),
        expect.objectContaining({ assignee: "portal/user/9", open: 1 }),
      ]),
    )
    expect(report.history).toEqual({ exact: 0, copy: 3 })
    expect(report.window).toMatchObject({ since: expect.any(String), until: null })
    const text = await printed(["pipelines", "show", "--since-time", "30d"], true)
    expect(text).toContain("closed in the window: won 1 (—) · lost 1 · win rate 50%")
    expect(text).toContain("days to win: 8 (median of 1)")
    expect((await cli("pipelines", "show")).item.totals).toMatchObject({ items: 5 })
    const empty = (await cli("pipelines", "show", "--until-time", "2000-01-01")).item
    expect(empty.totals).toMatchObject({ items: 0, win_rate: null })
    expect(empty.cycle).toEqual({ median_days: null, items: 0 })
  })

  it("deals show lists the stages a deal entered, and stages list names each stage's task rule", async () => {
    const { cli, path, source } = await setup()
    await cli("sync")
    source.put("deal", exampleDeal("d1", { title: "Example website", organization: "c1", stage: "quote" }))
    await cli("sync")
    const ref = (await cli("deals", "list")).items.find(({ external_id }) => external_id === "d1")?.ref as string
    expect(withoutLocal((await cli("deals", "show", ref)).item.stage_history)).toEqual([
      { from: null, to: "New", at: expect.any(String), exact: false },
      { from: "New", to: "Quote sent", at: expect.any(String), exact: false },
    ])
    const database = await openCache(path)
    saveCrmSetting(database, crmSettingKey(PORTAL, "stage-tasks"), { quote: { title: "Send it", due_days: 2 } }, 1)
    database.close()
    const stages = (await cli("stages", "list", "kind:deal")).items
    expect(stages.find(({ name }) => name === "Quote sent")?.stage_task).toEqual({ title: "Send it", due_days: 2 })
    expect(stages.find(({ name }) => name === "New")?.stage_task).toBeNull()
  })

  it("pipelines show names the pipeline when the CRM has several, and never reads the owner's own", async () => {
    const { cli, source, store } = await setup()
    source.setPipelines("deal", [SALES_PIPELINE, { ...SALES_PIPELINE, externalId: "deal-2", name: "Example repairs" }])
    source.put("deal", exampleDeal("d3", { pipeline: "deal-2", amount: "50", currency: "EUR" }))
    await cli("sync")
    const refused = cli("pipelines", "show")
    await expect(refused).rejects.toMatchObject({
      code: "validation_error",
      details: { reason: "crm.pipeline-required", param: "pipeline", allowed: expect.any(Array) },
    })
    await expect(refused).rejects.toThrow(/3 pipelines; name one: Example leads \(pipeline:\d+\), Example repairs/)
    const repairs = await cli("pipelines", "show", "example repairs")
    expect(repairs.item.stages).toContainEqual(
      expect.objectContaining({ name: "New", items: 1, amounts: [{ amount: "50.00", currency: "EUR", items: 1 }] }),
    )
    await store.deals.addPipeline({ by: "owner", kind: "deal", name: "Own", stages: ["Lead"] })
    await expect(cli("pipelines", "show", "Own")).rejects.toMatchObject({ code: "not_found" })
  })

  it("a sync its page budget stops answers partial, with the step that goes on", async () => {
    const { cli } = await setup()
    const stopped = await cli("sync", "--max-pages", "8")
    expect(stopped.item).toMatchObject({ state: "partial", stopped: "requests" })
    expect(stopped.meta).toMatchObject({ complete: false })
    expect(stopped.next).toEqual([
      expect.objectContaining({ step: "crm.sync", command: "sync", args: { max_pages: 8 } }),
    ])
    const status = await cli("store", "status")
    expect(status.items.map(({ kind, state }) => [kind, state])).toContainEqual(["deal", "partial"])
  })

  it("a sync that fails on a malformed unassigned setting offers no retry and names the setting to change", async () => {
    const scoped = fakeCrmSource({ self: "7" })
    const { path, cli } = await setup({ source: () => scoped })
    const database = await openCache(path)
    database
      .prepare("INSERT INTO store_settings (key, value, at) VALUES (?, ?, 1)")
      .run(`crm.${PORTAL.provider}:${PORTAL.account}.unassigned`, JSON.stringify(["bot"]))
    database.close()
    const failed = await cli("sync")
    expect(failed.next).toBeUndefined()
    expect(failed.item.hint).toContain(
      `fix the setting: crm config set crm.${PORTAL.provider}:${PORTAL.account}.unassigned`,
    )
    expect(failed.meta).toMatchObject({
      issues: expect.arrayContaining([{ code: "validation_error", reason: "sync.partial", source: "crm:deal" }]),
    })
  })

  it("store apply counts the contacts scope mine would remove, and removes them only with --yes under mine", async () => {
    const { path, source, cli, store } = await setup()
    source.put("person", examplePerson("p2"))
    source.put("deal", exampleDeal("d3", { assignee: "9", people: [{ externalId: "p2", role: "contact" }] }))
    await cli("sync")
    const set = async (name: string, value: string) => {
      const database = await openCache(path)
      database
        .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, 1)")
        .run(`crm.${PORTAL.provider}:${PORTAL.account}.${name}`, JSON.stringify(value))
      database.close()
    }
    await set("self", "7")
    await set("scope", "all")
    const counted = { contacts: 1, persons: 1, persons_kept: 0, names: 0 }
    expect((await cli("store", "apply")).item).toEqual({ ...counted, applied: false })
    await expect(cli("store", "apply", "--yes")).rejects.toMatchObject({ code: "validation_error" })
    expect(await store.crm.count(PORTAL, "person")).toBe(2)
    await set("scope", "mine")
    expect((await cli("store", "apply", "--yes")).item).toEqual({ ...counted, applied: true })
    expect(await store.crm.count(PORTAL, "person")).toBe(1)
  })

  it("search all finds a deal by a word of its title", async () => {
    const { cli } = await setup()
    await cli("sync")
    const found = await cli("search", "all", "website", "--only", "crm")
    expect(found.items).toEqual([
      expect.objectContaining({ kind: "deal", title: "Example website", provider: "example-crm" }),
    ])
  })

  it("search all in a CLI without models names the tools that have the download, never its own", async () => {
    const { cli } = await setup()
    await cli("sync")
    const found = await cli("search", "all", "website")
    const hints = JSON.stringify(found.missing)
    expect(hints).toContain("embeddinggemma-gpu is not downloaded")
    expect(hints).not.toContain("crm models download")
    expect(hints).toContain("(tg, max or wa)")
  })

  it("pass the command lint every CLI runs on its tree", async () => {
    const definition = {
      app: APP,
      commands: () => {
        const root = new Command("crm")
        addCrmCommands(root, {
          app: APP,
          open: () => Promise.reject(new Error("not opened")),
          writes: {
            ...WRITES,
            kinds: [...WRITES.kinds, "person", "organization"],
            idempotent: true,
            activities: ["comment", "task"],
          },
          live: ["person", "organization", "user"],
          activities: true,
        })
        return [commandsCommand(APP), runsCommand(APP), ...root.commands]
      },
    }
    const streams = captureStreams()
    expect(await run(["commands", "--json"], definition, { streams, tty: false, env: {} })).toBe(0)
    const folder = mkdtempSync(join(tmpdir(), "crm-lint-"))
    const document = join(folder, "commands.json")
    writeFileSync(document, streams.stdout.join(""))
    // Run from an empty folder: from the repository, cli-dev also reads cli-core's src and its baseline.
    const lint = spawnSync(join(process.cwd(), "node_modules/.bin/cli-dev"), ["lint", "--commands", document], {
      cwd: folder,
      encoding: "utf8",
    })
    // `compact` joins the vocabulary with cli-base #887; until cli-core takes that release, the lint does not know it.
    const notYetVerb = 'unknown-verb  store compact: "compact" is not a verb or view noun in the vocabulary'
    const rules = [...`${lint.stdout}${lint.stderr}`.matchAll(/^(?:high|medium|low)\s+(\S+.*)$/gmu)]
      .map(([, rule]) => rule)
      .filter((rule) => rule !== notYetVerb)
    expect(rules).toEqual([])
    expect(`${lint.stdout}${lint.stderr}`).toMatch(/lint: [01] violations?/)
  })
})

describe("CRM write commands", () => {
  const synced = async (options: Parameters<typeof setup>[1] = {}) => {
    const harness = await setup({}, { writes: { ...WRITES, idempotent: options.idempotent ?? false }, ...options })
    await harness.cli("sync")
    const open = await harness.cli("deals", "list", "status:open")
    return { ...harness, ref: open.items[0]?.ref as string }
  }

  it("exist only when the CLI passes the writer's capabilities", () => {
    const root = new Command("crm")
    addCrmCommands(root, { app: APP, open: () => Promise.reject(new Error("not opened")) })
    const deals = root.commands.find((one) => one.name() === "deals")
    expect(deals?.commands.map((one) => one.name())).toEqual(["list", "show"])
  })

  it("refuses money the store cannot keep before anything is sent (BUG-3)", async () => {
    const { cli, source } = await synced()
    await expect(cli("deals", "create", "--title", "X", "--amount", "10", "--currency", "XYZ")).rejects.toMatchObject({
      details: { reason: "money.currency", param: "--currency" },
    })
    await expect(
      cli("deals", "create", "--title", "X", "--amount", "10.555", "--currency", "EUR"),
    ).rejects.toMatchObject({ details: { reason: "money.amount", param: "--amount" } })
    expect(source.writes).toEqual([])
  })

  it("create writes to the CRM once, journals it and stores the CRM's copy", async () => {
    const { cli, source, journal } = await synced()
    const made = await cli("deals", "create", "--title", "Example kitchen", "--amount", "15000", "--currency", "eur")
    const deal = made.item.deal as Record<string, unknown>
    expect(deal).toMatchObject({ title: "Example kitchen", amount: "15000.00", currency: "EUR", status: "open" })
    expect(source.writes).toEqual([expect.objectContaining({ verb: "create", kind: "deal" })])
    expect(journal()).toEqual([
      expect.objectContaining({ outcome: "sent", key: "deals.create", operationId: made.item.operation_id }),
    ])
    expect((await cli("deals", "show", deal.ref as string)).item).toMatchObject({ title: "Example kitchen" })
  })

  it("an update that sets a stage also checks the move key, and a won stage the close key", async () => {
    const moveDenied = await synced({ permissions: { "deals.move": "deny" } })
    await expect(moveDenied.cli("deals", "update", moveDenied.ref, "--stage", "Quote sent")).rejects.toMatchObject({
      code: "permission_error",
    })
    const closeDenied = await synced({ permissions: { "deals.close": "deny" } })
    await expect(closeDenied.cli("deals", "update", closeDenied.ref, "--stage", "won")).rejects.toMatchObject({
      code: "permission_error",
    })
    await expect(closeDenied.cli("deals", "move", closeDenied.ref, "Won")).rejects.toMatchObject({
      code: "permission_error",
    })
    expect([...moveDenied.source.writes, ...closeDenied.source.writes]).toEqual([])
    const moved = await closeDenied.cli("deals", "update", closeDenied.ref, "--stage", "Quote sent")
    expect(moved.item.deal).toMatchObject({ stage: "Quote sent" })
  })

  it("refuses to move a row of another account than the profile's live one, and writes nothing", async () => {
    const { cli, ref, source, run } = await synced()
    Object.assign(run, { account: { provider: "example-crm", account: "other-portal" } })
    await expect(cli("deals", "move", ref, "Quote sent")).rejects.toMatchObject({ code: "not_found" })
    await expect(cli("deals", "move", "d1", "Quote sent")).rejects.toMatchObject({ code: "validation_error" })
    expect(source.writes).toEqual([])
  })

  it("giving a record to another CRM user checks crm.assign-others, denied by default", async () => {
    const { cli, ref, source } = await synced()
    await expect(cli("deals", "update", ref, "--owner", "9")).rejects.toMatchObject({ code: "permission_error" })
    expect(source.writes).toEqual([])
    await cli("deals", "update", ref, "--owner", "7")
    expect(source.writes).toHaveLength(1)
  })

  it("move and close write through, and the reason is kept", async () => {
    const { cli, ref } = await synced()
    expect((await cli("deals", "move", ref, "quote sent")).item.deal).toMatchObject({ stage: "Quote sent" })
    const closed = await cli("deals", "close", ref, "lost", "--reason", "Example: chose another supplier")
    expect(closed.item.deal).toMatchObject({ status: "lost", closed_reason: "Example: chose another supplier" })
  })

  it("move to a base stage's stage:<id> writes the one stage mapped there, and refuses many or none", async () => {
    const { cli, ref, store, source } = await synced()
    await store.baseStages.confirm({ all: true })
    const base = await store.baseStages.show("deal")
    // The owner's language is unset, so the default names are Russian: columns by place.
    const at = (name: "Proposal" | "Negotiation") => base.stages[name === "Proposal" ? 2 : 3]?.ref as string
    const moved = await cli("deals", "move", ref, at("Negotiation"))
    expect(moved.item.deal).toMatchObject({ stage: "Quote sent", base_stage: { ref: at("Negotiation") } })

    const first = (await store.baseStages.mappings({ kind: "deal" })).find(({ name }) => name === "New")?.ref as string
    await store.baseStages.map(first, at("Negotiation"))
    const refused = cli("deals", "move", ref, at("Negotiation"))
    await expect(refused).rejects.toMatchObject({
      code: "validation_error",
      details: {
        reason: "stage.choice-required",
        candidates: [
          { ref: first, name: "New", external_id: "new", outcome: "open" },
          expect.objectContaining({ name: "Quote sent" }),
        ],
      },
    })
    await expect(cli("deals", "move", ref, at("Proposal"))).rejects.toMatchObject({
      details: { reason: "stage.unmapped" },
    })
    expect(source.writes).toHaveLength(1)
    expect((await cli("deals", "move", ref, first)).item.deal).toMatchObject({ stage: "New" })
    await store.crm.savePipelines({ provider: "example-crm", account: "portal-other" }, "deal", [
      {
        externalId: "x",
        name: "Elsewhere",
        stages: [{ externalId: "x1", name: "Open", position: 1, outcome: "open" }],
      },
    ])
    await store.crm.saveItems({ provider: "example-crm", account: "portal-other" }, "deal", [
      { externalId: "far", title: "Far", pipeline: "x", stage: "x1" },
    ])
    const far = (await store.crm.refOf({ provider: "example-crm", account: "portal-other" }, "deal", "far")) as string
    await expect(cli("deals", "move", far, at("Negotiation"))).rejects.toMatchObject({ code: "not_found" })
  })

  it("a refused move to a base stage prints the candidates in its JSON error", async () => {
    const { store } = await synced()
    await store.baseStages.confirm({ all: true })
    const base = await store.baseStages.show("deal")
    const negotiation = base.stages[3]?.ref as string
    const first = (await store.baseStages.mappings({ kind: "deal" })).find(({ name }) => name === "New")?.ref as string
    await store.baseStages.map(first, negotiation)
    const ref = (await store.deals.list({ status: "open" })).items[0]?.ref as string
    const definition = {
      app: APP,
      commands: () => {
        const root = new Command("crm")
        addCrmCommands(root, {
          app: APP,
          open: async () => ({
            profile: "work",
            account: PORTAL,
            user: null,
            store,
            source: () => fakeCrmSource(),
            writes: () => ({}) as never,
          }),
          writes: WRITES,
        })
        return [...root.commands]
      },
    }
    const streams = captureStreams()
    expect(await run(["deals", "move", ref, negotiation, "--json"], definition, { streams, tty: false, env: {} })).toBe(
      2,
    )
    const printed = JSON.parse([...streams.stdout, ...streams.stderr].join("").trim().split("\n").at(-1) as string)
    expect(printed.error).toMatchObject({
      code: "validation_error",
      reason: "stage.choice-required",
      details: {
        candidates: [
          { ref: first, name: "New", external_id: "new", outcome: "open" },
          expect.objectContaining({ name: "Quote sent", external_id: "quote" }),
        ],
      },
    })
  })

  it("are MCP writes, and --field takes a list", () => {
    const root = new Command("crm")
    addCrmCommands(root, { app: APP, open: () => Promise.reject(new Error("not opened")), writes: WRITES })
    const tools = toolsFromCommands(describeProgram(root))
    const update = tools.find(({ command }) => command === "deals update")
    expect(update?.writes).toBe(true)
    expect(JSON.stringify(update?.input.entries.field)).toContain("array")
    expect(tools.find(({ command }) => command === "deals list")?.writes).toBe(false)
  })

  it("--dry-run previews a write and sends nothing", async () => {
    const { cli, ref, source } = await synced()
    expect((await cli("deals", "delete", ref, "--dry-run")).item).toMatchObject({ preview: true })
    expect(source.writes).toEqual([])
  })

  it("delete asks first, then marks the copy deleted", async () => {
    const { cli, ref, source } = await synced()
    await expect(cli("deals", "delete", ref)).rejects.toMatchObject({ code: "confirmation_required" })
    expect(source.writes).toEqual([])
    expect((await cli("deals", "delete", ref, "--yes")).item).toMatchObject({ ref, removed: 1 })
    expect((await cli("deals", "list", "status:open")).items).toEqual([])
  })

  it("a lost answer is outcome_unknown, journaled, and never sent again", async () => {
    const plain = await synced()
    plain.source.loseNextAnswer()
    await expect(plain.cli("deals", "update", plain.ref, "--title", "Example lost")).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining("sync and look"),
    })
    expect(plain.source.writes).toHaveLength(1)
    expect(plain.journal()).toEqual([expect.objectContaining({ outcome: "outcome_unknown", key: "deals.update" })])
    const keyed = await synced({ idempotent: true })
    keyed.source.loseNextAnswer()
    const lost = keyed.cli("deals", "create", "--title", "Example kitchen")
    await expect(lost).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining("--operation-id"),
    })
  })

  it("--operation-id repeats a write only on a CRM that recognises it", async () => {
    const keyed = await synced({ idempotent: true })
    const first = await keyed.cli("deals", "create", "--title", "Example kitchen", "--operation-id", "op-1")
    const again = await keyed.cli("deals", "create", "--title", "Example kitchen", "--operation-id", "op-1")
    expect((again.item.deal as { ref: string }).ref).toBe((first.item.deal as { ref: string }).ref)
    const plain = await synced()
    await expect(plain.cli("deals", "create", "--title", "x", "--operation-id", "op-1")).rejects.toMatchObject({
      code: "commander.unknownOption",
    })
  })

  it("--field takes a field by label and an option by label, and refuses a neutral or unknown one", async () => {
    const { cli, ref, source } = await synced()
    for (const name of ["stage", "UF_CRM_NOTE"])
      await expect(cli("deals", "update", ref, "--field", `${name}=won`)).rejects.toMatchObject({
        code: "validation_error",
        details: { reason: "field.unknown" },
      })
    await expect(cli("deals", "update", ref, "--field", "source=Mail")).rejects.toMatchObject({
      details: { reason: "field.unknown-option" },
    })
    await expect(cli("deals", "update", ref, "--field", "source=1", "--field", "source=2")).rejects.toMatchObject({
      details: { reason: "deal.field", field: "UF_SOURCE" },
    })
    expect(source.writes).toEqual([])
    const done = await cli("deals", "update", ref, "--field", "Source=fair")
    expect(done.item.deal).toMatchObject({
      provider_metadata: { UF_SOURCE: { label: "Source", value: "Fair", option_id: "2" } },
    })
    expect(done.item.untrusted).toContain("deal.title")
  })

  it("--field gathers a multiple field's repeats, refuses a label two fields share, and clears with an empty value", async () => {
    const { cli, ref, source } = await synced()
    const tag = { code: "UF_TAGS", label: "Tags", type: "string", multiple: true, filterable: false }
    source.setFields("deal", [
      tag,
      { ...tag, code: "UF_TAG_OLD", multiple: false },
      { ...tag, code: "UF_NOTE", label: "Note", multiple: false },
    ])
    await cli("sync")
    await expect(cli("deals", "update", ref, "--field", "Tags=a")).rejects.toMatchObject({
      details: { reason: "field.ambiguous", candidates: [{ code: "UF_TAGS" }, { code: "UF_TAG_OLD" }] },
    })
    const set = await cli("deals", "update", ref, "--field", "UF_TAGS=a", "--field", "UF_TAGS=b", "--field", "note=x")
    expect(set.item.deal).toMatchObject({
      provider_metadata: { UF_TAGS: { label: "Tags", value: ["a", "b"] }, UF_NOTE: { label: "Note", value: "x" } },
    })
    const cleared = await cli("deals", "update", ref, "--field", "note=")
    expect(Object.keys(cleared.item.deal as object)).toContain("provider_metadata")
    expect((cleared.item.deal as { provider_metadata: object }).provider_metadata).not.toHaveProperty("UF_NOTE")
  })

  it("an owner on a CRM copy is its assignee, as the CRM user's identity", async () => {
    const { cli, ref } = await synced()
    const done = await cli("deals", "update", ref, "--owner", "7")
    expect(done.item.deal).toMatchObject({ assignee: "portal/user/7" })
  })

  it("a CLI's own keys are checked by the write", async () => {
    const harness = await setup({}, { writes: WRITES, permissions: { "api.crm.deal.update": "deny" } })
    await harness.cli("sync")
    const ref = (await harness.cli("deals", "list", "status:open")).items[0]?.ref as string
    expect(crmAlsoChecks()(["deals", "move"])).toEqual([{ key: "deals.close", when: "a won or lost stage" }])
    expect(crmAlsoChecks()(["deals", "list"])).toEqual([])
    harness.alsoChecks.value = () => ["api.crm.deal.update"]
    await expect(harness.cli("deals", "update", ref, "--title", "Example")).rejects.toMatchObject({
      code: "permission_error",
    })
    expect(harness.source.writes).toEqual([])
  })

  it("a write the CRM made whose item could not be read back is journaled as sent, and the failure answered", async () => {
    const { cli, ref, source, journal } = await synced()
    source.failNextReadBack()
    await expect(cli("deals", "update", ref, "--title", "Example unread")).rejects.toMatchObject({
      code: "provider_error",
      details: { sent: true, operation_id: expect.any(String) },
    })
    expect(journal()).toEqual([expect.objectContaining({ outcome: "sent", key: "deals.update" })])
  })
})

describe("CRM stage tasks", () => {
  const NOW = Date.UTC(2026, 10, 11)
  const rules = async (path: string, value: Record<string, unknown>) => {
    const database = await openCache(path)
    saveCrmSetting(database, crmSettingKey(PORTAL, "stage-tasks"), value, NOW)
    database.close()
  }
  const tasksOf = async (store: MessageStore, ref: string) =>
    store.tasks.find({ where: { sql: "t.source_group = ?", params: [ref] } })
  const stageTasks = async (cli: (...args: string[]) => Promise<{ item: Record<string, unknown> }>) =>
    (await cli("sync")).item.stage_tasks
  const QUOTE = {
    quote: { title: "Send the quote", due_days: 2 },
    "lead:lead-good": { title: "Call back", due_days: 0 },
  }

  it("open one task per move into a configured stage, none on the first sync, for a new row or another stage", async () => {
    const { path, cli, source, store } = await setup({}, { now: () => NOW })
    await rules(path, QUOTE)
    expect(await stageTasks(cli)).toBe(0)
    const d1 = (await cli("deals", "list", "status:open")).items[0]?.ref as string
    const update = (stage: string) =>
      source.put("deal", exampleDeal("d1", { title: "Example website", organization: "c1", stage }))

    source.put(
      "deal",
      exampleDeal("d1", { title: "Example website", organization: "c1", stage: "quote", assignee: "7" }),
    )
    source.put("deal", exampleDeal("d2", { stage: "quote" }))
    source.put("deal", exampleDeal("d3", { stage: "quote" }))
    source.put("lead", exampleLead("l1", { stage: "lead-good" }))
    expect(await stageTasks(cli)).toBe(3)
    const {
      items: [task],
    } = await tasksOf(store, d1)
    expect(task).toMatchObject({
      title: "Send the quote",
      status: "open",
      dueAt: new Date(NOW + 2 * 86_400_000).toISOString(),
    })
    expect(task?.description).toContain("Example website")
    expect(task?.description).toContain("Quote sent")
    expect(task?.description).toContain("Responsible: CRM user 7")
    expect(await stageTasks(cli)).toBe(0)

    update("won")
    expect(await stageTasks(cli)).toBe(0)
    update("quote")
    expect(await stageTasks(cli)).toBe(1)
    expect((await tasksOf(store, d1)).items).toHaveLength(2)
    expect((await dealContext(store, d1)).tasks.items.map(({ title }) => title)).toEqual([
      "Send the quote",
      "Send the quote",
    ])
  })

  describe("from the CRM's own stage history", () => {
    const HOUR = 3_600_000
    const withHistory = async (entries: CrmStageEntry[], clock: { cli?: () => number; store?: () => number } = {}) => {
      const harness = await setup(
        {},
        { now: clock.cli ?? (() => NOW), ...(clock.store ? { storeNow: clock.store } : {}) },
      )
      const asked: (string | undefined)[] = []
      Object.assign(harness.source, {
        stageHistory: async (kind: DealKind, since: number, after?: string) => {
          asked.push(after)
          const items = entries.filter(
            (one) => one.kind === kind && one.at >= since && Number(one.externalId) > Number(after ?? 0),
          )
          return { items, hasMore: false, cursor: items.at(-1)?.externalId ?? after }
        },
      })
      return { ...harness, asked }
    }
    const entry = (externalId: string, item: string, stage: string, at: number): CrmStageEntry => ({
      externalId,
      kind: "deal",
      item,
      pipeline: SALES_PIPELINE.externalId,
      stage,
      at,
    })

    it("opens a task for each stage entered, one passed between two syncs too, and none again", async () => {
      const history: CrmStageEntry[] = []
      const { path, cli, source, store, asked } = await withHistory(history)
      source.put("deal", exampleDeal("d1"))
      await rules(path, { quote: { title: "Send the quote", due_days: 2 }, won: { title: "Say thanks", due_days: 1 } })
      expect(await stageTasks(cli)).toBe(0)

      // The store stamps when stage tasks last ran by the wall clock, and the history is read from then.
      const later = Date.now() + HOUR
      history.push(
        entry("11", "d1", "quote", later),
        entry("12", "d1", "won", later + HOUR),
        entry("13", "elsewhere", "quote", later + HOUR),
      )
      source.put("deal", exampleDeal("d1", { stage: "won" }))
      expect(await stageTasks(cli)).toBe(2)
      const ref = (await cli("deals", "list")).items.find(({ external_id }) => external_id === "d1")?.ref as string
      expect((await tasksOf(store, ref)).items.map(({ title }) => title).sort()).toEqual([
        "Say thanks",
        "Send the quote",
      ])

      expect(await stageTasks(cli)).toBe(0)
      expect(asked).toContain("13")
    })

    it("an entry on a deal the copy gets only later still opens its task (BUG-10)", async () => {
      const { path, cli, source } = await withHistory([entry("21", "d9", "quote", NOW + HOUR)])
      await rules(path, { quote: { title: "Send the quote", due_days: 2 } })
      expect(await stageTasks(cli)).toBe(0)
      source.put("deal", exampleDeal("d9", { stage: "quote" }))
      expect(await stageTasks(cli)).toBe(1)
      expect(await stageTasks(cli)).toBe(0)
    })

    it("an entry older than a week opens no task when its deal arrives later", async () => {
      let now = NOW
      const { path, cli, source } = await withHistory([entry("31", "d9", "quote", NOW + HOUR)], { cli: () => now })
      await rules(path, { quote: { title: "Send the quote", due_days: 2 } })
      expect(await stageTasks(cli)).toBe(0)
      now = NOW + 30 * 24 * HOUR
      source.put("deal", exampleDeal("d9", { stage: "quote" }))
      expect(await stageTasks(cli)).toBe(0)
    })

    it("counts the history from when the rules were first set, not from the last sync", async () => {
      let now = NOW + 2 * HOUR
      const clock = () => now
      const { path, cli, source } = await withHistory([entry("41", "d9", "quote", NOW + HOUR)], {
        cli: clock,
        store: clock,
      })
      await rules(path, { quote: { title: "Send the quote", due_days: 2 } })
      expect(await stageTasks(cli)).toBe(0)
      now = NOW + 3 * HOUR
      source.put("deal", exampleDeal("d9", { stage: "quote" }))
      expect(await stageTasks(cli)).toBe(1)
    })

    it("a move in the second the rules were set opens its task, though the CRM's history keeps whole seconds", async () => {
      const second = Math.floor(NOW / 1000) * 1000 + 60_000
      const { path, cli, source } = await withHistory([entry("51", "d9", "quote", second)])
      const database = await openCache(path)
      saveCrmSetting(
        database,
        crmSettingKey(PORTAL, "stage-tasks"),
        { quote: { title: "Send the quote", due_days: 2 } },
        second + 300,
      )
      database.close()
      source.put("deal", exampleDeal("d9", { stage: "quote" }))
      expect(await stageTasks(cli)).toBe(1)
    })

    it("reads the history without rules, counts it in the funnel once its deal arrives, and opens no older task", async () => {
      const { path, cli, source, asked } = await withHistory([entry("1", "d9", "quote", NOW - HOUR)])
      source.setPipelines("lead", [])
      await cli("sync")
      source.put("deal", exampleDeal("d9", { stage: "lost" }))
      await cli("sync")
      expect(asked).toContain("1")
      const board = (await cli("pipelines", "show")).item
      const funnel = board.stages as { name: string; reached: number }[]
      // d2 is won; d9, lost, reached Quote sent only by the CRM's own history.
      expect(funnel.find(({ name }) => name === "Quote sent")?.reached).toBe(2)
      expect(board.history).toEqual({ exact: 1, copy: 2 })
      await rules(path, { quote: { title: "Send the quote", due_days: 2 } })
      expect(await stageTasks(cli)).toBe(0)
    })
  })

  it("a dismissed task stays dismissed when its move is read again", async () => {
    const { path, cli, source, store } = await setup({}, { now: () => NOW })
    await rules(path, QUOTE)
    await cli("sync")
    source.put("deal", exampleDeal("d2", { stage: "quote" }))
    expect(await stageTasks(cli)).toBe(1)
    const ref = (await cli("deals", "list", "status:open")).items.find(({ external_id }) => external_id === "d2")
      ?.ref as string
    const {
      items: [task],
    } = await tasksOf(store, ref)
    await store.tasks.edit(task?.ref as string, { status: "dismissed" }, "owner")
    const database = await openCache(path)
    database.prepare("UPDATE store_settings SET value = '0' WHERE key LIKE '%.stage-tasks.after'").run()
    database.close()
    expect(await stageTasks(cli)).toBe(0)
    expect((await tasksOf(store, ref)).items.map(({ status }) => status)).toEqual(["dismissed"])
  })

  it("moves made before the rule was set open none, and a deals move counts at the next sync", async () => {
    const { path, cli, source, store } = await setup({}, { writes: WRITES, now: () => NOW })
    await cli("sync")
    const ref = (await cli("deals", "list", "status:open")).items[0]?.ref as string
    source.put("deal", exampleDeal("d1", { title: "Example website", organization: "c1", stage: "quote" }))
    await cli("sync")
    await cli("deals", "move", ref, "New")
    await rules(path, QUOTE)
    expect(await stageTasks(cli)).toBe(0)
    await cli("deals", "move", ref, "Quote sent")
    expect(await stageTasks(cli)).toBe(1)
    expect((await tasksOf(store, ref)).items).toHaveLength(1)
  })
})

describe("CRM activities", () => {
  const NOW = Date.UTC(2026, 10, 12)
  const HOUR = 3_600_000
  const activity = (externalId: string, on: CrmActivity["on"], fields: Partial<CrmActivity> = {}): CrmActivity => ({
    externalId,
    kind: "call",
    subject: `Example call ${externalId}`,
    body: null,
    dueAt: null,
    done: true,
    assignee: "7",
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - HOUR,
    on,
    ...fields,
  })
  const withActivities = async (listed: CrmActivity[]) => {
    const harness = await setup({}, { now: () => NOW })
    const asked: number[] = []
    Object.assign(harness.source, {
      activities: async (since: number) => {
        asked.push(since)
        return { items: listed, hasMore: false, cursor: String(NOW) }
      },
    })
    return { ...harness, asked }
  }
  const turnOn = async (path: string) => {
    const database = await openCache(path)
    saveCrmSetting(database, crmSettingKey(PORTAL, "activities"), "on", NOW)
    database.close()
  }

  it("reads none until the owner turns them on", async () => {
    const { cli, asked } = await withActivities([activity("a1", [{ kind: "deal", externalId: "d1" }])])
    const synced = await cli("sync")
    expect(synced.item.activities).toBeUndefined()
    expect(asked).toEqual([])
    const ref = (await cli("deals", "list", "status:open")).items[0]?.ref as string
    expect((await cli("deals", "show", ref)).item.activities).toBeUndefined()
  })

  it("keeps those on kept deals, lists open ones first in show, and reads after the last read next time", async () => {
    const { cli, path, source, asked } = await withActivities([
      activity("a1", [{ kind: "deal", externalId: "d1" }], { subject: "Example done call" }),
      activity("t1", [{ kind: "deal", externalId: "d1" }], {
        kind: "task",
        subject: "Example open task",
        body: "Send the contract",
        done: false,
        dueAt: NOW + HOUR,
      }),
      activity("a2", [{ kind: "deal", externalId: "elsewhere" }]),
    ])
    source.put("deal", exampleDeal("d1"))
    await turnOn(path)
    const synced = await cli("sync")
    expect(synced.item.activities).toEqual({ saved: 2, out_of_scope: 1, removed: 0, state: "complete" })
    expect(asked).toEqual([NOW - 90 * 24 * HOUR])

    const ref = (await cli("deals", "list", "status:open")).items.find(
      (one) => (one as { external_id?: string }).external_id === "d1",
    )?.ref as string
    const shown = (await cli("deals", "show", ref)).item
    expect((shown.activities as { subject: string }[]).map(({ subject }) => subject)).toEqual([
      "Example open task",
      "Example done call",
    ])
    expect(shown.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "task", body: "Send the contract", done: false, assignee: "portal/user/7" }),
      ]),
    )
    expect(shown.untrusted).toEqual(expect.arrayContaining(["activities.subject", "activities.body"]))

    await cli("sync")
    expect(asked.at(-1)).toBe(NOW)
  })
  describe("deleted in the CRM", () => {
    const listing = async () => {
      const harness = await setup({}, { now: () => NOW })
      const page: { items: CrmActivity[]; removed?: string[]; listedAll?: boolean; gap?: true } = { items: [] }
      Object.assign(harness.source, {
        activities: async (_since: number, _page: string | undefined, context?: CrmCallContext) => {
          if (page.gap) context?.gap({ kind: "activities", scope: "task:read", message: "tasks were not read" })
          const { gap: _, ...answer } = page
          return { ...answer, hasMore: false, cursor: String(NOW) }
        },
      })
      harness.source.put("deal", exampleDeal("d1"))
      await turnOn(harness.path)
      const subjects = async () => {
        const ref = (await harness.cli("deals", "list", "status:open")).items[0]?.ref as string
        return ((await harness.cli("deals", "show", ref)).item.activities as { subject: string }[]).map(
          ({ subject }) => subject,
        )
      }
      return { ...harness, page, subjects }
    }
    const on = [{ kind: "deal" as const, externalId: "d1" }]

    it("go when the CRM names them, or when a list of every one leaves them out", async () => {
      const { cli, page, subjects } = await listing()
      page.items = ["a1", "a2", "a3"].map((id) => activity(id, on))
      await cli("sync")
      page.items = []
      page.removed = ["a1"]
      expect((await cli("sync")).item.activities).toMatchObject({ removed: 1 })
      expect((await subjects()).sort()).toEqual(["Example call a2", "Example call a3"])
      page.items = [activity("a3", on)]
      page.removed = undefined
      page.listedAll = true
      expect((await cli("sync")).item.activities).toMatchObject({ removed: 1 })
      expect(await subjects()).toEqual(["Example call a3"])
    })

    it("stay when the list was not whole: a list refused, or no listedAll", async () => {
      const { cli, page, subjects } = await listing()
      page.items = ["a1", "a2"].map((id) => activity(id, on))
      await cli("sync")
      page.items = [activity("a2", on)]
      await cli("sync")
      page.listedAll = true
      page.gap = true
      await cli("sync")
      expect(await subjects()).toHaveLength(2)
    })

    it("are held when most would go, until sync --rescan", async () => {
      const { cli, page, subjects } = await listing()
      page.items = Array.from({ length: 12 }, (_, at) => activity(`a${at}`, on))
      await cli("sync")
      page.items = [activity("a0", on)]
      page.listedAll = true
      const held = await cli("sync")
      expect(held.item.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: "crm.activities-unlisted-held" })]),
      )
      expect(await subjects()).toHaveLength(12)
      expect((await cli("sync", "--rescan")).item.activities).toMatchObject({ removed: 11 })
      expect(await subjects()).toEqual(["Example call a0"])
    })
  })

  it("search all finds a deal by the words of its activities", async () => {
    const { cli, path, source } = await withActivities([
      activity("m1", [{ kind: "deal", externalId: "d1" }], {
        kind: "email",
        body: "the warehouse lease in Example Park",
      }),
    ])
    source.put("deal", exampleDeal("d1"))
    await turnOn(path)
    await cli("sync")
    const found = await cli("search", "all", "warehouse", "lease", "--only", "crm")
    expect(found.items).toEqual([expect.objectContaining({ kind: "deal", title: "Example deal d1" })])
  })
})

describe("CRM activity writes", () => {
  const ACTIVITY_WRITES: CrmWriteCapabilities = { ...WRITES, activities: ["comment", "task"] }
  const synced = async (options: Parameters<typeof setup>[1] = {}, on = true) => {
    const harness = await setup({}, { writes: ACTIVITY_WRITES, activities: true, ...options })
    if (on) {
      const database = await openCache(harness.path)
      saveCrmSetting(database, crmSettingKey(PORTAL, "activities"), "on", Date.now())
      database.close()
    }
    await harness.cli("sync")
    const ref = (await harness.cli("deals", "list", "status:open")).items[0]?.ref as string
    return { ...harness, ref }
  }
  const mounted = (options: Partial<CrmCommandOptions>) => {
    const root = new Command("crm")
    addCrmCommands(root, { app: APP, open: () => Promise.reject(new Error("not opened")), ...options })
    return root.commands.find((one) => one.name() === "activities")?.commands.map((one) => one.name())
  }

  it("exist only for the activities the writer's capabilities name", () => {
    expect(mounted({ activities: true, writes: WRITES })).toEqual(["list"])
    expect(mounted({ writes: WRITES })).toBeUndefined()
    expect(mounted({ writes: { ...WRITES, activities: ["comment"] } })).toEqual(["create"])
    expect(mounted({ activities: true, writes: ACTIVITY_WRITES })).toEqual(["list", "create", "close"])
  })

  it("a comment on a deal is written once, journaled, and listed from the copy at once", async () => {
    const { cli, ref, source, journal } = await synced()
    const made = await cli(
      "activities",
      "create",
      "comment",
      "--subject",
      ref,
      "--text",
      "Example: asked for a discount",
    )
    expect(made.item).toMatchObject({
      stored: true,
      activity: { kind: "comment", body: "Example: asked for a discount", done: true, on: [{ kind: "deal", ref }] },
    })
    expect(source.activityWrites).toEqual([expect.objectContaining({ verb: "create" })])
    expect(journal()).toEqual([
      expect.objectContaining({ outcome: "sent", key: "activities.create", operationId: made.item.operation_id }),
    ])
    const listed = await cli("activities", "list", ref, "status:done", "--offline")
    expect(listed.items).toEqual([expect.objectContaining({ kind: "comment", body: "Example: asked for a discount" })])
  })

  it("a comment's text comes from stdin or a file with --text-file, never both with --text", async () => {
    const { cli, withStdin, ref } = await synced()
    const piped = await withStdin(
      "Example: from stdin\nsecond line",
      ...["activities", "create", "comment"],
      "--subject",
      ref,
      "--text-file",
      "-",
    )
    expect(piped.item).toMatchObject({ activity: { body: "Example: from stdin\nsecond line" } })
    const file = join(mkdtempSync(join(tmpdir(), "crm-text-")), "note.md")
    writeFileSync(file, "Example: from a file")
    const filed = await cli("activities", "create", "comment", "--subject", ref, "--text-file", file)
    expect(filed.item).toMatchObject({ activity: { body: "Example: from a file" } })
    await expect(
      cli("activities", "create", "comment", "--subject", ref, "--text", "x", "--text-file", file),
    ).rejects.toThrow(/cannot be used with/)
    await expect(
      cli("activities", "create", "comment", "--subject", ref, "--text-file", "/proc/self/environ"),
    ).rejects.toMatchObject({ code: "validation_error", message: expect.stringContaining("holds sign-ins or state") })
  })

  it("a task takes its due time and the sign-in's own user, and close marks it done in the CRM and the copy", async () => {
    const { cli, ref, journal } = await synced()
    const made = await cli(
      "activities",
      "create",
      "task",
      "--subject",
      ref,
      "--subject",
      "person:p1",
      "--title",
      "Example: call back",
      "--due",
      "2026-12-01T10:00:00Z",
      "--owner",
      "7",
    )
    const task = made.item.activity as Record<string, unknown>
    expect(task).toMatchObject({
      kind: "task",
      subject: "Example: call back",
      due_at: "2026-12-01T10:00:00.000Z",
      done: false,
      assignee: "portal/user/7",
      on: [
        { kind: "deal", ref },
        { kind: "person", external_id: "p1" },
      ],
    })
    expect((await cli("activities", "list", "status:open")).items).toEqual([
      expect.objectContaining({ external_id: task.external_id }),
    ])
    const done = await cli("activities", "close", task.external_id as string)
    expect(done.item).toMatchObject({ stored: true, activity: { done: true, on: [{ ref }, { external_id: "p1" }] } })
    expect((await cli("activities", "list", "status:open")).items).toEqual([])
    expect(journal().map(({ key }) => key)).toEqual(["activities.create", "activities.close"])
  })

  it("a task for another CRM user checks crm.assign-others, denied by default, and --dry-run names the key", async () => {
    const { cli, ref, source } = await synced()
    const typed = ["activities", "create", "task", "--subject", ref, "--title", "Example", "--owner", "9"]
    await expect(cli(...typed)).rejects.toMatchObject({ code: "permission_error" })
    expect((await cli(...typed, "--dry-run")).item).toMatchObject({ preview: true })
    expect(source.activityWrites).toEqual([])
    expect(crmAlsoChecks()(["activities", "create"])).toEqual([
      { key: "crm.assign-others", when: "--owner other than the sign-in's user" },
    ])
    expect(crmAlsoChecks()(["activities", "close"])).toEqual([])
  })

  it("reads person:<n> and organization:<n> as the copy's references deals show gives, and crm:<id> as the CRM's", async () => {
    const { cli, ref, source } = await synced()
    const shown = (await cli("deals", "show", ref)).item as {
      organization: { ref: string }
      people: { ref: string }[]
    }
    const made = await cli(
      "activities",
      "create",
      "comment",
      "--subject",
      shown.organization.ref,
      "--subject",
      shown.people[0]?.ref as string,
      "--text",
      "Example",
    )
    expect((made.item.activity as { on: unknown[] }).on).toEqual([
      expect.objectContaining({ kind: "organization", external_id: "c1" }),
      expect.objectContaining({ kind: "person", external_id: "p1" }),
    ])
    const byCrm = await cli("activities", "create", "comment", "--subject", "organization:crm:c1", "--text", "Example")
    expect((byCrm.item.activity as { on: unknown[] }).on).toEqual([
      expect.objectContaining({ kind: "organization", external_id: "c1" }),
    ])
    expect(source.activityWrites).toHaveLength(2)
  })

  it("reads deal:crm:<id> and lead:crm:<id> as the CRM's id, kept in the copy or not", async () => {
    const { cli, ref, source } = await synced()
    const kept = await cli("activities", "create", "comment", "--subject", "deal:crm:d1", "--text", "Example")
    expect(kept.item).toMatchObject({ stored: true, activity: { on: [{ kind: "deal", external_id: "d1", ref }] } })
    const empty = await setup({}, { writes: ACTIVITY_WRITES, activities: true })
    const database = await openCache(empty.path)
    saveCrmSetting(database, crmSettingKey(PORTAL, "activities"), "on", Date.now())
    database.close()
    const unkept = await empty.cli("activities", "create", "comment", "--subject", "deal:crm:d1", "--text", "Example")
    expect(unkept.item).toMatchObject({
      stored: false,
      activity: { on: [{ kind: "deal", external_id: "d1", ref: null }] },
    })
    const person = await empty.cli("activities", "create", "comment", "--subject", "person:crm:p1", "--text", "Example")
    expect(person.item).toMatchObject({ stored: false, activity: { on: [{ kind: "person", external_id: "p1" }] } })
    expect(source.activityWrites).toHaveLength(1)
    expect(empty.source.activityWrites).toHaveLength(2)
  })

  it("names the crm: form when the copy holds no such deal or lead, and never calls a lead a deal", async () => {
    const { cli, source } = await synced()
    await expect(
      cli("activities", "create", "comment", "--subject", "lead:999999", "--text", "Example"),
    ).rejects.toMatchObject({ code: "not_found", message: expect.stringContaining("lead:crm:<id>") })
    await expect(cli("leads", "show", "lead:999999")).rejects.toMatchObject({
      code: "not_found",
      message: "the record lead:999999 is not in the local store",
    })
    await expect(
      cli("activities", "create", "comment", "--subject", "deal:crm:", "--text", "Example"),
    ).rejects.toMatchObject({ code: "validation_error" })
    expect(source.activityWrites).toEqual([])
  })

  it("refuses what the kind does not take, or a record it cannot name, before anything is sent", async () => {
    const { cli, ref, source } = await synced()
    const refused = [
      ["comment", "--subject", ref],
      ["task", "--subject", ref, "--text", "Example"],
      ["comment", "--subject", ref, "--text", "Example", "--due", "2026-12-01"],
      ["comment", "--subject", ref, "--text", "Example", "--owner", "7"],
      ["comment", "--text", "Example"],
      ["comment", "--subject", "12", "--text", "Example"],
      ["comment", "--subject", "deal:999999", "--text", "Example"],
      ["comment", "--subject", "person:999999", "--text", "Example"],
    ]
    for (const args of refused)
      await expect(cli("activities", "create", ...args)).rejects.toMatchObject({
        code: expect.stringMatching(/validation_error|not_found/),
      })
    expect(source.activityWrites).toEqual([])
  })

  it("with the activities setting off, writes and answers it without storing it", async () => {
    const { cli, ref } = await synced({}, false)
    const made = await cli("activities", "create", "comment", "--subject", ref, "--text", "Example")
    expect(made.item).toMatchObject({ stored: false, activity: { kind: "comment" } })
  })

  it("a lost answer is outcome_unknown, journaled, and never sent again", async () => {
    const { cli, ref, source, journal } = await synced()
    source.loseNextAnswer()
    await expect(cli("activities", "create", "comment", "--subject", ref, "--text", "Example")).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining("sync and look"),
    })
    expect(source.activityWrites).toHaveLength(1)
    expect(journal()).toEqual([expect.objectContaining({ outcome: "outcome_unknown", key: "activities.create" })])
  })

  it("an activity the CRM made but could not read back is journaled as sent, and the failure answered", async () => {
    const { cli, ref, source, journal } = await synced()
    source.failNextReadBack()
    await expect(cli("activities", "create", "comment", "--subject", ref, "--text", "Example")).rejects.toMatchObject({
      code: "provider_error",
      details: { sent: true, operation_id: expect.any(String) },
    })
    expect(journal()).toEqual([expect.objectContaining({ outcome: "sent", key: "activities.create" })])
  })

  it("are MCP writes, and --subject takes a list", () => {
    const root = new Command("crm")
    addCrmCommands(root, { app: APP, open: () => Promise.reject(new Error("not opened")), writes: ACTIVITY_WRITES })
    const tools = toolsFromCommands(describeProgram(root))
    const create = tools.find(({ command }) => command === "activities create")
    expect(create?.writes).toBe(true)
    expect(JSON.stringify(create?.input.entries.subject)).toContain("array")
    expect(tools.find(({ command }) => command === "activities close")?.writes).toBe(true)
  })
})

describe("help of a CRM without leads", () => {
  it("names no lead and no other CRM's field in its descriptions and examples", () => {
    const root = new Command("acme")
    addCrmCommands(root, {
      app: APP,
      open: async () => {
        throw new Error("help only")
      },
      leads: false,
      writes: WRITES,
    })
    type Described = {
      summary?: string
      description?: string
      examples?: readonly string[]
      commands?: readonly Described[]
    }
    const texts = (nodes: readonly Described[]): string[] =>
      nodes.flatMap((node) => [
        node.summary ?? "",
        node.description ?? "",
        ...(node.examples ?? []),
        ...texts(node.commands ?? []),
      ])
    const described = texts(describeProgram(root)).join("\n")
    expect(described).toContain("Source=web")
    expect(described).not.toMatch(/\blead|UF_CRM/)
  })
})
