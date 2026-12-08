import { CliError } from "@wirecat/cli-base"
import { annotate, metaOf, sharedCommand } from "@wirecat/cli-base/commands"
import { type QueryRegistry, timezoneOf } from "@wirecat/cli-base/query"
import type { NextStep } from "@wirecat/cli-base/standards"
import { Argument, type Command, InvalidArgumentError } from "commander"
import * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { environmentOf, inCommandRun, outputFor, runBudgetOf } from "../../cli/context.js"
import { honoursDryRun } from "../../cli/dry-run-guard.js"
import { allowDeletionsOption, FETCH, LOCAL_READ, LOCAL_WRITE, NO_EFFECTS, REMOTE_WRITE } from "../../cli/effects.js"
import { type Body, itemOf, listOf, renderAnswer, snakeKeys, snakeKeysKeeping } from "../../cli/envelope.js"
import {
  listQuery,
  nativeField,
  nativeTerms,
  queryTerms,
  termField,
  timeBounds,
  typedQuery,
  unfilteredQuery,
  withQuery,
} from "../../cli/list-query.js"
import { terminalAsker } from "../../cli/messenger/ask.js"
import { addStoreMaintenanceCommands } from "../../cli/messenger/store-maintenance-command.js"
import { lineOf } from "../../cli/steps.js"
import { formerEmbedOption } from "../../cli/sync-meaning.js"
import { CRM_KINDS, type CrmKind } from "../../domain/crm.js"
import { DEAL_KINDS, DEAL_STATUSES, type DealKind } from "../../domain/deals.js"
import { deal as dealEntity } from "../../entities/deal.js"
import { count, text } from "../../entities/fields.js"
import type { AppIdentity } from "../../ports/app.js"
import { dateWindow } from "../../services/moment.js"
import { readableAccounts } from "../../services/person-context.js"
import { personMeetings } from "../../services/person-meetings.js"
import { CRM_SCOPES, crmSettingKey } from "../../store/sqlite/crm-settings.js"
import type { Deal, DealFilter, Pipeline } from "../../store/sqlite/deals.js"
import { type MessageStore, seenBy } from "../../store/store.js"
import type { AccountKey } from "../../store/types.js"
import type { CrmSource } from "../source.js"
import { openStageTasks } from "../stage-tasks.js"
import { crmStatus, syncRecorded } from "../sync.js"
import { ownerOf, shortened, viewerOf, withReadableDeal } from "../viewer.js"
import type { CrmWriteCapabilities } from "../writer.js"
import {
  type CrmFieldsInput,
  type CrmWriteContext,
  type CrmWrites,
  closeCrmItem,
  createCrmItem,
  fieldPairsOf,
  moveCrmItem,
  pipelineOf,
  removeCrmItem,
  updateCrmItem,
} from "../writes.js"
import { type CrmAccountOptions, crmAccountCommand } from "./account.js"
import { addCrmChangeCommands } from "./changes.js"
import { csvFormatOption, renderCsv } from "./csv.js"
import { addCrmFileCommands } from "./files.js"
import { pipelineView } from "./pipeline-view.js"
import { addCrmRecordCommands, type CrmLiveRecord, integer } from "./records.js"
import { addCrmSearchAll } from "./search-all.js"
import { crmSyncEmbeddings, syncEmbeddings } from "./sync-embed.js"

export * from "./account.js"
export {
  type CsvField,
  type CsvPage,
  csvColumnPaths,
  csvFormatOption,
  DEAL_CSV_COLUMNS,
  printCsv,
  refuseCsvConflict,
} from "./csv.js"
export {
  addCrmRecordCommands,
  CRM_ORGANIZATIONS_QUERY,
  CRM_PEOPLE_QUERY,
  CRM_USERS_QUERY,
  type CrmLiveRecord,
  crmOrganizationOf,
  crmOrganizationSchema,
  crmPersonOf,
  crmPersonSchema,
  crmUserOf,
  crmUserSchema,
} from "./records.js"
export { type CrmStoreOptions, openCrmStore } from "./store.js"

/**
 * The selected profile's CRM account, opened by the app for one command and closed once its answer is built, before
 * anything is printed (WC-LIFE-4).
 */
export interface CrmRun {
  /** The profile's name, which `store status` gives as each sync's `profile`. */
  profile: string
  /** The profile's CRM account as the shared store names it: every command reads and syncs only it. */
  account: AccountKey
  store: MessageStore
  /** The CRM, built on first use: a command that only reads the store never reads the sign-in. */
  source: () => CrmSource
  /**
   * The sign-in's own user id in the CRM, as the sign-in entry keeps it, read without the network. The copy's deals
   * and leads read offline are only this user's unless a sync found it the CRM's administrator; `null`, a CRM that
   * limits its users shows none of them. A CRM that limits nobody passes `null`.
   */
  user: string | null
  /** A profile lock pins the process (WC-ACCT-5): `search all` then reads only this account's deals. */
  locked?: boolean
  /** The CRM's writer and the profile's levels, built on first use; needed by every write command. */
  writes?: () => CrmWrites
  env?: NodeJS.ProcessEnv
  close?: () => Promise<void>
}

export interface CrmCommandOptions {
  /** The CLI itself: the first word of examples, and `search all`. */
  app: AppIdentity
  /** Opens the selected profile for one command; `readOnly` when the command only reads the store. */
  open: (command: Command, access: { readOnly: boolean }) => Promise<CrmRun>
  /** The CRM has leads: mounts `leads list|show`. True when absent. */
  leads?: boolean
  /**
   * The writer's capabilities: mounts `create`, `update`, `move`, `close` and `delete` of each deal kind it writes,
   * `create` and `update` of `people` and `organizations` when they are mounted too, and `activities create` and
   * `done` for the activities it names.
   */
  writes?: CrmWriteCapabilities
  /**
   * What the source reads live: `person` and `organization` mount `people` and `organizations` list/show over
   * `source.list`/`get`, `user` mounts `users` list/show over `source.users`. None when absent.
   */
  live?: readonly CrmLiveRecord[]
  /** `words` for a source whose live lists are the service's own search: their help takes words, not field terms. */
  liveQuery?: "fields" | "words"
  activities?: boolean
  files?: boolean
  now?: () => number
  account?: CrmAccountOptions
}

const MOST = 500
/** A stage by the store's reference, as memo's `stages list` and a deal's `base_stage` name it. */
const STAGE_REF = /^stage:\d+$/

const timeField = (name: string, example: string, relation: string) =>
  nativeField({ name, type: "time", operators: ["term", "range"], example, relation })
const TIME_FIELDS = ["updated", "created", "closed"]

const DEAL_FIELDS = [
  termField("status", "enum", "status:open", { values: DEAL_STATUSES }),
  termField("stage", "kw", 'stage:"Quote sent"', { relation: "a stage's name, in any letter case" }),
  termField("pipeline", "kw", "pipeline:Sales", { relation: "pipeline:<id>, or a name only one pipeline has" }),
  termField("organization", "ref", 'organization:"organization:3"'),
  timeField("updated", "updated:>=1d", "changed in the CRM in this time"),
  timeField("created", "created:>=30d", "made in the CRM in this time"),
  timeField("closed", "closed:>=7d", "won or lost on a day in this time, in your time zone"),
  termField("owner", "kw", "owner:me", {
    relation: "the CRM user it is assigned to: me (the sign-in's own), none, or the CRM's user id",
  }),
]

/** What `deals list` and `leads list` narrow by, the same in memo and every CRM CLI (WC-OUT-11). */
export const DEALS_QUERY = { entity: "deal", backend: "native", fields: DEAL_FIELDS } as const satisfies QueryRegistry
export const LEADS_QUERY = { entity: "lead", backend: "native", fields: DEAL_FIELDS } as const satisfies QueryRegistry
export const PIPELINES_QUERY = {
  entity: "pipeline",
  backend: "native",
  fields: [termField("kind", "enum", "kind:deal", { values: DEAL_KINDS })],
} as const satisfies QueryRegistry
export const STAGES_QUERY = {
  entity: "stage",
  backend: "native",
  fields: [
    termField("kind", "enum", "kind:deal", { values: DEAL_KINDS }),
    termField("pipeline", "kw", "pipeline:Sales", { relation: "pipeline:<id>, or a name only one pipeline has" }),
  ],
} as const satisfies QueryRegistry

/** A CRM's users typed these; a list item names its own, as `events list` does. */
const DEAL_UNTRUSTED = [
  "title",
  "summary",
  "stage",
  "pipeline_name",
  "organization.name",
  "contact_name",
  "company_name",
  "people.name",
  "provider_metadata",
]
/** `show` lists this many of a deal's activities: the open ones come first, so a long history does not hide them. */
const SHOWN_ACTIVITIES = 20
/** The newest recorded meetings and calls of the people on a deal or lead that `show` lists. */
const SHOWN_MEETINGS = 10
const PIPELINE_UNTRUSTED = ["name", "stages.name"]
const STAGE_UNTRUSTED = ["name", "pipeline_name"]

const crmContactsRemoved = v.strictObject({
  contacts: count,
  persons: count,
  persons_kept: count,
  names: count,
})

const crmContactsApplied = v.strictObject({ ...crmContactsRemoved.entries, applied: v.boolean() })

const crmSync = v.strictObject({
  provider: text,
  account: text,
  scope: v.variant("mode", [
    v.strictObject({ mode: v.literal("all") }),
    v.strictObject({ mode: v.literal("mine"), self: text, also: v.array(text) }),
  ]),
  pipelines: count,
  users: v.optional(count),
  skipped_owner_rejected: count,
  contacts_removed: v.optional(crmContactsRemoved),
  stage_tasks: count,
  activities: v.optional(
    v.strictObject({ saved: count, out_of_scope: count, removed: count, state: v.picklist(["partial", "complete"]) }),
  ),
  synced: v.array(
    v.strictObject({
      kind: v.picklist(CRM_KINDS),
      round: v.picklist(["full", "changes"]),
      reset: v.boolean(),
      state: v.picklist(["partial", "complete"]),
      saved: count,
      removed: count,
      unlisted: count,
      out_of_scope: count,
      held: v.optional(v.literal(true)),
      pass: v.optional(v.picklist(["complete", "partial", "held"])),
      error: v.optional(text),
      setting: v.optional(text),
    }),
  ),
  issues: v.array(
    v.strictObject({
      kind: v.picklist([...CRM_KINDS, "user"]),
      reason: text,
      message: text,
      external_id: v.optional(text),
    }),
  ),
  complete: v.boolean(),
  state: v.picklist(["partial", "complete"]),
  stopped: v.optional(v.picklist(["requests", "deadline", "cancelled"])),
  progress: v.strictObject({ requests: count, saved: count, steps: count }),
  hint: v.optional(text),
  group_hint: v.optional(text),
  embeddings: v.optional(crmSyncEmbeddings),
})

const crmSyncProgress = v.strictObject({
  kind: v.picklist(CRM_KINDS),
  round: v.nullable(v.picklist(["full", "changes"])),
  id_pass: v.nullable(text),
  stored: count,
  scope: v.optional(
    v.strictObject({
      setting: v.picklist(CRM_SCOPES),
      explicit: v.boolean(),
      held: v.optional(v.literal(true)),
      applied: v.nullable(
        v.variant("mode", [
          v.strictObject({ mode: v.literal("all") }),
          v.strictObject({ mode: v.literal("mine"), users: v.array(text) }),
        ]),
      ),
    }),
  ),
  job: text,
  profile: text,
  done: count,
  total: v.nullable(count),
  remaining: v.nullable(count),
  state: v.picklist(["partial", "complete"]),
  updated_at: v.nullable(text),
  cursor_age_ms: v.nullable(count),
  line: text,
})

const crmWrite = v.strictObject({
  operation_id: text,
  deal: v.optional(dealEntity),
  lead: v.optional(dealEntity),
  untrusted: v.array(text),
})

/** b24's `fields list` answer, so a CRM CLI's own command can go; `untrusted` names what the CRM's users typed. */
const crmField = v.strictObject({
  code: v.string(),
  label: v.nullable(v.string()),
  type: v.string(),
  multiple: v.boolean(),
  filterable: v.boolean(),
  options: v.optional(v.array(v.strictObject({ id: v.string(), label: v.string() }))),
  untrusted: v.array(text),
})
const FIELDS_QUERY = unfilteredQuery("crm_field", crmField)
const FIELD_UNTRUSTED = ["label", "options.label"]
/** The words `fields list` takes: its sibling commands' nouns. */
const FIELD_KINDS: Record<string, CrmKind> = {
  deals: "deal",
  leads: "lead",
  people: "person",
  organizations: "organization",
}

const crmRemoval = v.strictObject({ operation_id: text, ref: text, removed: count })

const collect = (value: string, previous: string[] = []) => {
  if (value.indexOf("=") < 1) throw new InvalidArgumentError("expected key=value")
  return [...previous, value]
}

/** The words below the program, as `page.next` and `sync`'s next step run it again. */
const pathOf = (command: Command): string[] =>
  command.parent?.parent ? [...pathOf(command.parent), command.name()] : [command.name()]

/** A CRM's own field codes are its keys, never ours to rename. */
const dealKeys = snakeKeysKeeping(["providerMetadata"])

const marked = <T extends object>(items: T[], untrusted: string[]) =>
  items.map((item) => ({ ...(dealKeys(item) as object), untrusted }))

export type CrmWithin = (
  command: Command,
  work: (run: CrmRun) => Promise<Body>,
  view?: (body: Body) => string,
) => Promise<void>

type SyncFlags = { maxPages?: number; rescan?: boolean; allowDeletions?: number }

const addCrmCommandsDefinition = (program: Command, options: CrmCommandOptions): void => {
  const now = () => options.now?.() ?? Date.now()
  const within: CrmWithin = (command, work, view) =>
    inCommandRun(command, async () => {
      const run = await options.open(command, { readOnly: metaOf(command).effects?.local !== "write" })
      let body: Body
      try {
        body = await work(run)
      } finally {
        await run.close?.()
      }
      const note = shortened.get(run)
      if (note) {
        outputFor(command).renderer.note(note)
        body = { ...body, meta: { ...body.meta, complete: false } }
      }
      renderAnswer(command, outputFor(command), body, view)
    })
  const example = (command: Command, ...lines: string[]) =>
    annotate(command, { examples: lines.map((line) => `${options.app.command} work ${line}`) })
  const hasLeads = options.leads !== false
  const dealsAndLeads = hasLeads ? "deals and leads" : "deals"

  example(
    answerEntity(
      annotate(program.command("sync"), { effects: FETCH, offline: false, cooperative: true, partial: true }),
      "crm_sync",
      crmSync,
    )
      .description(
        `bring the CRM's copy in the local store up to date: pipelines, companies, contacts, ${dealsAndLeads} that ` +
          "changed since the last sync, or everything with --rescan; a run stops before its deadline or " +
          "--max-pages and the next one goes on from there",
      )
      // WireCat Desktop takes a summary of 300 characters at most; the settings' part is help only.
      .addHelpText(
        "after",
        `\nWith the activities setting on, it also copies the activities and tasks on the ${dealsAndLeads} it keeps. ` +
          `Then each ${hasLeads ? "deal or lead" : "deal"} that moved into a stage the stage-tasks setting names ` +
          "opens a local task, once per move. It then indexes the activities' text with a model already " +
          "downloaded, until its deadline, so search all finds their deals and leads by meaning, not only by words.",
      ),
    "sync",
    "sync --rescan",
  )
    .option("--rescan", "list everything again, every id too, dropping a round in progress")
    .addOption(allowDeletionsOption())
    .option("--max-pages <pages>", "at most this many requests to the CRM in this run", integer(100_000))
    .addOption(formerEmbedOption())
    .action(async (opts: SyncFlags, command: Command) => {
      await within(command, async (run) => {
        const source = run.source()
        const started = now()
        const report = await syncRecorded(source, run.store, run.account, {
          now: started,
          budget: runBudgetOf(command, opts.maxPages),
          signal: environmentOf(command).signal,
          rescan: opts.rescan,
          allowDeletions: opts.allowDeletions,
        })
        const stageTasks = await openStageTasks(run.store, run.account, started, {
          history: source.stageHistory !== undefined,
        })
        const failed = report.synced.filter((one) => one.error !== undefined)
        // A kind that failed on a setting fails the same way again until the owner changes it: no retry is offered.
        const retried = failed.filter((one) => one.setting === undefined)
        const settings = [...new Set(failed.flatMap((one) => one.setting ?? []))]
        const timeout = command.optsWithGlobals<{ timeout?: string }>().timeout
        const again = { max_pages: opts.maxPages, timeout }
        // The same command again, never --rescan: that would drop the round this run leaves in progress.
        const stuck = report.state === "partial" && report.progress.steps === 0 && failed.length === 0
        const next: NextStep[] | undefined =
          retried.length || (report.state === "partial" && !stuck && failed.length === 0)
            ? [
                {
                  kind: "command",
                  step: "crm.sync",
                  command: "sync",
                  args: Object.fromEntries(Object.entries(again).filter(([, value]) => value !== undefined)),
                  why: retried.length
                    ? "a kind failed to sync; running sync again retries it"
                    : "the sync stopped before its end to answer in time; running it again goes on from there",
                  safe_to_auto_execute: true,
                },
              ]
            : undefined
        const progressAt = lineOf(command, "store status")
        const fixes = settings.map((setting) => lineOf(command, `config set ${setting} <value>`))
        const hint = failed.length
          ? `${failed.map((one) => `${one.kind}: ${one.error}`).join("; ")} — ${
              fixes.length ? `fix the setting: ${fixes.join("; ")}` : "run sync again to retry"
            }`
          : stuck
            ? `this run moved nothing on: raise --timeout or --max-pages, then run sync again; see progress: ${progressAt}`
            : report.state === "partial"
              ? `run sync again to continue; see progress: ${progressAt}`
              : undefined
        const { hint: _hint, ...rest } = report
        const embedded = await syncEmbeddings(command, run.store, report, options.app, again)
        // What the healthy kinds brought is saved and answered; each failure and each item not kept is an issue.
        const issues = [
          ...failed.map((one) => ({
            code: one.setting === undefined ? ("provider_error" as const) : ("validation_error" as const),
            reason: "sync.partial",
            source: `crm:${one.kind}`,
          })),
          ...report.issues.map((one) => ({
            code: "validation_error" as const,
            reason: one.reason,
            source: one.externalId === undefined ? `crm:${one.kind}` : `crm:${one.kind}/${one.externalId}`,
          })),
          ...(embedded?.issues ?? []),
        ]
        const partial = report.state === "partial" || embedded?.item.embeddings?.left === true || issues.length > 0
        return itemOf(snakeKeys({ ...rest, stageTasks, ...(hint === undefined ? {} : { hint }), ...embedded?.item }), {
          ...(partial ? { meta: { complete: false, ...(issues.length ? { issues } : {}) } } : {}),
          // The sync's own step goes on with the embedding too; the download is the embedding's alone.
          ...(next || embedded?.next
            ? {
                next: [
                  ...(next ?? []),
                  ...(embedded?.next ?? []).filter((step) => !next?.some((one) => one.step === step.step)),
                ],
              }
            : {}),
          ...(embedded?.missing ? { missing: embedded.missing } : {}),
        })
      })
    })

  const store = annotate(
    program.command("store").description("the local copy of the CRM, and the shared store file it lives in"),
    { effects: NO_EFFECTS },
  )
  example(
    answerEntity(
      annotate(store.command("status"), { effects: LOCAL_READ }),
      "crm_sync_progress",
      crmSyncProgress,
    ).description(
      "how far each kind's sync is: rows saved, partial or complete, when it last moved, how many are stored",
    ),
    "store status --json",
  ).action(async (_opts: unknown, command: Command) => {
    await within(command, async (run) => {
      const status = await crmStatus(run.store, run.account, { profile: run.profile, now: now() })
      if (await viewerOf(run))
        outputFor(command).renderer.note(`stored counts the whole copy, more than the ${dealsAndLeads} you may read`)
      return listOf(pathOf(command).join(" "), {
        items: status.items,
        limit: status.limit,
        has_more: false,
        page: 1,
      })
    })
  })

  example(
    answerEntity(
      annotate(store.command("apply"), { effects: LOCAL_WRITE }),
      "crm_contacts_removed",
      crmContactsApplied,
    ).description(
      `apply scope mine to the contacts already stored: remove those no ${hasLeads ? "deal or lead" : "deal"} ` +
        "of the chosen users and no " +
        "kept company names, and the people they leave empty; counts only unless --yes, under scope all too. A " +
        "sync that narrows the scope, or sync --rescan under mine, does this itself",
    ),
    "store apply",
    "store apply --yes",
  )
    .option("--yes", "remove the contacts it counts; otherwise only count them")
    .action(async (opts: { yes?: boolean }, command: Command) => {
      const yes = opts.yes === true
      await within(command, async (run) => {
        const scope = crmSettingKey(run.account, "scope")
        if (yes && (await run.store.crm.scope(run.account)).mode !== "mine")
          throw new CliError(
            "validation_error",
            `scope is all, so a sync would copy these contacts again: set ${scope} to mine first`,
            { setting: scope },
          )
        const removed = await run.store.crm.removeContacts(run.account, { before: now(), dryRun: !yes })
        return itemOf(snakeKeys({ ...removed, applied: yes }))
      })
    })

  addStoreMaintenanceCommands(store, { app: options.app }, "work")

  const items = (kind: DealKind) => {
    const plural = `${kind}s`
    const query = kind === "deal" ? DEALS_QUERY : LEADS_QUERY
    const group = annotate(program.command(plural), { effects: NO_EFFECTS }).description(
      kind === "deal"
        ? "the CRM's deals as last synced: stage, status, amount and the people on them"
        : "the CRM's leads as last synced",
    )
    example(
      withQuery(
        annotate(group.command("list"), { effects: LOCAL_READ, output: { entity: kind } }).description(
          `${plural} copied from the CRM, newest first; run sync to bring them up to date`,
        ),
        query,
      )
        .option("--limit <n>", `${plural} per page, 1–${MOST}`, integer(MOST), 50)
        .option("--page <n>", "which page, starting at 1", integer(1_000_000), 1)
        .addOption(csvFormatOption()),
      `${plural} list status:open --json`,
      `${plural} list stage:"Quote sent"`,
      `${plural} list status:open --format csv > ${plural}.csv`,
    ).action(async (words: string[], opts: { limit: number; page: number; format?: "csv" }, command: Command) => {
      const name = `${plural} list`
      const terms = queryTerms(words, query, name, TIME_FIELDS)
      const times = nativeTerms(listQuery(typedQuery(words), query, name), name)
      const bounds = Object.fromEntries(TIME_FIELDS.map((field) => [field, timeBounds(times.get(field))]))
      const metas = Object.values(bounds).flatMap((one) => (one.meta ? [one.meta] : []))
      const timezone = metas.find((one) => one.timezone)?.timezone
      // One window names one field's bounds; with two time terms it would name only the first.
      const window = metas.length === 1 ? metas[0] : timezone ? { timezone } : undefined
      const read = async (run: CrmRun) => {
        const viewer = await viewerOf(run)
        const found = await run.store.deals.list({
          kind,
          account: run.account,
          viewer,
          ...(terms.has("status") ? { status: terms.get("status") as DealFilter["status"] } : {}),
          ...(terms.has("stage") ? { stage: terms.get("stage") as string } : {}),
          ...(terms.has("pipeline") ? { pipeline: terms.get("pipeline") as string } : {}),
          ...(terms.has("organization") ? { organization: terms.get("organization") as string } : {}),
          ...(terms.has("owner") ? { owner: await ownerOf(run, terms.get("owner") as string) } : {}),
          ...(times.has("updated") ? { updated: bounds.updated } : {}),
          ...(times.has("created") ? { created: bounds.created } : {}),
          ...(times.has("closed") ? { closed: bounds.closed, zone: window?.timezone } : {}),
          limit: Math.min(opts.limit, MOST),
          offset: (opts.page - 1) * opts.limit,
        })
        return {
          ...found,
          items: await Promise.all(found.items.map((one) => withReadableDeal(run.store, [viewer], one))),
        }
      }
      if (opts.format === "csv")
        return renderCsv(command, options.open, async (run) => {
          const found = await read(run)
          return {
            items: marked(found.items, DEAL_UNTRUSTED) as Record<string, unknown>[],
            fields: await run.store.crm.fields(run.account, kind),
            page: opts.page,
            hasMore: found.hasMore,
          }
        })
      await within(command, async (run) => {
        const found = await read(run)
        return listOf(pathOf(command).join(" "), {
          items: marked(found.items, DEAL_UNTRUSTED),
          limit: opts.limit,
          page: opts.page,
          has_more: found.hasMore,
          ...(words.length ? { args: { query: words } } : {}),
          ...(window ? { meta: window } : {}),
        })
      })
    })
    example(
      annotate(group.command("show"), { effects: LOCAL_READ, output: { entity: kind } })
        .description(
          `one ${kind} with its pipeline, stage, status, amount and the people on it, and the newest recorded ` +
            "meetings and calls of those people in this account's scope; with the activities setting on, its " +
            "activities and tasks too",
        )
        .argument(`<${kind}>`, `${kind}:<id>, as a list shows it`),
      `${plural} show ${kind}:12`,
    ).action(async (reference: string, _opts: unknown, command: Command) => {
      await within(command, async (run) => {
        const found = await readableCopy(run, kind, reference)
        const activities =
          found.externalId !== null && (await run.store.crm.activitiesOn(run.account))
            ? (await run.store.crm.activitiesOf(run.account, kind, found.externalId, SHOWN_ACTIVITIES)).map((one) => ({
                external_id: one.externalId,
                kind: one.kind,
                subject: one.subject,
                body: one.body,
                due_at: one.dueAt === null ? null : new Date(one.dueAt).toISOString(),
                done: one.done,
                assignee: one.assignee,
                created_at: new Date(one.createdAt).toISOString(),
                updated_at: new Date(one.updatedAt).toISOString(),
              }))
            : undefined
        const recorded = await personMeetings(
          run.store,
          found.people.filter(({ owner }) => !owner).map(({ ref }) => ref.slice("person:".length)),
          await readableAccounts(run.store, run.account),
          { limit: SHOWN_MEETINGS },
        )
        const meetings = recorded.items.map((one) => ({
          ref: one.ref,
          meeting_id: one.meetingId,
          account: one.account,
          title: one.title,
          started_at: one.startedAt,
          duration_ms: one.durationMs,
          has_transcript: one.hasTranscript,
          event: one.event,
          people: one.people,
          ...(one.call ? { call: one.call } : {}),
        }))
        const stageHistory = (await run.store.deals.stages(found.ref)).map(({ pipeline: _, ...entry }) => entry)
        return itemOf({
          ...(dealKeys(found) as object),
          meetings,
          ...(activities ? { activities } : {}),
          stage_history: stageHistory,
          untrusted: [
            ...DEAL_UNTRUSTED,
            "meetings.title",
            "stage_history.from",
            "stage_history.to",
            ...(activities ? ["activities.subject", "activities.body"] : []),
          ],
        })
      })
    })
    addWrites(group, kind)
  }

  /** A row of this profile's account: another account's copy, or the owner's own, is not found here. */
  const ownCopy = async (run: Pick<CrmRun, "store" | "account">, kind: DealKind, reference: string): Promise<Deal> => {
    if (!reference.startsWith(`${kind}:`))
      throw new CliError("validation_error", `${kind}s show takes a ${kind}:<id> reference, as a list shows it`, {
        reason: "ref.malformed",
      })
    const found = await run.store.deals.get(reference)
    if (found.account?.provider !== run.account.provider || found.account.account !== run.account.account)
      throw new CliError("not_found", `${reference} is not a copy from this profile's CRM account`)
    return found
  }

  /** A row this profile may read: one assigned to another user is not found, as another account's is not. */
  const readableCopy = async (run: CrmRun, kind: DealKind, reference: string): Promise<Deal> => {
    const found = await ownCopy(run, kind, reference)
    const viewer = await viewerOf(run)
    if (!seenBy(viewer, { ...run.account, assignee: found.assignee }))
      throw new CliError(
        "not_found",
        `${reference} is not a copy this profile may read${shortened.has(run) ? `: ${shortened.get(run)}` : ""}`,
      )
    return withReadableDeal(run.store, [viewer], found)
  }

  const writes = options.writes
  const addWrites = (group: Command, kind: DealKind) => {
    if (!writes?.kinds.includes(kind)) return
    const plural = `${kind}s`
    const contextOf = (run: CrmRun, command: Command): CrmWriteContext => {
      if (!run.writes) throw new CliError("configuration_error", "this profile cannot write to its CRM")
      return {
        store: run.store,
        account: run.account,
        writes: run.writes(),
        ask: terminalAsker(command),
        source: run.source,
        names: { id: "--operation-id" },
      }
    }
    const answered = (operationId: string, item: Deal) =>
      itemOf({
        operation_id: operationId,
        [kind]: { ...(dealKeys(item) as object), untrusted: DEAL_UNTRUSTED },
        untrusted: DEAL_UNTRUSTED.map((field) => `${kind}.${field}`),
      })
    const write = (name: string, verb: (typeof writes.verbs)[number], description: string) => {
      if (!writes.verbs.includes(verb)) return undefined
      const command = answerEntity(
        annotate(group.command(name), { effects: REMOTE_WRITE, offline: false }),
        verb === "remove" ? "crm_removal" : "crm_write",
        verb === "remove" ? crmRemoval : crmWrite,
      ).description(description)
      if (writes.idempotent)
        command.option(
          "--operation-id <id>",
          "the operation_id a write that ended in outcome_unknown named: the CRM answers the repeat from its record",
        )
      return command
    }
    const reference = (command: Command) => command.argument(`<${kind}>`, `${kind}:<id>, as a list shows it`)
    const fields = (command: Command) =>
      command
        .option("--title <title>", `the ${kind}'s title`)
        .option("--pipeline <pipeline>", "pipeline:<id>, or a name only one of the CRM's pipelines has")
        .option(
          "--stage <stage>",
          "a stage of its pipeline, by the CRM's id or name; checks the move key too, and the close key for a won or lost stage",
        )
        .option("--amount <decimal>", "the expected sum, such as 1500.50, with --currency")
        .option("--currency <code>", "an ISO 4217 code, such as EUR")
        .option("--close-date <date>", "the day it is expected to close, YYYY-MM-DD")
        .option(
          "--owner <user>",
          "the CRM user it is assigned to; anyone but the sign-in's own user checks crm.assign-others",
        )
        .option(
          "--field <key=value>",
          "one of the CRM's own fields, by its code or label as `fields list` prints them, and its value; a list " +
            "field takes its option's label or id; repeat it for more fields, or for each value of a multiple field; " +
            "an empty value clears it",
          collect,
          // The empty default marks the flag as repeatable, so an agent's tool takes a list.
          [] as string[],
        )
    type Typed = Omit<CrmFieldsInput, "custom"> & { field?: string[]; operationId?: string }
    const inputOf = ({ field, operationId: _id, ...rest }: Typed): CrmFieldsInput => ({
      ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
      ...(field?.length ? { custom: fieldPairsOf(field) } : {}),
    })
    const idOf = (opts: { operationId?: string }) =>
      opts.operationId === undefined ? {} : { operationId: opts.operationId }
    const run = (command: Command, work: (context: CrmWriteContext) => Promise<Body>) =>
      within(command, (opened) => work(contextOf(opened, command)))

    const create = write("create", "create", `make a ${kind} in the CRM, then store the CRM's copy of it`)
    if (create)
      example(
        fields(create),
        `${plural} create --title "Example kitchen" --amount 15000 --currency EUR`,
        `${plural} create --title "Example office" --pipeline Sales --stage "Quote sent" --field Source=web`,
      ).action(async (opts: Typed, command: Command) => {
        await run(command, async (context) => {
          const done = await createCrmItem(context, kind, inputOf(opts), idOf(opts))
          return answered(done.operationId, done.item)
        })
      })
    const update = write(
      "update",
      "update",
      `change a ${kind} in the CRM; what is left out keeps its value; the CRM's copy is stored again`,
    )
    if (update)
      example(
        fields(reference(update)),
        `${plural} update ${kind}:12 --amount 18000`,
        `${plural} update ${kind}:12 --field Source=`,
      ).action(async (ref: string, opts: Typed, command: Command) => {
        await run(command, async (context) => {
          const done = await updateCrmItem(context, kind, ref, inputOf(opts), idOf(opts))
          return answered(done.operationId, done.item)
        })
      })
    const move = write(
      "move",
      "move",
      `move a ${kind} to another stage of its pipeline; a won or lost stage checks the close key too`,
    )
    if (move)
      example(
        reference(move).argument(
          "<stage>",
          "the stage, by the CRM's id or a name only one stage of its pipeline has; or a stage:<id>, of its pipeline " +
            "or of the owner's base set, which moves it to the one stage of its pipeline mapped there and refuses " +
            "several (with the candidates) or none",
        ),
        `${plural} move ${kind}:12 "Quote sent"`,
        `${plural} move ${kind}:12 stage:5`,
      ).action(async (ref: string, stage: string, opts: { operationId?: string }, command: Command) => {
        await run(command, async (context) => {
          let target = stage
          if (STAGE_REF.test(stage.trim())) {
            // Checked first: another account's pipeline and stage names stay out of the refusal.
            await ownCopy(context, kind, ref)
            target = (await context.store.baseStages.resolve(ref, stage.trim())).stage.externalId ?? stage
          }
          const done = await moveCrmItem(context, kind, ref, target, idOf(opts))
          return answered(done.operationId, done.item)
        })
      })
    const close = write("close", "close", `mark a ${kind} won or lost, the CRM's own way`)
    if (close)
      example(
        reference(close)
          .addArgument(new Argument("<outcome>", "how it ended").choices(["won", "lost"]))
          .option("--reason <text>", "why, in a few words; kept with it"),
        `${plural} close ${kind}:12 won`,
        `${plural} close ${kind}:12 lost --reason "Example: chose another supplier"`,
      ).action(
        async (
          ref: string,
          outcome: "won" | "lost",
          opts: { reason?: string; operationId?: string },
          command: Command,
        ) => {
          await run(command, async (context) => {
            const done = await closeCrmItem(context, kind, ref, outcome, {
              ...idOf(opts),
              ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            })
            return answered(done.operationId, done.item)
          })
        },
      )
    const remove = write("delete", "remove", `delete a ${kind} in the CRM; asks first unless allowed`)
    if (remove)
      example(reference(remove), `${plural} delete ${kind}:12`).action(
        async (ref: string, opts: { operationId?: string }, command: Command) => {
          await run(command, async (context) => {
            const done = await removeCrmItem(context, kind, ref, idOf(opts))
            return itemOf({ operation_id: done.operationId, ref: done.ref, removed: done.removed })
          })
        },
      )
  }

  items("deal")
  if (options.leads !== false) items("lead")

  const pipelines = annotate(program.command("pipelines"), { effects: NO_EFFECTS }).description(
    "the CRM's pipelines and their stages, as last synced",
  )
  example(
    withQuery(
      annotate(pipelines.command("list"), { effects: LOCAL_READ, output: { entity: "pipeline" } }).description(
        "pipelines copied from the CRM, with their stages in order and how many are open in each",
      ),
      PIPELINES_QUERY,
    ),
    "pipelines list --json",
    ...(hasLeads ? ["pipelines list kind:lead"] : []),
  ).action(async (words: string[], _opts: unknown, command: Command) => {
    const terms = queryTerms(words, PIPELINES_QUERY, "pipelines list")
    await within(command, async (run) => {
      const found = await run.store.deals.pipelines({
        account: run.account,
        viewer: await viewerOf(run),
        ...(terms.has("kind") ? { kind: terms.get("kind") as DealKind } : {}),
      })
      return listOf(pathOf(command).join(" "), {
        items: marked(found, PIPELINE_UNTRUSTED),
        limit: Math.max(1, found.length),
        page: 1,
        has_more: false,
        ...(words.length ? { args: { query: words } } : {}),
      })
    })
  })
  example(
    annotate(pipelines.command("show"), { effects: LOCAL_READ, output: { entity: "pipeline" } })
      .description(
        "one pipeline as a board and a funnel: how many stand in each stage and their sum per currency, never " +
          "converted, how many reached it and went on, and the win rate; won and lost stages are marked by outcome",
      )
      .argument(
        "[pipeline]",
        "pipeline:<id>, or a name only one of the CRM's pipelines has; needed unless the CRM has one pipeline in all",
      ),
    "pipelines show pipeline:3",
    "pipelines show Sales --since-time 30d --json",
  )
    .option("--since-time <time>", "count the rows made at or after this date or time (ISO 8601, or 30d ago)")
    .option("--until-time <time>", "count the rows made at or before this date or time; a date alone is that whole day")
    .action(
      async (reference: string | undefined, opts: { sinceTime?: string; untilTime?: string }, command: Command) => {
        const zone = timezoneOf()
        const { since, until, meta } = dateWindow({ ...opts, zone, now: now() })
        await within(
          command,
          async (run) => {
            const report = await pipelineOf(run, undefined, reference, "pipeline", {
              viewer: await viewerOf(run),
              ...(since === undefined ? {} : { since: new Date(since).toISOString() }),
              ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
              zone,
            })
            return itemOf(
              { ...(snakeKeys(report) as object), untrusted: PIPELINE_UNTRUSTED },
              // The closed counts take their days in this zone, whatever the window.
              { meta: { ...meta, timezone: zone } },
            )
          },
          (body) => pipelineView(body, outputFor(command).color),
        )
      },
    )

  const stages = annotate(program.command("stages"), { effects: NO_EFFECTS }).description(
    "the stages of the CRM's pipelines, as last synced",
  )
  example(
    withQuery(
      annotate(stages.command("list"), { effects: LOCAL_READ, output: { entity: "stage" } }).description(
        "every stage of the CRM's pipelines in order, with its outcome and how many are open in it",
      ),
      STAGES_QUERY,
    ),
    "stages list --json",
    ...(hasLeads ? ["stages list kind:lead"] : []),
  ).action(async (words: string[], _opts: unknown, command: Command) => {
    const terms = queryTerms(words, STAGES_QUERY, "stages list")
    await within(command, async (run) => {
      const kind = terms.has("kind") ? (terms.get("kind") as DealKind) : undefined
      const viewer = await viewerOf(run)
      const all = await run.store.deals.pipelines({ account: run.account, viewer, ...(kind ? { kind } : {}) })
      const chosen: Pipeline[] = terms.has("pipeline")
        ? [
            await run.store.deals.pipeline(terms.get("pipeline") as string, {
              account: run.account,
              viewer,
              ...(kind ? { kind } : {}),
            }),
          ]
        : all
      const rules = await run.store.crm.stageTasks(run.account)
      const found = chosen.flatMap((pipeline) =>
        pipeline.stages.map(({ name, position, outcome, externalId, open }) => {
          const rule = externalId === null ? undefined : rules[pipeline.kind][externalId]
          return {
            name,
            position,
            outcome,
            externalId,
            open,
            pipeline: pipeline.ref,
            pipelineName: pipeline.name,
            kind: pipeline.kind,
            stageTask: rule ? { title: rule.title, dueDays: rule.dueDays } : null,
          }
        }),
      )
      return listOf(pathOf(command).join(" "), {
        items: marked(found, STAGE_UNTRUSTED),
        limit: Math.max(1, found.length),
        page: 1,
        has_more: false,
        ...(words.length ? { args: { query: words } } : {}),
      })
    })
  })

  addCrmRecordCommands(program, {
    within,
    example,
    open: options.open,
    app: options.app,
    live: options.live ?? [],
    ...(options.liveQuery ? { liveQuery: options.liveQuery } : {}),
    ...(writes ? { writes } : {}),
    now,
  })

  addCrmChangeCommands(program, { ...options, within, example, now, ownerOf, pathOf })
  if (options.files) addCrmFileCommands(program, { ...options, within, example, now })

  const fieldKinds = Object.keys(FIELD_KINDS).filter((word) => word !== "leads" || options.leads !== false)
  const fields = annotate(program.command("fields"), { effects: NO_EFFECTS }).description(
    `the CRM's own fields on ${hasLeads ? "deals, leads" : "deals"}, people and organizations, as last synced`,
  )
  example(
    withQuery(
      answerEntity(annotate(fields.command("list"), { effects: LOCAL_READ }), "crm_field", crmField)
        .description("the CRM's custom fields of one kind, in its order, with a list field's options")
        .argument("<kind>", fieldKinds.join(", "))
        .option("--limit <n>", `fields per page, 1–${MOST}`, integer(MOST), 50)
        // No default: the run's settings refuse --all beside a --page, given or defaulted.
        .option("--page <n>", "which page, starting at 1", integer(1_000_000))
        .option("--all", "every field, no paging"),
      FIELDS_QUERY,
    ),
    "fields list deals",
    "fields list people --json",
  ).action(
    async (kind: string, words: string[], opts: { limit: number; page?: number; all?: boolean }, command: Command) => {
      if (!fieldKinds.includes(kind))
        throw new CliError("validation_error", `fields are listed for ${fieldKinds.join(", ")}; got ${kind}`, {
          reason: "field.unknown-kind",
          allowed: fieldKinds,
        })
      queryTerms(words, FIELDS_QUERY, "fields list")
      await within(command, async (run) => {
        const found = await run.store.crm.fields(run.account, FIELD_KINDS[kind] as CrmKind)
        const page = opts.page ?? 1
        const offset = opts.all ? 0 : (page - 1) * opts.limit
        const end = opts.all ? found.length : offset + opts.limit
        return listOf(pathOf(command).join(" "), {
          items: found.slice(offset, end).map((field) => ({ ...field, untrusted: FIELD_UNTRUSTED })),
          limit: opts.all ? Math.max(1, found.length) : opts.limit,
          page,
          has_more: found.length > end,
          ...(words.length ? { args: { query: words } } : {}),
        })
      })
    },
  )

  const search =
    program.commands.find((one) => one.name() === "search") ??
    annotate(program.command("search"), { effects: NO_EFFECTS }).description("search what the local store holds")
  addCrmSearchAll(search, { within, app: options.app, example, viewerOf, leads: hasLeads })
  if (options.account) program.addCommand(crmAccountCommand(options.app, options.account))
}

// honoursDryRun: a host program other than `run` would otherwise let a write through under --dry-run.
export const addCrmCommands = honoursDryRun(sharedCommand(addCrmCommandsDefinition))
