import { existsSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import type { AppIdentity } from "../../ports/app.js"
import { compactPlan, compactStore } from "../../store/compact.js"
import { storePath } from "../../store/path.js"
import { storeHolders } from "../../store/recover.js"
import { environmentOf, outputFor } from "../context.js"
import { destroysNothing, LOCAL_WRITE } from "../effects.js"
import { itemOf, renderAnswer, snakeKeys } from "../envelope.js"
import { servingProfiles } from "./serve-command.js"

/** Renaming tables, or the file, under a running `serve` would pull them from under its statements. */
export const refuseWhileServing = (command: Command, app: AppIdentity): void => {
  const serving = servingProfiles(app, environmentOf(command).env ?? process.env)
  if (serving.length > 0) {
    throw new CliError(
      "validation_error",
      `${app.command} serve is running for ${serving.join(", ")} — ${serving.map((profile) => `\`${app.command} ${profile} server stop\``).join(", ")} first`,
    )
  }
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`

/**
 * The command for `compactStore`. A running serve of this CLI is named first; the other CLIs' and any other process
 * holding the file are found by `compactStore` itself. Serve compacts on its own at night (`store_compact`).
 */
export const compactCommand = (app: AppIdentity): Command =>
  destroysNothing(annotate(new Command("compact"), { output: { entity: "store_compact" }, effects: LOCAL_WRITE }))
    .summary("give the store's free pages back to the disk and put its pages in order")
    .description(
      "copy the store into a new file without its free pages, with each table's pages together, check the copy and put " +
        "it in place; needs about the store's used size free beside it, and nothing else may have the store open. " +
        "Faster cold searches and a smaller file; loses nothing",
    )
    .option("--dry-run", "say how much it would give back and whether it fits, and change nothing")
    .option("--keep-copy", "keep the store as it was beside the new one, as <store>.pre-compact")
    .action(async function (this: Command) {
      const { renderer } = outputFor(this)
      const { dryRun, keepCopy: keep } = this.opts<{ dryRun?: boolean; keepCopy?: boolean }>()
      const env = environmentOf(this).env ?? process.env
      const path = storePath(env)
      const result = (value: unknown) => renderAnswer(this, outputFor(this), itemOf(snakeKeys(value)))
      if (!existsSync(path)) {
        result({ path, exists: false })
        renderer.note("no store yet — nothing to compact")
        return
      }
      if (dryRun) {
        const plan = await compactPlan(path)
        const holders = storeHolders(path)
        const serving = servingProfiles(app, env).length > 0
        result({
          exists: true,
          dryRun: true,
          ...plan,
          inUse: serving || (holders === undefined ? null : holders.length > 0),
        })
        return
      }
      refuseWhileServing(this, app)
      const done = await compactStore(path, {
        tool: app.command,
        keep: keep === true,
        waitMs: environmentOf(this).storeLockWaitMs,
        note: (text) => renderer.note(text),
      })
      result({ exists: true, dryRun: false, ...done })
      renderer.note(
        `${gib(done.bytesBefore)} → ${gib(done.bytesAfter)} in ${done.seconds} s` +
          (done.keptAt ? `; the store as it was is kept at ${done.keptAt}` : ""),
      )
    })
