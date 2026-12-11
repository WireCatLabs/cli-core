import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { parseDuration } from "../../domain/duration.js"
import { shownTime } from "../../domain/moment.js"
import { isCliFailure } from "../../errors/failures.js"
import { envName } from "../../ports/app.js"
import { syncProgress } from "../../runs/sync-progress.js"
import { FETCHING, type Fetched, type FetchedAll } from "../../services/archive.js"
import type { WindowPrice } from "../../services/backfill-window.js"
import { JOBS_QUERY, jobItems } from "../../services/job-query.js"
import { dateWindow } from "../../services/moment.js"
import { validateCatchUpBounds } from "../../services/search-catchup.js"
import { applyTaskRulesSinceLastPass, type RuleResult } from "../../services/task-rules.js"
import { indexAfterSync } from "../../store/search-index.js"
import { syncEvents } from "../../system-events/emit.js"
import { stepLines } from "../../terminal/step-lines.js"
import { type BaseEnvironment, environmentOf } from "../context.js"
import { destroysNothing, FETCH, LOCAL_READ, LOCAL_WRITE } from "../effects.js"
import { itemOf, listOf, renderAnswer, snakeKeys } from "../envelope.js"
import { listQuery, pagedList, pageOf, typedQuery, withQuery } from "../list-query.js"
import { withPaging } from "../paging.js"
import { lineOf, nextStep } from "../steps.js"
import {
  finishJob,
  type Job,
  jobDetails,
  type jobItem,
  jobStarted,
  jobsDir,
  listJobs,
  readJob,
  removeJob,
  type SpawnJob,
  saveJob,
  spawnDetached,
  stateOf,
  tracedJob,
  updateJob,
} from "./backfill-jobs.js"
import { type Messenger, type MessengerContext, messengerContext, refuseLocalWrite } from "./context.js"
import { messengerEventStore } from "./event-store.js"
import { reviewPoint } from "./mention-points.js"
import { stopOnSignal } from "./patience.js"
import { meaningAfterSync, meaningAnswer } from "./sync-meaning.js"

/**
 * A chat's history into the store, newest to oldest, **resumable**: after every page the stretch it
 * covered is recorded, so a stop — Ctrl-C, `--timeout`, `--limit`, `--since-time`, `--last`, a long FloodWait — loses
 * nothing, and the next run jumps over what is already held. Needs numeric message ids, which order
 * the chat.
 */
/** How far back `messages sync --all` goes unless told: enough for most searches, bounded for big chats. */
const ALL_SINCE = "90d"
/** What a background `--all` job is listed under; no chat argument is spelled like it. */
const ALL_CHATS = "--all"

/** Says where the history limits (history_* settings) stopped the read, so an agent does not take it for all. */
const limitedLines = (result: Fetched | FetchedAll, status: string): string[] => {
  if ("items" in result) {
    const { groupTooLarge = 0, olderThanWindow = 0, muted = 0 } = result.limited ?? {}
    const lines: string[] = []
    if (groupTooLarge + olderThanWindow > 0)
      lines.push(
        `the history limits (history_* settings) left ${groupTooLarge} big group(s) unread and read ${olderThanWindow} ` +
          `chat(s) only to the window's start — \`${status}\` lists them; \`messages sync <chat> --full-history\` reads one in full`,
      )
    if (muted > 0)
      lines.push(
        `${muted} muted chat(s) not read — --with-muted or history_muted true reads them; \`messages sync <chat>\` reads one, and ` +
          "`--full-history` keeps it in every --all",
      )
    return lines
  }
  if (result.limited === "group_too_large")
    return ["not read: a group above history_group_members_max — `--full-history` reads it and keeps it in full"]
  if (result.limited === "older_than_window")
    return [
      "read to the history window's start (history_dialog_days / history_group_days) — `--full-history` reads further",
    ]
  return []
}

const titled = (one: { chat: string; title: string | null }) => one.title ?? one.chat

/** The estimate in words: what it counts, the biggest chats, and what it leaves out. */
const priceNotes = (price: WindowPrice, all: boolean, refresh: string): string[] => {
  const minutes = Math.ceil(price.seconds / 60)
  const lines = [
    `an estimate from the local store, nothing asked: about ${price.missing} messages in ${price.requests} requests, ` +
      `about ${minutes} min over ${price.chats} chat(s), each chat not held to its newest message at one request ` +
      "or more; provider waits (FloodWait) come on top",
  ]
  if (all && price.items.length > 0)
    lines.push(`biggest: ${price.items.map((one) => `${titled(one)} ~${one.missing}`).join(", ")}`)
  const { olderThanWindow, muted } = price.limited
  const groups = price.tooLarge
  if (groups.length > 0)
    lines.push(
      `${groups.length} group(s) above history_group_members_max not read: ` +
        `${groups
          .slice(0, 5)
          .map((one) => `${titled(one)} (${one.members})`)
          .join(", ")}${groups.length > 5 ? ", …" : ""} — --full-history on one chat reads it`,
    )
  if (olderThanWindow > 0)
    lines.push(
      `${olderThanWindow} chat(s) read only to the history window's start (history_group_days / history_dialog_days)`,
    )
  if (muted > 0) lines.push(`${muted} muted chat(s) not read — --with-muted reads them`)
  if (price.unpriced > 0)
    lines.push(`${price.unpriced} chat(s) have nothing stored to price by: counted at one request each`)
  if (all) lines.push(`chats the store has never listed are not counted — \`${refresh}\` refreshes the list`)
  return lines
}

export const syncCommand = (messenger: Messenger): Command => {
  const fetching = messenger.fetching ?? FETCHING
  const command = annotate(new Command("sync"), {
    output: { entity: "message_sync" },
    examples: [`${messenger.app.command} personal messages sync "Book club" --last 100`],
    effects: FETCH,
    cooperative: true,
    partial: true,
  })
    .summary("fetch and save a chat's message history")
    .description(
      "bring a chat's history in the local store up to date, newest first; run it again to continue; --all syncs every chat; " +
        'with --json, stderr carries progress lines: {"event":"progress","step":"sync","chats","chats_done","fetched"}, counts only',
    )
    .argument("[chat]", messenger.chatArgument)
    .option(
      "--all",
      `every chat, most recently active first — what search needs; the last ${ALL_SINCE} unless --since-time or --last; ` +
        "muted chats only with --with-muted or history_muted true",
    )
    .option(
      "--limit <n>",
      `at most this many messages in this run, per chat with --all; ${fetching.maxPages * fetching.page} if not given`,
      wholeNumber,
    )
    .option("--page-size <n>", `how many messages one request asks for; ${fetching.page} if not given`, wholeNumber)
    .option(
      "--pause <duration>",
      fetching.jitter
        ? "the least pause between pages, to stay under the provider's limits; each is up to twice that"
        : "pause between pages, to stay under the provider's limits",
      fetching.pause,
    )
    .option("--since-time <time>", "stop once it reaches messages older than this: ISO 8601, or 2h / 1d ago")
    .option("--last <n>", "stop once the newest n messages are held", wholeNumber)
    .option("--catch-up", "prepare local search after this run; overrides search_catch_up")
    .option(
      "--no-catch-up",
      "skip building conversations and embedding messages after this run, which a sync does by default until its deadline",
    )
    .option("--catch-up-chunks <n>", "at most this many local vector chunks", wholeNumber)
    .option("--catch-up-messages <n>", "skip a graph rebuild larger than this many messages", wholeNumber)
    .option("--catch-up-time <duration>", "local preparation time budget, 30s by default")
    .option(
      "--full-history",
      "read and keep this chat's history in full from now on, past the history limits (history_* settings)",
    )
    .option("--with-muted", "with --all: also read the chats the owner muted, as history_muted true does")
    .option("--background", "run as a job that outlives this command; `store jobs show` follows it")
    .option(
      "--dry-run",
      "only estimate how many messages, requests and minutes this fetch would still take — from the store, no request; " +
        "--since-time and --last narrow it, --all sums every stored chat",
    )
    .action(async function (this: Command, chat: string | undefined) {
      const {
        all,
        pause,
        sinceTime: since,
        last,
        background,
        dryRun: estimate,
        catchUp,
        catchUpChunks,
        catchUpMessages,
        catchUpTime,
        fullHistory: include,
        withMuted,
        query,
        ...sizes
      } = this.opts<{
        fullHistory?: boolean
        withMuted?: boolean
        all?: boolean
        limit?: number
        pageSize?: number
        pause: string
        sinceTime?: string
        last?: number
        background?: boolean
        dryRun?: boolean
        catchUp?: boolean
        catchUpChunks?: number
        catchUpMessages?: number
        catchUpTime?: string
        query?: string
      }>()
      if (query !== undefined) {
        if (chat !== undefined || all || background || estimate)
          throw new CliError(
            "validation_error",
            "--query stores a search's finds; not with a chat, --all, --background or --dry-run",
          )
        const context = messengerContext(this, messenger)
        const report = await context.withServices((services) =>
          services.messages.syncSearch({ text: query, limit: 20 }),
        )
        const { calls, returned, new: added, complete, failed } = report
        renderAnswer(
          this,
          context,
          itemOf(
            { query, calls, returned, new: added, complete, failed },
            complete ? {} : { meta: { complete: false } },
          ),
        )
        return
      }
      if ((chat === undefined) === (all !== true))
        throw new CliError(
          "validation_error",
          messenger.serverSearch
            ? "name a chat, --all for every chat, or --query for a search's finds"
            : "name a chat, or --all for every chat",
        )
      if (include && chat === undefined)
        throw new CliError("validation_error", "--full-history keeps one chat: name it")
      if (withMuted && all !== true)
        throw new CliError("validation_error", "--with-muted is for --all; a chat named is read even when muted")
      if (all && messenger.history === "store") {
        throw new CliError(
          "validation_error",
          `--all walks the messenger's chat list, and ${messenger.name ?? messenger.app.command} pushes its chats ` +
            `instead — keep \`${lineOf(this, "serve")}\` running${messenger.historyOnDemand ? ", or name one chat" : ""}`,
        )
      }
      if (since !== undefined && last !== undefined) {
        throw new CliError("validation_error", "give --since-time or --last, not both: how far back the fetch goes")
      }
      const pageSize = sizes.pageSize ?? fetching.page
      // Above the cap every full page comes back short, and an adapter may read a short page as the chat's start.
      if (fetching.maxPageSize !== undefined && pageSize > fetching.maxPageSize) {
        throw new CliError(
          "validation_error",
          `--page-size takes at most ${fetching.maxPageSize}: ${messenger.name ?? messenger.app.command} returns no more per request`,
        )
      }
      const limit = sizes.limit ?? fetching.maxPages * fetching.page
      const pauseMs = parseDuration(pause, "--pause")
      const from = since ?? (all && last === undefined ? ALL_SINCE : undefined)
      const window = dateWindow(from === undefined ? {} : { sinceTime: from })
      const sinceMs = window.since
      const context = messengerContext(this, messenger)
      const prepare = catchUp ?? context.settings.searchCatchUp ?? false
      const preparation = {
        ...(catchUpChunks === undefined ? {} : { maxChunks: catchUpChunks }),
        ...(catchUpMessages === undefined ? {} : { maxMessages: catchUpMessages }),
        ...(catchUpTime === undefined ? {} : { timeMs: parseDuration(catchUpTime, "--catch-up-time") }),
      }
      if (!prepare && (catchUpChunks !== undefined || catchUpMessages !== undefined || catchUpTime !== undefined))
        throw new CliError("validation_error", "catch-up budgets need --catch-up or search_catch_up true")
      if (estimate && (sinceMs !== undefined || last !== undefined)) {
        const price = await context.withServices((services) =>
          services.archive.estimateWindow(chat, {
            limit,
            pageSize,
            pauseMs,
            ...(sinceMs === undefined ? {} : { sinceMs }),
            ...(last === undefined ? {} : { last }),
            ...(include ? { fullHistory: true } : {}),
            ...(withMuted ? { withMuted } : {}),
          }),
        )
        renderAnswer(this, context, itemOf(snakeKeys({ estimated: true, ...price }), { meta: window.meta }))
        for (const line of priceNotes(price, all === true, lineOf(this, "chats list --all")))
          context.renderer.note(line)
        return
      }
      if (estimate) {
        const named = chat as string
        const answer = await context.withServices((services) =>
          services.archive.estimate(named, { limit, pageSize, pauseMs }),
        )
        renderAnswer(this, context, itemOf(snakeKeys(answer)))
        if (answer.missing === null) {
          context.renderer.note(
            `nothing held of this chat to measure by — \`${lineOf(this, `messages sync ${chat} --limit ${pageSize}`)}\` gives the estimate something to go on`,
          )
        } else if (answer.missing > 0) context.renderer.note("an estimate: provider waits (FloodWait) come on top")
        return
      }
      if (prepare) {
        validateCatchUpBounds(preparation)
        refuseLocalWrite(context, messenger.app.command, "conversations.links")
        refuseLocalWrite(context, messenger.app.command, "conversations.embeddings")
      }
      if (background) {
        const named = chat ?? ALL_CHATS
        const argv = fetchArgv(this, {
          chat: named,
          limit,
          pageSize,
          pause,
          // Without either, the job embeds after its fetch as this run would; only --no-catch-up turns that off.
          ...(prepare ? { catchUp: true } : catchUp === false ? { catchUp: false } : {}),
          ...(include ? { fullHistory: true } : {}),
          ...(withMuted ? { withMuted } : {}),
          ...(catchUpChunks === undefined ? {} : { catchUpChunks }),
          ...(catchUpMessages === undefined ? {} : { catchUpMessages }),
          ...(catchUpTime === undefined ? {} : { catchUpTime }),
          ...(last === undefined ? {} : { last }),
          ...(sinceMs === undefined ? {} : { since: new Date(sinceMs).toISOString() }),
        })
        const started = launchJob(this, context, messenger, {
          chat: named,
          argv,
          limit,
          pageSize,
          ...(last === undefined ? {} : { last }),
        })
        renderAnswer(
          this,
          context,
          itemOf(snakeKeys(started), {
            next: [nextStep("store.job", { args: { job: started.job } })],
            meta: window.meta,
          }),
        )
        return
      }
      const jobs = jobsDir(messenger.app, context.env)
      const jobId = context.env[envName(messenger.app, "BACKFILL_JOB")]
      const stop = stopOnSignal(this)
      // A background job keeps its log as it was; its progress is the job file.
      const progress = syncProgress(stepLines(context.streams.diagnostic, !jobId && context.format !== "pretty"))
      // One chat of --all can take minutes of paced pages: its pages move the count, not only its end.
      let walked = { chats: 0, done: 0, fetched: 0 }
      const events = syncEvents(messengerEventStore(this, messenger, context, { create: true }), {
        tool: messenger.app.command,
        profile: context.profile,
        what: "messages",
      })
      try {
        await events.started()
        const options = {
          limit,
          pageSize,
          pauseMs,
          ...(include ? { fullHistory: true } : {}),
          ...(withMuted ? { withMuted } : {}),
          catchUp: prepare ? preparation : (false as const),
          ...(sinceMs === undefined ? {} : { sinceMs }),
          ...(last === undefined ? {} : { last }),
          note: context.renderer.note,
          stop: stop.signal,
          onPage: (page: { fetched: number; chatId: string; oldest: number }) => {
            if (jobId) updateJob(jobs, jobId, { progress: { ...page, at: new Date().toISOString() } })
            if (chat !== undefined) progress({ chats: null, chats_done: null, fetched: page.fetched })
            else progress({ chats: walked.chats, chats_done: walked.done, fetched: walked.fetched + page.fetched })
          },
          onChat: (counts: { chats: number; done: number; fetched: number }) => {
            walked = counts
            progress(
              { chats: counts.chats, chats_done: counts.done, fetched: counts.fetched },
              counts.done === 0 || counts.done === counts.chats,
            )
          },
        }
        const result = await context.withServices(
          (services): Promise<Fetched | FetchedAll> =>
            chat === undefined ? services.archive.fetchAll(options) : services.archive.fetch(chat, options),
        )
        await events.finished({
          fetched: result.fetched,
          ...("chats" in result ? { chats: result.chats } : {}),
        })
        if (jobId) finishJob(messenger.app, jobs, jobId, { finishedAt: new Date().toISOString(), result })
        const synced = "chat" in result ? result.chat : null
        const included =
          include && synced
            ? await context.withStore((store, account) => store.chats.setHistoryIncluded(account, synced, true))
            : undefined
        const tasks = await taskRulesAfterSync(context)
        await context.withStore((store) => indexAfterSync(store, { signal: stop.signal }))
        const meaning =
          catchUp === false || stop.signal.aborted || (chat !== undefined && synced === null)
            ? undefined
            : await meaningAfterSync(this, context, messenger.app.command, {
                chat: chat === undefined ? undefined : (synced ?? undefined),
                deadline: environmentOf(this).deadline?.(),
                signal: stop.signal,
              })
        const meaningPart = meaningAnswer(meaning, synced ? { chat: synced } : { all: true })
        const prepared = "prepared" in result ? result.prepared : undefined
        const unprepared = prepared && !prepared.complete && "chat" in result && result.chat !== null
        const point = reviewPoint(messenger.app, context.settings.profile, context.env)
        const review = await context.withServices((services) => services.mentions.newCount(point.after))
        const toReview = review.count
        const shown = `${toReview}${review.more ? "+" : ""}`
        renderAnswer(
          this,
          context,
          itemOf(
            snakeKeys({
              ...result,
              ...(tasks && tasks.added + tasks.closed + (tasks.held ?? 0) > 0 ? { tasks } : {}),
              ...(included === undefined ? {} : { historyIncluded: included }),
              ...(meaning ? { meaning } : {}),
            }),
            {
              next: [
                ...(unprepared
                  ? [
                      nextStep("conversations.build", { args: { chat: result.chat } }),
                      nextStep("conversations.embed", { args: { chat: result.chat } }),
                    ]
                  : []),
                ...(toReview > 0 ? [nextStep("mentions.review", { args: { new: true }, values: { shown } })] : []),
                ...("limited" in result && result.limited && "chat" in result && result.chat
                  ? [
                      {
                        ...nextStep("messages.sync", { args: { chat: result.chat, full_history: true } }),
                        why: "reads this chat past the history limits and keeps it in full from now on",
                      },
                    ]
                  : []),
                ...meaningPart.next,
              ],
              missing: meaningPart.missing,
              meta: meaningPart.incomplete ? { ...window.meta, complete: false } : window.meta,
            },
          ),
        )
        for (const line of limitedLines(result, lineOf(this, "store status"))) context.renderer.note(line)
        if (meaning?.skipped) context.renderer.note(`not embedded for search by meaning: ${meaning.skipped}`)
        else if (meaning && ((meaning.messagesLeft ?? 0) > 0 || meaning.chatsLeft > 0))
          context.renderer.note(
            `${meaning.messagesLeft ?? 0} messages and ${meaning.chatsLeft} chats are not yet found by meaning; ` +
              "the next sync goes on with them",
          )
        if (tasks?.held)
          context.renderer.note(
            `the first sync left ${tasks.held} possible task(s) in ${tasks.heldChats ?? 0} chat(s) unopened ` +
              `(config task_first_pass_per_chat) — ask the owner, then \`${lineOf(this, "tasks scan <chat>")}\``,
          )
        if (toReview > 0)
          context.renderer.note(
            `${shown} mention${toReview === 1 ? "" : "s"} found since the last review — ` +
              `\`${lineOf(this, "mentions list --new")}\``,
          )
      } catch (error) {
        await events.failed(error)
        if (jobId) {
          const code = isCliFailure(error) ? error.code : "generic_failure"
          // The job file outlives the run; the message can name a chat, so only the job's log keeps it.
          const message = `${code} — \`store jobs show ${jobId}\` names the log with the whole error`
          finishJob(messenger.app, jobs, jobId, { finishedAt: new Date().toISOString(), error: { code, message } })
        }
        throw error
      } finally {
        stop.release()
      }
    })
  // Only a server search shows finds that are not stored.
  if (messenger.serverSearch)
    command.option(
      "--query <query>",
      "store what `search messages <query>` finds on the messenger's server and shows unstored; not with a chat or --all",
    )
  return command
}

/**
 * What the sync stored, through the task rules (owner, 2026-10-14). A failure is noted, never the sync's failure:
 * the messages are already kept, and the next sync's pass starts from the same stop point.
 */
const taskRulesAfterSync = async (context: MessengerContext): Promise<RuleResult | undefined> => {
  try {
    return await context.withStore((store, account) => applyTaskRulesSinceLastPass(store, account), {
      name: "sync tasks",
    })
  } catch (error) {
    context.renderer.note(`task rules skipped: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** `store jobs`: the background runs `messages sync --background` started. */
export const jobsCommand = (messenger: Messenger): Command => {
  const command = new Command("jobs").description("background sync jobs")

  withQuery(
    withPaging(
      annotate(command.command("list"), { effects: LOCAL_READ }).description("background sync jobs, newest first"),
    ),
    JOBS_QUERY,
  ).action(function (this: Command, words: string[]) {
    const context = messengerContext(this, messenger)
    const query = listQuery(typedQuery(words), JOBS_QUERY, "store jobs list")
    const jobs = jobItems(jobsDir(messenger.app, context.env), context.profile, query)
    const { limit, offset } = pageOf(context.settings)
    const items = jobs.slice(offset, offset + limit)
    renderAnswer(
      this,
      context,
      pagedList("store jobs list", context.settings, { items, hasMore: jobs.length > offset + limit }),
      () => items.map((one) => `${jobLine(one)}\n`).join(""),
    )
    if (jobs.length === 0 && context.format === "pretty")
      context.renderer.note(`no ${query ? "matching " : ""}background sync jobs for this profile`)
  })

  annotate(command.command("show"), { output: { entity: "store_job_details" }, effects: LOCAL_READ })
    .summary("one archive job's status and log")
    .description("one background job — the newest when none is named — and what the store now holds of its chat")
    .argument("[job]", "the job id `messages sync --background` printed")
    .action(async function (this: Command, id: string | undefined) {
      const context = messengerContext(this, messenger)
      const job = findJob(messenger, context, id)
      const chatId = job.progress?.chatId
      const held =
        chatId === undefined
          ? undefined
          : await context.withServices((services) => services.archive.held(chatId)).catch(() => undefined)
      renderAnswer(this, context, itemOf(snakeKeys({ ...jobDetails(job), ...(held ? { held } : {}), log: job.log })))
    })

  destroysNothing(annotate(command.command("cancel"), { output: { entity: "store_job_cancel" }, effects: LOCAL_WRITE }))
    .summary("cancel a queued or running archive job")
    .description("stop a running background job after its current page; a later sync resumes where it stopped")
    .argument("<job>", "the job id")
    .action(function (this: Command, id: string) {
      const context = messengerContext(this, messenger)
      const job = findJob(messenger, context, id)
      if (stateOf(job) !== "running") {
        throw new CliError("validation_error", `job ${job.id} is not running — it is ${stateOf(job)}`)
      }
      updateJob(jobsDir(messenger.app, context.env), job.id, { cancelRequestedAt: new Date().toISOString() })
      process.kill(job.pid, "SIGTERM")
      renderAnswer(this, context, itemOf({ job: job.id, cancelled: true }))
    })

  destroysNothing(annotate(command.command("retry"), { output: { entity: "store_job_retry" }, effects: LOCAL_WRITE }))
    .summary("retry an archive job")
    .description("start a partial, failed or died job again, as a new job; the sync resumes where the store stopped")
    .argument("[job]", "the job id")
    .option("--failed", "every chat whose newest job partial, failed or died")
    .action(function (this: Command, id: string | undefined) {
      const context = messengerContext(this, messenger)
      const { failed } = this.opts<{ failed?: boolean }>()
      if ((id === undefined) === (failed !== true))
        throw new CliError("validation_error", "name a job, or --failed for every partial or failed one")
      const broken = (job: Job) => ["partial", "failed", "died"].includes(stateOf(job))
      if (id !== undefined) {
        const job = findJob(messenger, context, id)
        if (!broken(job)) throw new CliError("validation_error", `job ${job.id} did not fail — it is ${stateOf(job)}`)
        renderAnswer(this, context, itemOf(snakeKeys(retryJob(this, context, messenger, job))))
        return
      }
      const newest = new Map<string, Job>()
      for (const job of listJobs(jobsDir(messenger.app, context.env)))
        if (job.profile === context.profile && !newest.has(job.chat)) newest.set(job.chat, job)
      const items = []
      for (const job of [...newest.values()].filter(broken)) {
        try {
          items.push(retryJob(this, context, messenger, job))
        } catch (error) {
          if (!(error instanceof CliError)) throw error
          items.push({ retried: job.id, chat: job.chat, error: { code: error.code, message: error.message } })
        }
      }
      renderAnswer(
        this,
        context,
        listOf("store jobs retry", {
          items: items.map(snakeKeys),
          limit: Math.max(1, items.length),
          has_more: false,
        }),
      )
      if (items.length === 0 && context.format === "pretty")
        context.renderer.note("no partial, failed or died jobs to retry")
    })

  destroysNothing(annotate(command.command("clear"), { output: { entity: "store_job_clear" }, effects: LOCAL_WRITE }))
    .description("forget finished jobs and remove their logs; a running job is kept")
    .action(function (this: Command) {
      const context = messengerContext(this, messenger)
      const dir = jobsDir(messenger.app, context.env)
      const finished = listJobs(dir).filter((job) => job.profile === context.profile && stateOf(job) !== "running")
      for (const job of finished) removeJob(dir, job)
      renderAnswer(this, context, itemOf({ cleared: finished.map((job) => job.id) }))
    })

  return command
}

const jobLine = (one: ReturnType<typeof jobItem>) =>
  `${one.id}  ${one.state.padEnd(9)}  ${shownTime(one.started_at)}  ${one.chat}  ` +
  `${one.fetched} fetched${one.issue ? `  ${one.issue.message}` : ""}${one.error ? `  ${one.error.message}` : ""}`

const findJob = (messenger: Messenger, context: MessengerContext, id: string | undefined): Job => {
  const dir = jobsDir(messenger.app, context.env)
  const job = id === undefined ? listJobs(dir).find((each) => each.profile === context.profile) : readJob(dir, id)
  if (!job || job.profile !== context.profile) {
    throw new CliError(
      "not_found",
      id === undefined ? "no background sync jobs for this profile" : `no sync job ${id} for this profile`,
    )
  }
  return job
}

const fetchArgv = (
  command: Command,
  {
    chat,
    limit,
    pageSize,
    pause,
    since,
    last,
    catchUp,
    fullHistory,
    withMuted,
    catchUpChunks,
    catchUpMessages,
    catchUpTime,
  }: {
    chat: string
    limit: number
    pageSize: number
    pause: string
    since?: string
    last?: number
    catchUp?: boolean
    fullHistory?: boolean
    withMuted?: boolean
    catchUpChunks?: number
    catchUpMessages?: number
    catchUpTime?: string
  },
): string[] => {
  const { timeout } = command.optsWithGlobals<{ timeout?: string }>()
  return [
    "messages",
    "sync",
    chat,
    "--limit",
    String(limit),
    "--page-size",
    String(pageSize),
    "--pause",
    pause,
    ...(since === undefined ? [] : ["--since-time", since]),
    ...(last === undefined ? [] : ["--last", String(last)]),
    ...(catchUp === undefined ? [] : [catchUp ? "--catch-up" : "--no-catch-up"]),
    ...(fullHistory ? ["--full-history"] : []),
    ...(withMuted ? ["--with-muted"] : []),
    ...(catchUpChunks === undefined ? [] : ["--catch-up-chunks", String(catchUpChunks)]),
    ...(catchUpMessages === undefined ? [] : ["--catch-up-messages", String(catchUpMessages)]),
    ...(catchUpTime === undefined ? [] : ["--catch-up-time", catchUpTime]),
    "--json",
    ...(timeout ? ["--timeout", timeout] : []),
  ]
}

const launchJob = (
  command: Command,
  context: MessengerContext,
  messenger: Messenger,
  {
    chat,
    argv,
    limit,
    pageSize,
    last,
  }: { chat: string; argv: string[]; limit: number; pageSize: number; last?: number },
) => {
  const { app } = messenger
  const dir = jobsDir(app, context.env)
  const running = listJobs(dir).find(
    (job) => job.profile === context.profile && job.chat === chat && stateOf(job) === "running",
  )
  if (running) {
    throw new CliError(
      "validation_error",
      `job ${running.id} is already fetching ${chat} (PID ${running.pid}) — \`${app.command} ${context.profile} store jobs show ${running.id}\``,
    )
  }
  const now = new Date()
  const id = `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = join(dir, `${id}.log`)
  // A shell's --timeout default would cut a job short that was asked to outlive the shell.
  const { [envName(app, "TIMEOUT")]: _timeout, ...inherited } = context.env
  const traced = tracedJob({
    ...inherited,
    [envName(app, "PROFILE")]: context.profile,
    [envName(app, "BACKFILL_JOB")]: id,
  })
  const job: Job = {
    id,
    chat,
    profile: context.profile,
    pid: 0,
    startedAt: now.toISOString(),
    limit,
    pageSize,
    ...(last === undefined ? {} : { last }),
    argv,
    log,
  }
  saveJob(dir, job)
  const spawnJob = environmentOf<BaseEnvironment & { spawnJob?: SpawnJob }>(command).spawnJob ?? spawnDetached
  const pid = spawnJob(argv, traced.env, log)
  jobStarted(app, dir, { ...job, pid, traceId: traced.traceId })
  return { job: id, pid, chat, log }
}

/** A job recorded before it kept its argv: what it did keep, the pause and window back at their defaults. */
const argvOf = (command: Command, messenger: Messenger, job: Job): string[] => {
  if (job.argv) return [...job.argv]
  const fetching = messenger.fetching ?? FETCHING
  return fetchArgv(command, {
    chat: job.chat,
    limit: job.limit ?? fetching.maxPages * fetching.page,
    pageSize: job.pageSize ?? fetching.page,
    pause: fetching.pause,
    ...(job.last === undefined ? {} : { last: job.last }),
  })
}

const retryJob = (command: Command, context: MessengerContext, messenger: Messenger, job: Job) => {
  const fetching = messenger.fetching ?? FETCHING
  const limit = job.limit ?? fetching.maxPages * fetching.page
  const started = launchJob(command, context, messenger, {
    chat: job.chat,
    argv: argvOf(command, messenger, job),
    limit,
    pageSize: job.pageSize ?? fetching.page,
    ...(job.last === undefined ? {} : { last: job.last }),
  })
  return { retried: job.id, ...started }
}

const wholeNumber = (value: string): number => {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new CliError("validation_error", `"${value}" is not a count`)
  return parsed
}
