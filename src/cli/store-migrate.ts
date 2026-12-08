import { annotate } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import type { AppIdentity } from "../ports/app.js"
import { destroysLocalData } from "./effects.js"
import { migrateCommand } from "./messenger/store-maintenance-command.js"
import { sharedStoreCommand } from "./store-info.js"
import { upkeepCommand } from "./upkeep.js"

/**
 * Every search hint names `<cli> store migrate`, so a CLI that mounts no migrate of its own gets cli-core's: in its
 * `store` group, or in a new one beside `store info` and `store recover`.
 */
export const addStoreMigrate = upkeepCommand((program: Command, app: AppIdentity): void => {
  let store = program.commands.find((command) => command.name() === "store")
  if (!store) {
    store = sharedStoreCommand(app)
    const info = store.commands.find((command) => command.name() === "info")
    if (info) annotate(info, { examples: [`${app.command} store info`] })
    program.addCommand(store)
  }
  if (store.commands.some((command) => command.name() === "migrate")) return
  store.addCommand(annotate(destroysLocalData(migrateCommand({ app })), { examples: [`${app.command} store migrate`] }))
})
