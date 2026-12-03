import { existsSync } from "node:fs"
import type { Command } from "commander"
import { outsideRun } from "../../runs/scope.js"
import { storePath } from "../../store/path.js"
import { openStore } from "../../store/store.js"
import { storeIfHeld, type WithEventStore } from "../../system-events/emit.js"
import { recalledAccount } from "./accounts.js"
import type { Messenger, MessengerContext } from "./context.js"

/**
 * The shared store's file, with the profile's account once a sign-in recorded it. A sync creates the store anyway, so
 * before the first one its event creates it (`create`) rather than going unwritten.
 */
export const messengerEventStore =
  (command: Command, messenger: Messenger, context: MessengerContext, { create = false } = {}): WithEventStore =>
  async (work) => {
    const { app, provider } = messenger
    if (create && !existsSync(storePath(context.env)))
      await outsideRun(async () =>
        (await openStore({ env: context.env, command: app.command, version: app.version })).close(),
      )
    return storeIfHeld(
      context.env,
      () => messenger.accountOf?.(command) ?? recalledAccount(app, provider, context.profile, context.env),
    )(work)
  }
