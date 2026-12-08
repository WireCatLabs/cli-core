import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { CliError, writeSecurely } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { NOT_FILES } from "../../domain/attachments.js"
import { isLocator } from "../../domain/locator.js"
import { messageLinkTarget } from "../../domain/message-link.js"
import type { Id } from "../../domain/models.js"
import { FETCHING, keyOf } from "../../services/archive.js"
import type { ExtractRun } from "../../services/attachments.js"
import { type BatchResult, batchProgress, mergeBatches } from "../../services/batch.js"
import { type Saved, saveFiles } from "../../services/file-download.js"

export { safeName } from "../../files/safe-name.js"
export { downloadMessage, type Saved, save } from "../../services/file-download.js"

import { parseDuration } from "../../domain/duration.js"
import { readOnlyLockOf } from "../../ports/app.js"
import type { Fetching } from "../../ports/traits.js"
import { refusedPlace } from "../../sends/upload.js"
import { OFFLINE } from "../../services/deps.js"
import type { MessagesService } from "../../services/messages.js"
import { patiently } from "../../services/patience.js"
import { FETCH } from "../effects.js"
import { itemOf, renderAnswer, snakeKeys } from "../envelope.js"
import { nextStep } from "../steps.js"
import { count } from "./attachments-command.js"
import { type Messenger, type MessengerContext, messengerContext, refuseLocalWrite } from "./context.js"
import { stopOnSignal } from "./patience.js"

/** `messages download`: every file of one message, or with `--all` of a whole chat, never over a file already there. */
export const downloadSubcommand = (messages: Command, messenger: Messenger): Command =>
  annotate(messages.command("download"), {
    output: { entity: "message_download" },
    examples: [
      `${messenger.app.command} personal messages download "Book club" 101 --output-dir ./downloads`,
      `${messenger.app.command} personal messages download msg:${messenger.provider}/me/500/101 --attachment 1 --offline`,
    ],
    effects: FETCH,
  })
    .summary("download files attached to stored messages")
    .description(
      "save a message's photos, files, videos and voice notes to a folder — or a whole chat's with --all; " +
        "with --offline, copy the ones this computer already holds, one by --attachment",
    )
    .argument("<chat>", `${messenger.chatArgument}; or a msg: locator, with no message id after it`)
    .argument("[message]", "the message id; left out with --all or a locator")
    .option(
      "--output-dir <dir>",
      "where to save them, created if missing; default: the current folder, and over MCP the owner's Downloads " +
        "folder (~/Downloads); the answer gives each file's absolute path",
      ".",
    )
    .option("--attachment <n>", "which file of the message, from 1; needed when it has more than one", count)
    .option("--all", "every file of the chat, newest first; run it again to continue where it stopped")
    .option(
      "--pause <duration>",
      "with --all, a pause between pages, to stay under the provider's limits",
      messenger.fetching?.pause ?? FETCHING.pause,
    )
    .option("--extract", "read text layers from the files this download maps into the local content index")
    .action(async function (this: Command, chat: string, messageId: string | undefined) {
      const context = messengerContext(this, messenger)
      const {
        outputDir: given,
        all,
        pause,
        extract,
        attachment,
      } = this.opts<{ outputDir: string; all?: boolean; pause: string; extract?: boolean; attachment?: number }>()
      // An MCP server's working folder is wherever its client started it, which the agent cannot see. Under the
      // read-only lock the run's work folder is the one place it may write, as `run()` checked.
      const output = resolve(
        context.agent &&
          this.getOptionValueSource("outputDir") === "default" &&
          !readOnlyLockOf(messenger.app, context.env)
          ? join(context.env.HOME ?? homedir(), "Downloads")
          : given,
      )
      if (refusedPlace(output, messenger.app, context.env))
        throw new CliError(
          "validation_error",
          "--output-dir cannot write credential folders, the CLI's own folders or the message store",
        )
      if (context.settings.offline) {
        if (all || extract)
          throw new CliError(
            "validation_error",
            "--offline copies one message's saved files; leave out --all and --extract",
          )
        const saved = await context.withServices((services) =>
          services.attachments.saveHeld({
            chat,
            ...(messageId === undefined ? {} : { message: messageId.trim() }),
            ...(attachment === undefined ? {} : { attachment }),
            output,
          }),
        )
        renderAnswer(
          this,
          context,
          itemOf(snakeKeys({ files: saved })),
          () => `${saved.map((one) => one.path).join("\n")}\n`,
        )
        return
      }
      if (attachment !== undefined)
        throw new CliError("validation_error", "--attachment picks a file this computer already holds; add --offline")
      if (extract) refuseLocalWrite(context, messenger.app.command, "attachments.extract")
      if (all && messageId !== undefined) {
        throw new CliError("validation_error", "--all saves the whole chat; leave out the message id")
      }
      if (all) {
        await downloadChat(this, context, messenger, chat, output, parseDuration(pause, "--pause"), extract)
        return
      }
      if (messageId === undefined && !isLocator(chat))
        throw new CliError("validation_error", "name a message id, or use --all")
      const target = messageLinkTarget(chat, messageId?.trim(), messenger.provider)
      const id = target.message
      const result = await context.withServices(async (services) => {
        const { files, skipped } = await services.messages.download(chat, messageId?.trim())
        if (skipped.length > 0) context.renderer.note(`not a file, not downloaded: ${skipped.join(", ")}`)
        if (files.length === 0) throw new CliError("not_found", `message ${id} has no file to download`)
        mkdirSync(output, { recursive: true })
        const progress = batchProgress(context.env)
        const downloaded = await saveFiles(services.messages, target.chat, id, files, output, {
          warn: context.renderer.warn,
          batch: progress,
        })
        const done = downloaded.saved
        let extraction: ExtractRun | undefined
        if (extract) {
          try {
            extraction = await services.attachments.extract({
              chat: target.chat,
              message: id,
              paths: done.map((file) => file.path),
            })
          } catch (error) {
            const issue = progress.fail(id, "extract", error)
            context.renderer.warn(`message ${id}: ${issue.code} — ${issue.message}`)
          }
        }
        const merged = mergeBatches(progress.result(), extraction?.batch)
        const batch = merged?.failed ? merged : undefined
        return { saved: done, extraction, ...(batch ? { complete: false, batch } : {}) }
      })
      const { saved, extraction, batch } = result
      if (extraction && context.format !== "json")
        context.renderer.note(`${extraction.extracted} extracted, ${extraction.failed} unreadable`)
      renderAnswer(
        this,
        context,
        itemOf(
          snakeKeys({
            files: saved,
            ...(extraction ? { extraction } : {}),
            ...(batch ? { complete: false, batch } : {}),
          }),
        ),
        () => `${saved.map((one) => one.path).join("\n")}\n`,
      )
    })

/** The most messages a provider hands out per history request — Telegram's cap. */
const PAGE = 100

interface Stretch {
  from: number
  to: number
  /** By time only: the messages walked that were sent at `from`, and at `to` — others may share that moment. */
  atFrom?: Id[]
  atTo?: Id[]
}

type KeyedBy = "id" | "time"

export interface Progress {
  by: KeyedBy
  done: Stretch[]
  failed?: Id[]
}

/**
 * Stretches of message keys already walked (`keyOf`), in a dot file beside the files — not in the
 * store, which this would need a migration for. Written after every message with a file, so a run cut
 * short by `--timeout` or Ctrl-C repeats at most the file it was in the middle of.
 */
const progressFile = (output: string, chatId: Id) => join(output, `.download-${chatId.replace(/[^\w-]/g, "_")}.json`)

/** A file from before `by` was written is keyed by id. One keyed the other way is set aside, not misread. */
const readProgress = (path: string, by: KeyedBy, note: (message: string) => void): Progress => {
  if (!existsSync(path)) return { by, done: [] }
  const { done, failed, by: was = "id" } = JSON.parse(readFileSync(path, "utf8")) as Partial<Progress>
  if (was !== by) {
    note(`${path} counts messages by ${was}, this messenger by ${by} — starting from the newest again`)
    return { by, done: [] }
  }
  return {
    by,
    done: Array.isArray(done) ? done : [],
    failed: Array.isArray(failed) ? failed.filter((id) => typeof id === "string") : [],
  }
}

// --output may be a shared folder: an unguessable temporary name opened `wx` never writes through a planted link.
export const writeProgress = (path: string, chatId: Id, progress: Progress) =>
  writeSecurely(path, `${JSON.stringify({ chat: chatId, ...progress })}\n`, 0o600)

const downloadChat = async (
  command: Command,
  context: MessengerContext,
  messenger: Messenger,
  chat: string,
  output: string,
  pauseMs: number,
  extract = false,
) => {
  if (context.settings.offline) throw new CliError("validation_error", OFFLINE)
  const items: Saved[] = []
  const extraction: { extracted: number; failed: number; needsAgent: number; complete: boolean; batch?: BatchResult } =
    { extracted: 0, failed: 0, needsAgent: 0, complete: true }
  const onSaved = (one: Saved) => {
    if (context.format === "pretty") context.streams.data(`${one.path}\n`)
    else if (context.format === "jsonl") context.renderer.stream([one])
    else items.push(one)
  }
  const stop = stopOnSignal(command)
  try {
    mkdirSync(output, { recursive: true })
    const result = await context.withServices(async (services) => {
      const { batch: downloadBatch, ...walked } = await walkChat(services.messages, chat, {
        output,
        env: context.env,
        pauseMs,
        fetching: messenger.fetching ?? FETCHING,
        fromStore: messenger.history === "store",
        stop: stop.signal,
        note: context.renderer.note,
        warn: context.renderer.warn,
        onSaved,
        ...(extract
          ? {
              onDownloaded: async (id: string, paths: string[]) => {
                try {
                  const run = await services.attachments.extract({ chat, message: id, paths, signal: stop.signal })
                  extraction.extracted += run.extracted
                  extraction.failed += run.failed
                  extraction.needsAgent += run.needsAgent
                  extraction.complete &&= run.complete
                  extraction.batch = mergeBatches(extraction.batch, run.batch)
                  return (
                    run.batch ?? {
                      ...batchProgress(context.env).result(),
                      attempted: run.extracted + run.needsAgent,
                      succeeded: run.extracted + run.needsAgent,
                    }
                  )
                } catch (error) {
                  const issue = batchProgress(context.env)
                  issue.fail(id, "extract", error)
                  extraction.batch = mergeBatches(extraction.batch, issue.result())
                  extraction.failed += 1
                  extraction.complete = false
                  return issue.result()
                }
              },
            }
          : {}),
      })
      const batch = downloadBatch.failed ? downloadBatch : undefined
      return { ...walked, complete: walked.complete && extraction.complete, ...(batch ? { batch } : {}) }
    })
    if (context.format === "json")
      renderAnswer(
        command,
        context,
        itemOf(snakeKeys({ files: items, ...result, ...(extract ? { extraction } : {}) }), {
          ...(result.complete
            ? {}
            : { next: [nextStep("messages.download", { args: { chat, all: true, output_dir: output } })] }),
        }),
      )
    else {
      if (context.format === "jsonl" && result.batch) context.renderer.stream([{ type: "batch_summary", ...result }])
      context.renderer.note(summary(result))
      if (extract) context.renderer.note(`${extraction.extracted} extracted, ${extraction.failed} unreadable`)
    }
  } finally {
    stop.release()
  }
}

const summary = ({
  saved,
  existing,
  complete,
  batch,
}: {
  saved: number
  existing: number
  complete: boolean
  batch?: BatchResult
}) =>
  `${saved} saved${existing > 0 ? `, ${existing} already there` : ""}${complete ? " — the whole chat" : batch?.failures.every((failure) => failure.stage === "extract") ? " — downloads retained; retry attachments extract for failed locators" : " — run it again to continue"}`

interface ChatWalk {
  output: string
  env?: NodeJS.ProcessEnv
  pauseMs: number
  fetching: Fetching
  /** The history pages the local store, where walking past what is held costs no request. */
  fromStore: boolean
  stop: AbortSignal
  note: (message: string) => void
  warn: (message: string) => void
  onSaved: (one: Saved) => void
  onDownloaded?: (message: Id, paths: string[]) => Promise<BatchResult | undefined>
}

/** Both stretches as one, keeping by time the messages walked at its two ends. */
const joined = (a: Stretch, b: Stretch): Stretch => {
  const from = Math.min(a.from, b.from)
  const to = Math.max(a.to, b.to)
  if (a.atFrom === undefined && b.atFrom === undefined) return { from, to }
  const at = (moment: number) => [
    ...new Set(
      [a, b].flatMap((one) => [
        ...(one.from === moment ? (one.atFrom ?? []) : []),
        ...(one.to === moment ? (one.atTo ?? []) : []),
      ]),
    ),
  ]
  return { from, to, atFrom: at(from), atTo: at(to) }
}

/**
 * Newest to oldest, page by page, through the messages service — so a messenger whose history lives
 * in the local store pages the store, and only the files come from the messenger. A stretch an earlier
 * run walked is jumped over, and joins this run's, so the progress file stays a few stretches however
 * often the download is cut and resumed.
 *
 * By time, the messenger pages back from an ISO time (`Fetching.orderBy`), and messages share a moment:
 * a page is asked for up to and including the oldest moment seen, so none sent then is skipped, and
 * what this run already walked is passed over. A stretch's ends hold only the messages it names.
 */
const walkChat = async (
  messages: Pick<MessagesService, "list" | "download" | "keepDownloaded">,
  chat: string,
  { output, env, pauseMs, fetching, fromStore, stop, note, warn, onSaved, onDownloaded }: ChatWalk,
) => {
  const by: KeyedBy = fetching.orderBy ?? "id"
  const keyed = keyOf(fetching)
  const pagesByTime = by === "time" && !fromStore
  const inside = ({ from, to, atFrom, atTo }: Stretch, key: number, id: Id) =>
    by === "time"
      ? (from < key && key < to) || (key === from && !!atFrom?.includes(id)) || (key === to && !!atTo?.includes(id))
      : from <= key && key <= to
  const point = (key: number, id: Id): Stretch =>
    by === "time" ? { from: key, to: key, atFrom: [id], atTo: [id] } : { from: key, to: key }
  let before: string | undefined
  let beforeMs = Number.POSITIVE_INFINITY
  let chatId: Id | undefined
  let path = ""
  let done: Stretch[] = []
  let run: Stretch | undefined
  let saved = 0
  let existing = 0
  let complete = false
  const batch = batchProgress(env)
  const failedIds = new Set<string>()
  const unresolved = new Set<string>()
  const remember = () => {
    if (chatId !== undefined)
      writeProgress(path, chatId, {
        by,
        done: run ? [...done, run] : done,
        ...(unresolved.size ? { failed: [...unresolved] } : {}),
      })
  }
  const backTo = (ms: number) => {
    beforeMs = ms
    before = new Date(ms).toISOString()
  }

  pages: while (!stop.aborted && !batch.stopped) {
    let page: Awaited<ReturnType<MessagesService["list"]>>
    try {
      page = await patiently(
        () => messages.list(chat, { limit: fromStore ? PAGE : fetching.page, ...(before ? { before } : {}) }),
        note,
        stop,
      )
    } catch (error) {
      const issue = batch.fail(chat, "history", error)
      warn(`history: ${issue.code} — ${issue.message}`)
      break
    }
    const first = page.items[0]
    if (!first) {
      complete = true
      break
    }
    if (chatId === undefined) {
      chatId = first.chatId
      path = progressFile(output, chatId)
      const progress = readProgress(path, by, note)
      done = progress.done
      for (const id of progress.failed ?? []) unresolved.add(id)
    }
    const newestFirst = page.items.toReversed().map((message) => ({ message, key: keyed(message) }))
    if (newestFirst.some(({ key }) => !Number.isSafeInteger(key))) {
      throw new CliError(
        "validation_error",
        by === "id"
          ? "this messenger's message ids are not whole numbers, so --all cannot resume"
          : "a message here has no send time, so --all cannot resume",
      )
    }
    let fresh = 0
    for (const { message, key } of newestFirst) {
      if (stop.aborted) break pages
      if (failedIds.has(message.id) || (!unresolved.has(message.id) && run && inside(run, key, message.id))) continue
      fresh += 1
      const known = unresolved.has(message.id) ? undefined : done.find((one) => inside(one, key, message.id))
      if (known) {
        done = done.filter((one) => one !== known)
        run = run ? joined(run, known) : known
        remember()
        if (fromStore || unresolved.size > 0) continue
        if (pagesByTime) backTo(known.from + 1)
        else before = String(known.from)
        continue pages
      }
      if (message.attachments.some(({ kind }) => !NOT_FILES.has(kind))) {
        let messageComplete = true
        try {
          const { files } = await patiently(() => messages.download(message.chatId, message.id), note, stop)
          const previousFailures = batch.failed
          const downloaded = await saveFiles(messages, message.chatId, message.id, files, output, {
            unique: true,
            warn,
            batch,
            onSaved: (one) => {
              if (one.existing) existing += 1
              else saved += 1
              onSaved(one)
            },
          })
          messageComplete = batch.failed === previousFailures
          const extracted = await onDownloaded?.(
            message.id,
            downloaded.saved.map((file) => file.path),
          )
          if (extracted) batch.absorb(extracted)
        } catch (error) {
          const issue = batch.fail(message.id, "download", error)
          warn(`message ${message.id}: ${issue.code} — ${issue.message}`)
          messageComplete = false
        }
        if (messageComplete) {
          unresolved.delete(message.id)
          // A failed message is a checkpoint gap: never merge successful stretches across it.
          run = run ? joined(run, point(key, message.id)) : point(key, message.id)
        } else {
          failedIds.add(message.id)
          unresolved.add(message.id)
          if (run) {
            done.push(run)
            run = undefined
          }
        }
        remember()
        if (batch.stopped) break pages
      } else run = run ? joined(run, point(key, message.id)) : point(key, message.id)
    }
    remember()
    if (!page.hasMore) {
      complete = true
      break
    }
    const oldest = newestFirst.at(-1)
    if (pagesByTime && oldest) {
      // A page of nothing new means one moment holds more than a page: step past it rather than loop.
      if (fresh > 0) backTo(oldest.key + 1)
      else backTo(Math.min(beforeMs - 1, oldest.key))
    } else before = oldest?.message.id
    note(`${saved} files so far, back to message ${oldest?.message.id}`)
    await sleep(pauseMs, undefined, { signal: stop }).catch(() => {})
  }
  remember()
  return {
    chat: chatId ?? null,
    saved,
    existing,
    complete: complete && batch.failed === 0,
    batch: batch.result(),
    ...(stop.aborted ? { stopped: true } : {}),
  }
}
