import { metaOf } from "@wirecat/cli-base/commands"
import { writes } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import { onBuilt } from "./built-commands.js"
import { outputFor } from "./context.js"
import { changesAuthority } from "./effects.js"
import { itemOf, renderAnswer, snakeKeys } from "./envelope.js"
import { previewBody } from "./preview.js"
import { withPlan } from "./preview-plan.js"
import { shareShadowedOptions } from "./shadowed-options.js"

/**
 * `run` previews a `--dry-run` before any action; a CLI with its own program may let a command through to its
 * action, as drive does for `upgrade`. This keeps a shared command that writes from writing there. Under `run`
 * its root hook throws first, so this never fires and the preview stays `run`'s.
 */
const previewWrites = (messenger: boolean) => (hooked: Command, action: Command) => {
  // Each command carries its own hook, so one a CLI moves under its own group keeps it.
  if (hooked !== action) return
  // `run` hands a global flag to the command's own option of that name; another host's program does not.
  shareShadowedOptions(action)
  if (action.optsWithGlobals<{ dryRun?: boolean }>().dryRun !== true) return
  if (action.options.some((option) => option.long === "--dry-run")) return
  if (!writes(metaOf(action).effects) && !changesAuthority(action)) return
  // Commander reads the handler after the hooks, so swapping it here stops the write; each run builds its program anew.
  action.action(async function (this: Command) {
    const preview = await withPlan(this, previewBody(this, undefined, messenger))
    renderAnswer(this, outputFor(this), itemOf(snakeKeys(preview)))
  })
}

type Identity = { command: string; messenger?: boolean }
const isIdentity = (value: unknown): value is Identity =>
  typeof value === "object" && value !== null && typeof (value as { command?: unknown }).command === "string"

/** Factories take the tool's identity, or a messenger or bot that carries it. */
const identityIn = (args: readonly unknown[]): Identity | undefined => {
  for (const arg of args) {
    if (isIdentity(arg)) return arg
    const app = (arg as { app?: unknown } | null)?.app
    if (isIdentity(app)) return app
  }
  return undefined
}

/** Wraps a shared command's factory so every command it builds or adds honours a global `--dry-run`. */
export const honoursDryRun = <A extends unknown[], R>(factory: (...args: A) => R) =>
  onBuilt(
    factory,
    (command, args) => {
      command.hook("preAction", previewWrites(identityIn(args)?.messenger !== false))
    },
    // A factory that returns the program it was given has every command of it honour the flag, as it always did.
    { returned: true },
  )
