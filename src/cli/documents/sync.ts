import { CliError, type ErrorCode } from "@wirecat/cli-base"
import { annotate, sharedCommand } from "@wirecat/cli-base/commands"
import type { Missing, NextStep } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import type { Deadline, RunBudget } from "../../background/budget.js"
import type { MessageStore } from "../../store/index.js"
import { storeIfHeld, syncEvents } from "../../system-events/emit.js"
import { environmentOf, runBudgetOf } from "../context.js"
import { honoursDryRun } from "../dry-run-guard.js"
import { FETCH, LOCAL_READ } from "../effects.js"
import { type Body, itemOf } from "../envelope.js"
import { embedAfterSync, formerEmbedOption } from "../sync-meaning.js"
import { type DocumentWords, examples, positive, wordsOf } from "./words.js"

/** The documents one sync reads when `--limit` does not say. */
export const DOCUMENT_SYNC_LIMIT = 200

export interface DocumentSyncArgs {
  limit: number
  rescan?: boolean
  /** Index pending text for meaning search, with a model already downloaded: what every sync does now. */
  embed?: boolean
  /** Sized to the run's deadline; pass it to `syncDocuments` so a sync stops in time and says how to go on. */
  budget?: RunBudget
  /** The run's hard limit; pass it to `syncDocuments` and to `embedNotes`, so both end before it. */
  deadline?: Deadline
}

export interface DocumentSyncAnswer {
  errors: unknown[]
  pending: number
  /** `false` while the pass is unfinished: a folder walk or operations are left for the next sync. */
  complete?: boolean
  walk?: { folders_left: number; listed: number }
  saved?: number
  names_only?: number
  removed?: number
  unchanged?: number
  /** What the embedding did, as `embedNotes` answers it, or what the CLI says instead. */
  embeddings?: unknown
}

export interface DocumentSyncCommands {
  words: DocumentWords
  output(body: Body): void
  /** Writes a line for the person, not the answer. */
  diagnostic(text: string): void
  /** The selected profile, as `sync again` names it. */
  profile(): string
  /** The entries one sync walks under the chosen folders before it stops and saves, as `sync --help` says. */
  maxEntries: number
  /**
   * Syncs the selected profile into the shared store under the lock the CLI's writes take. `errors` are the failed
   * operations still pending; `pending` counts every operation left for the next sync.
   */
  sync(args: DocumentSyncArgs): Promise<DocumentSyncAnswer>
  /** What `status` answers: the last sync, imported documents and pending work, from local files only. */
  status(): object | Promise<object>
}

/**
 * The embedding a CLI's own `sync` runs once what it fetched is saved, to put in its answer's `embeddings`: what
 * `embedNotes` did until the run's deadline, or in its place the issue or the model download the answer then names.
 */
export const embedSyncedDocuments = async (
  store: MessageStore,
  options: {
    env: NodeJS.ProcessEnv
    command: string
    deadline?: Deadline | undefined
    signal?: AbortSignal | undefined
  },
): Promise<unknown> => {
  const { embedNotes } = await import("../../services/notes-search.js")
  const { deadline, signal } = options
  const meaning = await embedAfterSync(
    () =>
      embedNotes(store, {
        env: options.env,
        command: options.command,
        ...(deadline ? { deadline } : {}),
        ...(signal ? { signal } : {}),
      }),
    { source: "documents:embeddings", signal },
  )
  return meaning.embeddings ?? meaning.issues[0] ?? meaning.missing[0]
}

/** `embedNotes`' answer says its deadline left passages without a vector. */
const embeddingsLeft = (embeddings: unknown): boolean =>
  typeof embeddings === "object" && embeddings !== null && "left" in embeddings && embeddings.left === true

/** `embedNotes`' answer says enrichment never had the time to send a batch. */
const enrichmentOutOfTime = (embeddings: unknown): boolean => {
  const enrichment =
    typeof embeddings === "object" && embeddings !== null && "enrichment" in embeddings
      ? (embeddings.enrichment as { reason_id?: unknown; enriched?: unknown } | undefined)
      : undefined
  return enrichment?.reason_id === "enrichment.deadline" && enrichment.enriched === 0
}

/** What a documents sync's answer tells its caller: its meta, the steps to go on and the lines for the person. */
export interface DocumentSyncPart {
  meta: { complete?: false; issues?: { code: ErrorCode; reason: string; source: string }[] }
  next: NextStep[]
  /** A model not downloaded: the sync is complete, and this names the download. */
  missing: Missing[]
  diagnostics: string[]
}

/** In place of `embedNotes`' answer, the CLI may put the step's issue or the download it needs (`embedAfterSync`). */
const embeddingOutcome = (embeddings: unknown) => {
  const fields = typeof embeddings === "object" && embeddings !== null ? (embeddings as Record<string, unknown>) : {}
  const issue =
    typeof fields.code === "string" && typeof fields.reason === "string" && typeof fields.source === "string"
      ? { code: fields.code as ErrorCode, reason: fields.reason, source: fields.source }
      : undefined
  const missing =
    fields.step === "models.download" && typeof fields.field === "string" && typeof fields.why === "string"
      ? { field: fields.field, why: fields.why, step: fields.step }
      : undefined
  return { issue, missing }
}

/**
 * `resume` and `longer` are the arguments of the same sync again and of a longer one, beside the ones each adds:
 * a CLI whose `sync` takes other options than the shared one names its own.
 */
export const documentSyncPart = (
  result: DocumentSyncAnswer,
  words: { again: string; source: string; resume: Record<string, unknown>; longer: Record<string, unknown> },
): DocumentSyncPart => {
  const unembedded = embeddingsLeft(result.embeddings)
  const passLeft = result.complete === false || result.pending > 0
  const unfinished = passLeft || unembedded
  const moved =
    (result.walk?.listed ?? 0) > 0 ||
    [result.saved, result.names_only, result.removed, result.unchanged].some((count) => (count ?? 0) > 0)
  // The same sync again, never --rescan, which would start the pass over; a run that moved nothing gets no step.
  const resume: NextStep[] =
    unfinished && !result.errors.length && (moved || unembedded)
      ? [
          {
            kind: "command",
            step: "sync.run",
            command: "sync",
            args: words.resume,
            why: passLeft
              ? "the sync stopped before the end of its pass; running it again goes on from there"
              : "the sync's deadline left documents without vectors, so search may miss them by meaning; running it " +
                "again embeds the next ones",
            safe_to_auto_execute: true,
          },
        ]
      : []
  // Enrichment starts a batch only when it ends before the deadline; one that never had the time would not move in
  // a run like this one either, so the step asks for a longer run and is not run unasked.
  const longer: NextStep[] = enrichmentOutOfTime(result.embeddings)
    ? [
        {
          kind: "command",
          step: "sync.longer",
          command: "sync",
          args: { ...words.longer, timeout: "15m" },
          why:
            "enrichment needs more time than this run had left, so it sent nothing; run this in a terminal, " +
            "where a sync may take 15 minutes",
          safe_to_auto_execute: false,
        },
      ]
    : []
  const diagnostics = result.walk
    ? [`${result.walk.folders_left} folders remain to list; run ${words.again} again\n`]
    : result.errors.length || result.pending
      ? [`${result.pending} source operations remain; run ${words.again} again\n`]
      : []
  const embedding = embeddingOutcome(result.embeddings)
  const issues = [
    ...(result.errors.length
      ? [{ code: "provider_error" as const, reason: "sync.partial", source: words.source }]
      : []),
    ...(embedding.issue ? [embedding.issue] : []),
  ]
  return {
    meta: issues.length ? { complete: false, issues } : unfinished ? { complete: false } : {},
    next: [...resume, ...longer],
    missing: embedding.missing ? [embedding.missing] : [],
    diagnostics,
  }
}

const addDocumentSyncCommandsDefinition = (program: Command, helpers: DocumentSyncCommands) => {
  const { output } = helpers
  const wording = wordsOf(helpers.words)
  const { prefix, text } = wording
  const sync = examples(
    // Cooperative: it stops on its own at its budget, its deadline or a cancel and keeps its work, so it gets a sync's
    // deadline (15 min in a terminal, 45 s over MCP) instead of a one-shot's 30 s.
    annotate(program.command("sync"), { effects: FETCH, cooperative: true, partial: true })
      .summary("import what changed in the chosen folders, and finish an unfinished sync")
      .description(
        "import what changed in the chosen folders, and finish an unfinished sync; " +
          `one sync walks about ${helpers.maxEntries} entries under the chosen folders, saves where it stopped, and ` +
          "the next sync goes on from there",
      ),
    [`${prefix} sync`, `${prefix} sync --rescan --limit 500`],
  )
    .option("--limit <n>", text.syncLimit, positive, DOCUMENT_SYNC_LIMIT)
    .option(
      "--rescan",
      "read every chosen folder again instead of only what changed; each --rescan starts the walk over, so run it " +
        "once and continue with a plain sync",
    )
    .addOption(formerEmbedOption())
    .action(async (flags: DocumentSyncArgs, command: Command) => {
      const args = { ...flags, embed: true }
      const environment = environmentOf(command)
      const deadline = environment.deadline?.()
      const events = syncEvents(storeIfHeld(environment.env ?? process.env), {
        tool: wording.app,
        profile: helpers.profile(),
        what: "documents",
      })
      await events.started()
      const result = await helpers
        .sync({ ...args, budget: runBudgetOf(command), ...(deadline ? { deadline } : {}) })
        .catch(async (error: unknown) => {
          await events.failed(error)
          throw error
        })
      await events.finished({ fetched: result.saved ?? 0, failed: result.errors.length })
      const timeout = command.optsWithGlobals<{ timeout?: string }>().timeout
      const part = documentSyncPart(result, {
        again: `${wording.app} ${helpers.profile()} sync`,
        source: wording.source,
        resume: { limit: args.limit, ...(timeout === undefined ? {} : { timeout }) },
        longer: { limit: args.limit },
      })
      output(itemOf(result, { meta: part.meta, next: part.next, missing: part.missing }))
      for (const line of part.diagnostics) helpers.diagnostic(line)
      if (result.errors.length)
        throw new CliError("provider_error", "sync completed partially; failed operations remain pending", {
          reason: "sync.partial",
        })
    })
  const status = examples(
    annotate(program.command("status"), { effects: LOCAL_READ }).description(
      "show the last sync, imported documents and pending work",
    ),
    [`${prefix} status`],
  ).action(async () => {
    output(itemOf(await helpers.status()))
  })
  return [sync, status]
}

/** `sync` into the shared store and `status` of the local copy, for the selected profile. */
export const addDocumentSyncCommands = honoursDryRun(sharedCommand(addDocumentSyncCommandsDefinition))
