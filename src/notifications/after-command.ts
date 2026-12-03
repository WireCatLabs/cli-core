import { existsSync } from "node:fs"
import { deliver, parseRoute } from "../background/deliver.js"
import { findProgram, notify, reasonOf } from "../background/schedules.js"
import { type ServerSystem, thisMachine } from "../background/system.js"
import { type AppIdentity, readOnlyLockOf } from "../ports/app.js"
import { agentOf, viaOf } from "../runs/run-context.js"
import type { CacheDatabase } from "../store/driver.js"
import { openCache } from "../store/open.js"
import { storePath } from "../store/path.js"
import { notificationRulesOver, notificationsStoreOver } from "../store/sqlite/notifications.js"
import type { StoreContext } from "../store/sqlite/open.js"
import { ownerLanguages } from "../store/sqlite/owner-languages.js"
import { systemEventsStoreOver } from "../store/sqlite/system-events.js"
import { write } from "../store/sqlite/transaction.js"
import { notifyEvents, type Senders, type SendReport, type Store, sendDue } from "./engine.js"

/** The newest event seq the rules have seen; a store's first look starts at its head, so old events stay quiet. */
export const CURSOR_SETTING = "notifications_cursor"

const tableIn = (database: CacheDatabase, name: string) =>
  Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))

/** The parts of the store the engine reads, over a connection opened without migrating it. */
export const storeOverDatabase = (database: CacheDatabase, now: () => number): Store => {
  const context = { database, now } as unknown as StoreContext
  return {
    notifications: notificationsStoreOver(context),
    notificationRules: notificationRulesOver(context),
    systemEvents: systemEventsStoreOver(context),
  }
}

/** Turns the events written since the last look into notifications, once, inside one write. */
export const takeNewEvents = async (database: CacheDatabase, store: Store, now: number, language: string) => {
  const head = (await store.systemEvents.position()).head
  const cursorRow = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(CURSOR_SETTING)
  const cursor = cursorRow ? Number(cursorRow.value) : undefined
  if (cursor === head) return 0
  // A cursor past the head is a replaced store: its events are new to the rules, and none is old enough to skip.
  const from = cursor === undefined ? head : cursor > head ? 0 : cursor
  const events =
    from === head ? [] : (await store.systemEvents.list({ since: from, limit: 1000, allowTruncated: true })).items
  return write(database, () => {
    const made = notifyEvents(store, events, { now, language })
    database
      .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
      .run(CURSOR_SETTING, String(events.at(-1)?.seq ?? head), now)
    return made.length
  })
}

export interface AfterCommandOptions {
  app: AppIdentity
  env: NodeJS.ProcessEnv
  now?: () => number
  system?: ServerSystem
  /** Replaces the senders, for a test: nothing then reaches this computer's notices or another program. */
  senders?: Senders
}

/** Who may send what: this computer's notice always; a route that leaves it only from the owner's own command. */
export const sendersFor = ({ app, env, system = thisMachine() }: AfterCommandOptions): Senders => {
  const leaves = !agentOf(env) && !readOnlyLockOf(app, env)
  return {
    // WireCat Desktop shows its own notice for what it runs, so a notice here would come twice.
    os: async (title, body) => (viaOf(env) === "desktop" ? true : notify(system, env, title, body)),
    ...(leaves
      ? {
          outbound: async (route, title, body) => {
            parseRoute(route)
            const [one] = await deliver(
              system,
              env,
              [route],
              { title, line: body },
              {
                find: (name, on) => findProgram(name, on, system.platform),
                errorOf: reasonOf,
              },
            )
            return one?.ok ? { ok: true } : { ok: false, error: one?.reason ?? "delivery.failed" }
          },
        }
      : {}),
  }
}

/**
 * After a command, in the process the owner or an agent started (NEED-11 A): new events become notifications by the
 * rules, and what is due is sent, a few at a time. It never fails the command, and a store without the tables, an
 * older build's, is left alone: no store is opened to tell anyone anything.
 */
export const notifyAfterCommand = async (options: AfterCommandOptions): Promise<SendReport | undefined> => {
  const path = storePath(options.env)
  if (!existsSync(path)) return undefined
  const now = options.now ?? Date.now
  let database: CacheDatabase | undefined
  try {
    database = await openCache(path)
    if (!tableIn(database, "notifications") || !tableIn(database, "system_events")) return undefined
    const store = storeOverDatabase(database, now)
    const language = ownerLanguages(database)[0] ?? "en"
    await takeNewEvents(database, store, now(), language)
    return await sendDue(store, options.senders ?? sendersFor(options), { now: now(), language, max: 5 })
  } catch {
    return undefined
  } finally {
    database?.close()
  }
}
