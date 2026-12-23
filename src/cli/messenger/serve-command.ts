import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { holdLock, lockPath, markCurrent, releaseLock, takeLock } from "../../background/lock.js"
import { type ServerSystem, thisMachine } from "../../background/system.js"
import { parseDuration } from "../../domain/duration.js"
import type { Chat, Message, MessageEvent } from "../../domain/models.js"
import { failureKey } from "../../errors/failures.js"
import { capability, type MessengerAdapter } from "../../ports/messenger.js"
import { senderFacts } from "../../replies/dry-run.js"
import { replyRenderer } from "../../replies/rendering.js"
import { audienceWarnings, readReplies, repliesPathFor } from "../../replies/rules.js"
import { NO_RULES, type Replied, replyTo } from "../../replies/serve.js"
import { repliesStatePathFor } from "../../replies/state.js"
import type { Warn } from "../../runs/events.js"
import { levelFor } from "../../sends/permissions.js"
import { newSendId } from "../../sends/send-id.js"
import { FETCHING, heldUntil } from "../../services/archive.js"
import { onlineDeps } from "../../services/deps.js"
import { servicesFor } from "../../services/index.js"
import { patiently } from "../../services/patience.js"
import { remembered } from "../../services/remembered.js"
import { applyTaskRulesOnArrival, openRequestTask } from "../../services/task-rules.js"
import { storePath } from "../../store/path.js"
import { sharedConfigPath } from "../../store/shared-config.js"
import { emitQuietly, failureData, isExpiredSignIn, syncEvents } from "../../system-events/emit.js"
import { type BaseEnvironment, environmentOf } from "../context.js"
import { REMOTE_WRITE, writesOnlyUnderOwnKey } from "../effects.js"
import { itemOf, renderAnswer } from "../envelope.js"
import type { Settings } from "../settings.js"
import { recalledAccount } from "./accounts.js"
import { type Messenger, type MessengerContext, messengerContext } from "./context.js"
import { messengerEventStore } from "./event-store.js"
import { START_SYNC_PER_CHAT, startSync } from "./serve-catch-up.js"
import { compactSchedule } from "./serve-compact.js"
import { isLockedKeyring, keyringOutOfReach, keyringWait } from "./serve-keyring.js"
import { memberFetches } from "./serve-members.js"
import { noticeFor, recordDiagnostics, type ServeNotice } from "./serve-notice.js"
import { newerInstalled, outdatedReason, ownPackageRoot, watchOutdated } from "./serve-outdated.js"
import { serveRelay } from "./serve-relay.js"
import { stemFills } from "./serve-stems.js"
import { listenUntilStopped } from "./watch-command.js"

export { type Lock, lockPath, readLock, servingProfiles } from "../../background/lock.js"

const CURRENT_EVERY_MS = 60_000

/**
 * Keeps the store current: every new message, edit, deletion and reaction, and on start what arrived
 * while nothing listened. **One per profile**, held by a lock file; a lock whose process is gone is
 * taken over. Started by a person, a service unit or `server start` — never by itself.
 */
export const serveCommand = (messenger: Messenger): Command => {
  const command = writesOnlyUnderOwnKey(
    annotate(new Command("serve"), {
      output: { entity: "serve_summary" },
      effects: REMOTE_WRITE,
      lifetime: "persistent",
      examples: [`${messenger.app.command} personal serve`],
    }),
  ).description("keep the local store current until stopped — what a systemd or launchd unit runs")

  command.action(async function (this: Command) {
    const relay =
      messenger.connection === "exclusive" && process.platform !== "win32" ? serveRelay(this, messenger) : undefined
    const context = recordDiagnostics(messengerContext(this, relay?.messenger ?? messenger), messenger.app)
    const warn = noticeFor(context, messenger.app)
    const note = noticeFor(context, messenger.app, "info")
    if (context.settings.offline) throw new CliError("validation_error", "serve listens live; --offline cannot")
    const path = lockPath(messenger.app, context.profile, context.env)
    const startedAt = new Date().toISOString()
    const { version } = messenger.app
    const held = takeLock(path, { pid: process.pid, startedAt, version })
    if (held) {
      throw new CliError(
        "validation_error",
        `${messenger.app.command} serve is already running for profile ${context.profile} (PID ${held.pid}, since ${held.startedAt})`,
      )
    }
    const eventStore = messengerEventStore(this, relay?.messenger ?? messenger, context)
    const where = { tool: messenger.app.command, profile: context.profile }
    let announced: Promise<void> | undefined
    let relaying: Promise<void> | undefined
    let current: NodeJS.Timeout | undefined
    // A stamp that cannot be written must not end serve: the store is still kept.
    const stamp = () => {
      try {
        markCurrent(path)
      } catch {}
    }
    // `server start` answers on this, not on the lock alone: a lock is written before the connection opens.
    const onReady = () => {
      const listening = { pid: process.pid, startedAt, version, listeningAt: new Date().toISOString() }
      announced ??= emitQuietly(eventStore, { ...where, type: "server.started", data: { version } })
      holdLock(path, listening)
      keyring.connected()
      stamp()
      current ??= setInterval(stamp, CURRENT_EVERY_MS).unref()
      note({
        code: "listening",
        text: `listening for profile ${context.profile}, catching up on what arrived while it was down`,
      })
      if (!relay || relaying) return
      relaying = relay
        .open(path, context.profile)
        .then((address) => {
          if (address) holdLock(path, { ...listening, relay: address })
        })
        .catch((error) => {
          const errorCode = failureKey(error)
          warn({ code: "relay_failed", errorCode, text: `commands cannot run through this serve: ${errorCode}` })
        })
    }

    const counts: Record<string, number> = {}
    const rules = replying(context, messenger, Date.parse(startedAt), () =>
      messenger.resolveSettings(this.optsWithGlobals(), { env: context.env }),
    )
    const tasks = tasking(context, warn)
    const {
      handled,
      startSyncDelayMs,
      outdated: outdatedHook,
      compact: compactHook,
      keyringBackoff,
    } = environmentOf(this)
    const count = (event: MessageEvent) => {
      counts[event.event] = (counts[event.event] ?? 0) + 1
      if (event.event === "message") {
        rules.arrived(event.message)
        tasks.arrived(event.message)
      }
      relay?.arrived(event)
      if (handled) void Promise.all([rules.settled(), tasks.settled()]).then(() => handled(event))
    }
    let connection: MessengerAdapter | undefined
    // Made again for each listening: a compact stops them with the store closed, and a stopped one does not restart.
    const newMembers = () =>
      memberFetches({
        withStore: (work) => context.withStore(work, { name: "serve members" }),
        fetch: (store, account, chatId) =>
          servicesFor({
            ...onlineDeps(messenger, connection as MessengerAdapter, context.guard, {
              profile: context.profile,
              env: context.env,
            }),
            store: async () => store,
            account: async () => account,
          }).chats.fetchMembers(chatId, {}),
        warn,
      })
    let members = newMembers()
    const fetching = messenger.fetching ?? FETCHING
    // Made again after a compact, anchored where that listening began: what arrived during the compact is fetched too.
    const newCatchingUp = (from: string) =>
      startSync({
        chats: async (stop) => {
          const list = capability(connection as MessengerAdapter, "chats", "list its chats")
          const all: Chat[] = []
          for (let offset = 0; ; ) {
            const page = await patiently(() => list({ offset, limit: 100 }), context.renderer.note, stop)
            for (const chat of page.items) all.push(chat)
            offset += page.items.length
            if (!page.hasMore || page.items.length === 0) return all
          }
        },
        held: (chatId, floorMs) =>
          context.withStore(
            async (store, account) => {
              // What this serve stored itself does not make an empty store a filled one.
              const [before] = await store.messages.messagesWindow(account, chatId, {
                at: from,
                before: 1,
                after: 0,
              })
              return {
                any: before !== undefined,
                until: await heldUntil(store, account, chatId, floorMs, fetching),
              }
            },
            { name: "serve catch-up" },
          ),
        fetch: (chatId, sinceMs, stop) =>
          context.withStore(
            async (store, account) => {
              const read = await servicesFor({
                ...onlineDeps(messenger, connection as MessengerAdapter, context.guard, {
                  profile: context.profile,
                  env: context.env,
                }),
                store: async () => store,
                account: async () => account,
              }).archive.fetch(chatId, {
                limit: START_SYNC_PER_CHAT,
                pageSize: fetching.page,
                pauseMs: parseDuration(fetching.pause, "pause"),
                sinceMs,
                catchUp: false,
                note: context.renderer.note,
                stop,
                onPage: () => {},
              })
              const whole = read.complete || read.reachedSince || read.limited !== undefined
              return {
                fetched: read.fetched,
                cut: !(whole || read.stopped || read.issue),
                // The stop can come right after the last page: that chat was read back all the same.
                ...(read.stopped && !whole ? { stopped: true } : {}),
                ...(read.issue ? { errorCode: read.issue.code } : {}),
              }
            },
            { name: "serve catch-up" },
          ),
        note,
        warn,
        events: syncEvents(eventStore, { ...where, what: "serve-catch-up" }),
        ...(startSyncDelayMs === undefined ? {} : { delayMs: startSyncDelayMs }),
      })
    let catchingUp = newCatchingUp(startedAt)
    let firstCatchUp = catchingUp
    const newStems = () =>
      stemFills({
        withStore: (work) => context.withStore((store) => work(store), { name: "serve stems" }),
        warn,
      })
    let stems = newStems()
    const done = { members: { fetched: 0, failed: 0 }, stems: { stemmed: 0, indexed: 0 } }
    const endRound = async () => {
      await members.stop()
      await stems.stop()
      done.members.fetched += members.summary().fetched
      done.members.failed += members.summary().failed
      done.stems.stemmed += stems.summary().stemmed
      done.stems.indexed += stems.summary().indexed
    }
    let listening = new AbortController()
    // Ends a wait for the keyring at once: a stop or a newer install must not wait out the pause.
    const resting = new AbortController()
    let outdated: string | undefined
    const compacting = compactSchedule({
      store: storePath(context.env),
      configFile: sharedConfigPath(storePath(context.env), context.env),
      tool: messenger.app.command,
      stop: () => listening.abort(),
      note,
      warn,
      ...(compactHook?.everyMs === undefined ? {} : { everyMs: compactHook.everyMs }),
      ...(compactHook?.now === undefined ? {} : { now: compactHook.now }),
      ...(compactHook?.idle === undefined ? {} : { idle: compactHook.idle }),
    })
    const packageRoot = outdatedHook?.packageRoot ?? ownPackageRoot(version)
    const { argv, system, tty } = environmentOf<BaseEnvironment & { system?: ServerSystem }>(this)
    // `server start` with no unit marks what it starts; a unit's restart is systemd's.
    const inBackground = context.env[`${messenger.app.envPrefix}_SERVER`] === context.profile
    const atTerminal = tty ?? process.stdout.isTTY === true
    const watch = watchOutdated({
      check: async () =>
        compacting.running()
          ? undefined
          : outdatedReason({
              command: messenger.app.command,
              running: version,
              storePath: storePath(context.env),
              packageRoot,
              restarts: inBackground || !atTerminal,
            }),
      onOutdated: (reason) => {
        outdated = reason
        listening.abort()
        resting.abort()
      },
      ...(outdatedHook?.everyMs === undefined ? {} : { everyMs: outdatedHook.everyMs }),
    })
    let stoppedBy: unknown
    const signal = environmentOf(this).signal
    // A signal while listening ends only that phase, which a compact also ends: this tells the two apart.
    let stopAsked = false
    const asked = () => {
      stopAsked = true
      resting.abort()
    }
    const stopping = () => stopAsked || outdated !== undefined || signal?.aborted === true
    signal?.addEventListener("abort", asked, { once: true })
    const keyring = keyringWait({
      warn,
      note,
      stop: resting.signal,
      onWaiting: (waiting) => holdLock(path, { pid: process.pid, startedAt, version, waiting }),
      ...(keyringBackoff ? { backoff: keyringBackoff } : {}),
    })
    let everConnected = false
    let roundFrom = startedAt
    process.on("SIGINT", asked)
    process.on("SIGTERM", asked)
    try {
      compacting.start()
      for (;;) {
        let locked = false
        let lockedBy: unknown
        try {
          await listenUntilStopped(this, context, relay?.messenger ?? messenger, count, {
            stop: listening,
            catchUp: true,
            onReady,
            // One failed run per waiting period, not one for each look (288 a day at the 5-minute cap).
            keepsFailure: (error) => !(isLockedKeyring(error) && keyring.waiting()),
            connected: (open) => {
              everConnected = true
              connection = open
              rules.connected(open)
              members.start()
              stems.start()
              if (messenger.history !== "store" && typeof open.chats === "function") catchingUp.start()
            },
          })
        } catch (error) {
          // Any other failure ends serve as before: a revoked login or a bad session is not fixed by waiting.
          if (!isLockedKeyring(error)) throw error
          // Started with no session bus, an unlock never helps: say so and end, rather than wait for one. Only at the
          // start: a bus folder gone later (a logout with no linger) comes back at the next login, so that one waits.
          const outOfReach =
            everConnected || keyring.waiting() ? undefined : keyringOutOfReach(messenger.app.command, context.env)
          if (outOfReach) throw outOfReach
          lockedBy = error
          locked = true
        } finally {
          await endRound()
        }
        if (locked) {
          await catchingUp.stop()
          // Lost after it had listened: no client runs through a serve that cannot connect, and the store is not current.
          await relaying
          await relay?.close()
          relaying = undefined
          if (current) {
            clearInterval(current)
            current = undefined
          }
          if (stopping() || !(await keyring.wait(lockedBy)) || stopping()) break
          listening = new AbortController()
          members = newMembers()
          stems = newStems()
          catchingUp = newCatchingUp(roundFrom)
          if (!everConnected) firstCatchUp = catchingUp
          continue
        }
        if (!compacting.requested() || stopping()) break
        // Every connection this process has to the store is closed before the file is swapped, and the relay, which
        // runs clients' commands in this process, is closed until serve listens again: a client then runs on its own.
        await relaying
        await relay?.close()
        relaying = undefined
        holdLock(path, { pid: process.pid, startedAt, version })
        await rules.settled()
        await tasks.settled()
        await catchingUp.stop()
        roundFrom = new Date().toISOString()
        await compacting.run()
        if (stopping()) break
        listening = new AbortController()
        members = newMembers()
        stems = newStems()
        catchingUp = newCatchingUp(roundFrom)
      }
    } catch (error) {
      stoppedBy = error
      throw error
    } finally {
      process.off("SIGINT", asked)
      process.off("SIGTERM", asked)
      signal?.removeEventListener("abort", asked)
      compacting.stop()
      if (current) {
        clearInterval(current)
        stamp()
      }
      watch.stop()
      await relaying
      await relay?.close()
      rules.stop()
      await catchingUp.stop()
      await members.stop()
      await stems.stop()
      await rules.settled()
      await tasks.settled()
      if (announced) {
        await announced
        const code =
          stoppedBy !== undefined ? failureData(stoppedBy).code : outdated !== undefined ? "serve.outdated" : undefined
        await emitQuietly(eventStore, {
          ...where,
          type: "server.stopped",
          data: { version, ms: Date.now() - Date.parse(startedAt), ...(code ? { code } : {}) },
        })
      }
      if (isExpiredSignIn(stoppedBy))
        await emitQuietly(eventStore, { ...where, type: "auth.expired", data: failureData(stoppedBy) })
      releaseLock(path)
    }
    // Not 0: the unit restarts only a serve that failed, and the restart is what loads the installed build.
    if (outdated !== undefined) {
      if (inBackground && !stopAsked && newerInstalled(version, packageRoot))
        (system ?? thisMachine(context.env.HOME)).spawn(
          [...(argv ?? ["serve"])],
          context.env,
          path.replace(/\.lock$/, ".log"),
        )
      throw new CliError("configuration_error", outdated, { reason: "serve.outdated" })
    }
    // `kept` and the reply counts are keyed by event names and rule ids, never camelCased.
    renderAnswer(
      this,
      context,
      itemOf({
        profile: context.profile,
        started_at: startedAt,
        stopped_at: new Date().toISOString(),
        kept: counts,
        ...rules.summary(),
        ...(done.members.fetched + done.members.failed > 0 ? { members: done.members } : {}),
        ...(done.stems.stemmed + done.stems.indexed > 0 ? { stems: done.stems } : {}),
        ...(firstCatchUp.summary() ? { caught_up: firstCatchUp.summary() } : {}),
        ...tasks.summary(),
      }),
    )
  })

  return command
}

/**
 * The reply rules, one message at a time in the order they came: two at once would both read the
 * limits before either counted its reply.
 */
const NO_REPLIES = {
  connected: (_open: MessengerAdapter) => {},
  arrived: (_message: Message) => {},
  settled: () => Promise.resolve(),
  stop: () => {},
  summary: () => ({}),
}

const replying = (context: MessengerContext, messenger: Messenger, since: number, reload: () => Settings) => {
  if (messenger.autoReplies === false) return NO_REPLIES
  const controller = new AbortController()
  const { app, provider } = messenger
  const { profile, env, settings, renderer } = context
  let connection: MessengerAdapter | undefined
  let queue = Promise.resolve()
  const sent: Record<string, number> = {}
  const skipped: Record<string, number> = {}
  const tasks: Record<string, number> = {}
  const chatOf = remembered(async (chat: string) => {
    const { id, kind, title } = await (connection as MessengerAdapter).resolve(chat)
    return { id, kind, title }
  })
  const owner = recalledAccount(app, provider, profile, env)?.account ?? null
  // A file that does not read is said on each message instead; it must not stop serve.
  try {
    const { rules, audience } = readReplies(repliesPathFor(app, profile, env), provider)
    const warn: Warn = renderer.warn
    if (rules.length > 0) for (const { text, warning } of audienceWarnings(audience)) warn(text, warning)
  } catch {}

  const handle = async (message: Message) => {
    if (connection === undefined || controller.signal.aborted) return
    const open = connection
    // serve runs for days: `config set permissions.replies.send deny` must stop the next reply, as it stops the next
    // MCP call. The send guard reads the same settings.
    const current = reload()
    settings.permissions = current.permissions
    settings.permissionSources = current.permissionSources
    const answer: Replied = await replyTo(
      {
        rulesPath: repliesPathFor(app, profile, env),
        statePath: repliesStatePathFor(app, profile, env),
        provider,
        owner: { id: owner },
        since,
        allowed: () => levelFor(settings.permissions ?? {}, "replies.send").level === "allow",
        chatOf,
        senderOf: (person) =>
          context.withStore(
            async (store, account) => {
              const { isContact, botOf } = await senderFacts(store, account)
              return { isBot: (await botOf(person)) === true, isContact: isContact(person) }
            },
            { name: "serve replies" },
          ),
        send: (reply) =>
          servicesFor(onlineDeps(messenger, open, context.guard, { profile, env })).messages.send({
            chat: reply.chat,
            text: reply.text,
            sendId: reply.sendId,
            key: "replies.send",
            origin: reply.origin,
            ...(reply.replyTo === undefined ? {} : { replyTo: reply.replyTo }),
          }),
        newSendId: () => open.newSendId?.() ?? newSendId(),
        render: replyRenderer(app, profile, () => messenger.resolveSettings({ profile }, { env }), env, renderer.warn, {
          ai: true,
          signal: controller.signal,
          keyring: context.keyring,
        }),
        openTask: (arrived) =>
          context.withStore((store, account) => openRequestTask(store, account, arrived), { name: "serve replies" }),
      },
      message,
    )
    if (answer.task !== undefined) tasks[answer.task] = (tasks[answer.task] ?? 0) + 1
    if ("sent" in answer) sent[answer.sent] = (sent[answer.sent] ?? 0) + 1
    else if (answer.skip !== NO_RULES) skipped[answer.skip] = (skipped[answer.skip] ?? 0) + 1
  }

  return {
    connected: (open: MessengerAdapter) => {
      connection = open
    },
    arrived: (message: Message) => {
      if (message.outgoing !== false) return
      queue = queue.then(() =>
        handle(message).catch((error) => {
          const errorCode = failureKey(error)
          noticeFor(context, app)({ code: "reply_rule_failed", errorCode, text: `a reply rule failed: ${errorCode}` })
        }),
      )
    },
    settled: () => queue,
    stop: () => controller.abort(),
    summary: () =>
      Object.keys(sent).length + Object.keys(skipped).length + Object.keys(tasks).length === 0
        ? {}
        : { replies: { sent, skipped, ...(Object.keys(tasks).length === 0 ? {} : { tasks }) } },
  }
}

/** The task rules over each message as it arrives, the owner's too — an answer closes a task. In order, one at a time. */
const tasking = (context: MessengerContext, warn: (notice: ServeNotice) => void) => {
  let queue = Promise.resolve()
  const total = { added: 0, closed: 0, review: 0 }
  return {
    arrived: (message: Message) => {
      queue = queue.then(() =>
        context
          .withStore((store, account) => applyTaskRulesOnArrival(store, account, message), { name: "serve tasks" })
          .then(({ added, closed, review }) => {
            total.added += added
            total.closed += closed
            total.review += review
          })
          .catch((error) => {
            const errorCode = failureKey(error)
            warn({ code: "task_rule_failed", errorCode, text: `a task rule failed: ${errorCode}` })
          }),
      )
    },
    settled: () => queue,
    summary: () => (total.added + total.closed === 0 ? {} : { tasks: total }),
  }
}
