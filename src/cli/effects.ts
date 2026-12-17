import {
  annotate,
  annotateOption,
  type CommandInfo,
  metaOf,
  optionMetaOf,
  stepTargets,
} from "@wirecat/cli-base/commands"
import type { Effects, StepInput } from "@wirecat/cli-base/standards"
import { type Command, InvalidArgumentError, Option } from "commander"
import { type AppIdentity, readOnlyLockOf, readOnlyRefusal } from "../ports/app.js"
import { keyForCommand } from "../sends/permissions.js"
import { environmentOf } from "./context.js"
import { detachedGroup, isUnbuilt } from "./lazy-command.js"

/** Reads the messenger; a page it keeps on the way is incidental. */
export const REMOTE_READ: Effects = { remote: "read", local: "read" }
/** Reads the messenger to keep what it read on this machine: a sync, a download, a refresh of the store. */
export const FETCH: Effects = { remote: "read", local: "write" }
/** Changes something on the service; a guarded write also records itself here. */
export const REMOTE_WRITE: Effects = { remote: "write", local: "write" }
export const LOCAL_READ: Effects = { remote: "none", local: "read" }
export const LOCAL_WRITE: Effects = { remote: "none", local: "write" }
export const NO_EFFECTS: Effects = { remote: "none", local: "none" }

const AUTHORITY = new WeakMap<Command, string | undefined>()

/**
 * Marks a local write that changes what a later run may do: a schedule, a setting, the recipient list, an
 * auto-reply, an agent's setup. `<PREFIX>_READ_ONLY` refuses it, or an agent under the lock could hand an
 * unlocked run the send it may not make itself. For the same reason an MCP server permits execution only where the
 * profile allows `mcp.authority`, which is off until the owner turns it on.
 * `unless` names a flag that makes the run only look (`upgrade --check`), which the lock lets through.
 */
export const grantsAuthority = <T extends Command>(command: T, { unless }: { unless?: string } = {}): T => {
  AUTHORITY.set(command, unless)
  return command
}

export const changesAuthority = (command: Command): boolean => AUTHORITY.has(command)

const WITHIN_LIMITS = new WeakSet<Command>()

/**
 * `grantsAuthority` for a local setting that cannot lift the profile's own limits, so a `readonly` level lets it run
 * (`changesSource`): a chat's moderation rules, which `chats moderate` acts on only under its own permission (owner,
 * 2026-12-08). The read-only lock and an agent's `mcp.authority` still judge it as any authority change.
 */
export const grantsAuthorityWithinLimits = <T extends Command>(command: T): T => {
  WITHIN_LIMITS.add(command)
  return grantsAuthority(command)
}

/** `changesAuthority` by command path under `root`, as an MCP catalogue asks it; an unknown path is not one. */
export const changesAuthorityAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    return at !== undefined && changesAuthority(at)
  }

/** @experimental */
export const changesAuthorityNow = (command: Command): boolean => {
  if (!AUTHORITY.has(command)) return false
  const unless = AUTHORITY.get(command)
  return unless === undefined || command.opts()[unless] !== true
}

const LOGIN = new WeakSet<Command>()

/**
 * Marks a command that links or unlinks the account — `session start`, `session end`, a setup that logs in. It never
 * runs through serve's relay, where it would log serve's own connection in or out, and `<PREFIX>_READ_ONLY` refuses
 * it before it connects.
 */
export const logsInOrOut = <T extends Command>(command: T): T => {
  LOGIN.add(command)
  return command
}

/** @experimental */
export const isLogin = (command: Command): boolean => LOGIN.has(command)

const KEPT_UNDER_LOCK = new WeakSet<Command>()

/**
 * Marks a local write `<PREFIX>_READ_ONLY` lets through, because it deletes or overwrites nothing that cannot be got
 * back: what the store rebuilds from its messages (vectors, a backfill job, the mention index), a new file (a backup,
 * a chart, a report), or the task bookkeeping a scheduled agent does, which only adds, is undone by its pair
 * (merge/unmerge, claim/release) or keeps the old value in the task's history; under the lock a close only suggests.
 * @experimental
 */
export const destroysNothing = <T extends Command>(command: T): T => {
  KEPT_UNDER_LOCK.add(command)
  return command
}

/**
 * The `propose` tier, a closed list: the only commands `<PREFIX>_READ_ONLY` lets stage something for the owner. Each
 * appends a proposal the owner decides or moves its caller's own processing mark, and nothing else. A command must
 * be marked `proposesOnly` **and** end with one of these paths; adding a path widens what a read-only agent can
 * write, so it needs its own review.
 * @experimental
 */
export const PROPOSE_COMMANDS = [
  "messages acknowledge",
  "mail findings add",
  "projects actions add",
  "meetings actions add",
  // The answer of a step a rule leaves to the owner's agent, which a read-only scheduled agent writes.
  "recordings update",
] as const

const PROPOSES = new WeakSet<Command>()

/**
 * Marks a command of the `propose` tier; the lock lets it through only when its path is in `PROPOSE_COMMANDS`.
 * @experimental
 */
export const proposesOnly = <T extends Command>(command: T): T => {
  PROPOSES.add(command)
  return command
}

/** @experimental */
export const isProposal = (command: Command): boolean => {
  if (!PROPOSES.has(command)) return false
  const path = pathOf(command).join(" ")
  return PROPOSE_COMMANDS.some((listed) => path === listed || path.endsWith(` ${listed}`))
}

/**
 * The authority changes `<PREFIX>_READ_ONLY` lets through, a closed list: `mail rules add`, which the owner lets the
 * scheduled mail triage run. Such a command is marked `narrowsUnderLock` **and** has one of these paths, and under the
 * lock it narrows itself: it only adds what the owner can list and remove, and replaces nothing. Adding a path widens
 * what a read-only agent decides for later runs, so it needs its own review.
 * @experimental
 */
export const LOCKED_AUTHORITY_COMMANDS = ["rules add"] as const

const NARROWS = new WeakSet<Command>()

/**
 * Marks an authority change that checks the lock itself; the lock lets it through only when its path is listed.
 * @experimental
 */
export const narrowsUnderLock = <T extends Command>(command: T): T => {
  NARROWS.add(command)
  return command
}

/** @experimental */
export const admittedUnderLock = (command: Command): boolean => {
  if (!NARROWS.has(command)) return false
  const path = pathOf(command).join(" ")
  return LOCKED_AUTHORITY_COMMANDS.some((listed) => path === listed || path.endsWith(` ${listed}`))
}

const STORE_WRITES = new WeakSet<Command>()

/** A local edit remains an edit even when it first fetches metadata from the messenger. */
export const changesStore = <T extends Command>(command: T): T => {
  STORE_WRITES.add(command)
  return command
}

const OWNER_FILES = new WeakSet<Command>()

/**
 * Marks a command that writes the owner's files outside the store through a folder it does not take as an option, a
 * saved job's folder say: it is not a fetch (`fetchesOnly`), though a `readonly` level lets it run (`changesSource`).
 */
export const writesOwnerFiles = <T extends Command>(command: T): T => {
  OWNER_FILES.add(command)
  return command
}

/** A download or a folder to write into: files outside the store, which the owner places, not an agent. */
const savesFiles = (command: Command): boolean =>
  OWNER_FILES.has(command) ||
  command.name() === "download" ||
  [...command.options.map((option) => option.attributeName()), ...command.registeredArguments.map((one) => one.name())]
    .map((name) => name.toLowerCase())
    .some((name) => name === "dir" || name.endsWith("dir") || name === "output")

/**
 * Reads the provider and only keeps what it read in the owner's store — a sync, a list that refreshes it. A local
 * edit (`changesStore`), an authority change, a call to another service (`reachesOtherService`) and a command that
 * saves files (a download, a folder to write into, `writesOwnerFiles`) are not. What a `readonly` level and the MCP
 * read tool let through is wider: `changesSource`. A `processesElsewhereWhen` command counts as leaving here;
 * `fetchesOnlyAt` asks its setting.
 */
export const fetchesOnly = (command: Command): boolean => fetchesOnlyWith(command)

const fetchesOnlyWith = (command: Command, context?: ElsewhereContext): boolean => {
  const effects = metaOf(command).effects
  return (
    effects?.remote === "read" &&
    effects.local === "write" &&
    !STORE_WRITES.has(command) &&
    !changesAuthority(command) &&
    !leavesNow(command, context) &&
    !savesFiles(command)
  )
}

/**
 * `fetchesOnly` by command path under `root`, as an MCP catalogue asks it; an unknown path is not one.
 * @experimental
 */
export const fetchesOnlyAt =
  (root: Command, context?: () => ElsewhereContext) =>
  (path: readonly string[]): boolean => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    return at !== undefined && fetchesOnlyWith(at, ELSEWHERE_WHEN.has(at) ? context?.() : undefined)
  }

const FILE_OPTION = new WeakMap<Command, string>()

/**
 * Marks a command whose only local write is the file one owner-only option names (`events export --output`): its
 * effects stay a write, as WC-CMD-17 asks, but a run without the option only reads. An MCP tool never offers the
 * option, so it runs through `read`; `<PREFIX>_READ_ONLY` refuses only a run that gives it. `option` is the option's
 * attribute name, `output`.
 * @experimental
 */
export const writesFileOnlyWith = <T extends Command>(command: T, option: string): T => {
  const flag = command.options.find((one) => one.attributeName() === option)
  if (!flag || optionMetaOf(flag).mcp !== false)
    throw new Error(`${command.name()}: writesFileOnlyWith needs --${option} added first, as an owner-only option`)
  FILE_OPTION.set(command, option)
  return command
}

/**
 * `writesFileOnlyWith` for a command whose file is always a new one, its writer refusing a file that exists: then it
 * destroys nothing, and the read-only lock lets it through (`meetings export --output`).
 */
export const writesNewFileOnlyWith = <T extends Command>(command: T, option: string): T =>
  destroysNothing(writesFileOnlyWith(command, option))

/**
 * The option a command writes its one file through, as `writesFileOnlyWith` named it. Set, the command never writes
 * the store, so a CLI may open it read-only: `readsOverMcp` cannot say so, as it also covers local writes.
 */
export const fileOptionOf = (command: Command): string | undefined => FILE_OPTION.get(command)

const writesFileNow = (command: Command): boolean => {
  const option = FILE_OPTION.get(command)
  return option === undefined || command.opts()[option] !== undefined
}

const DESTROYS = new WeakMap<Command, string | undefined>()

/**
 * Marks a local write that deletes or replaces the owner's data as a whole: a store reset, clear, import, restore,
 * migration or decryption, the copies a repair kept. It changes only this computer, yet a `readonly` level and the
 * MCP read tool refuse it as they refuse a change on the service (`changesSource`). On a group it marks every command
 * under it.
 */
export const destroysLocalData = <T extends Command>(command: T): T => {
  DESTROYS.set(command, undefined)
  for (const child of command.commands) destroysLocalData(child)
  return command
}

/**
 * `destroysLocalData` only in a run given `flag` (`account remove --delete-data`). Only a command never offered over
 * MCP takes it, as a catalogue judges a command before any flag is given.
 */
export const destroysLocalDataWith = <T extends Command>(command: T, flag: string): T => {
  if (metaOf(command).mcp !== false)
    throw new Error(`${command.name()}: destroysLocalDataWith needs a command that is mcp: false`)
  DESTROYS.set(command, flag)
  return command
}

const destroysNow = (command: Command): boolean => {
  if (!DESTROYS.has(command)) return false
  const when = DESTROYS.get(command)
  return when === undefined || command.opts()[when] === true
}

const PROCESSING = new WeakSet<Command>()

/**
 * What `processesElsewhereWhen` is asked with: the run's environment and the profile's settings.
 * @experimental
 */
export interface ElsewhereContext {
  env: NodeJS.ProcessEnv
  /** The profile's entries and the shared defaults (`Settings.configured`). */
  configured: Readonly<Record<string, unknown>>
}

const ELSEWHERE_WHEN = new WeakMap<Command, (context: ElsewhereContext) => boolean>()

/**
 * `reachesOtherService` for a call that only has another service work on what it is sent and keeps the answer here:
 * a transcription, embeddings, a model's analysis, a model download. It writes nothing there anyone sees, so it is
 * not a change of the source (owner, 2026-12-08). A call to another service without this mark, a delivery to a CRM
 * say, stays a write. `processesElsewhereWhen` is for a command that leaves only by a setting.
 */
export const processesElsewhere = <T extends Command>(command: T): T => {
  PROCESSING.add(command)
  return reachesOtherService(command)
}

/**
 * `processesElsewhere` for a command that reaches the service only by a setting, a transcription whose engine is
 * local unless the owner picks a cloud one (`speechLeavesMachine`): `when` is asked per run, and false keeps it a
 * plain fetch (MCP lane, serve's relay, `fetchesOnlyAt`). Where no settings are at hand, and when `when` throws, it
 * counts as leaving. Its description leaves `reaches` out, which would wrongly say every run leaves. A remote write
 * may not take it: such a command changes the source either way. Annotate the effects first; the check reads them here.
 * @experimental
 */
export const processesElsewhereWhen = <T extends Command>(
  command: T,
  when: (context: ElsewhereContext) => boolean,
): T => {
  const effects = metaOf(command).effects
  if (effects === undefined || effects.remote === "write")
    throw new Error(
      `${command.name()}: processesElsewhereWhen is for a command whose effects, annotated first, only read its source`,
    )
  PROCESSING.add(command)
  ELSEWHERE_WHEN.set(command, when)
  OTHER_SERVICE.add(command)
  return command
}

const leavesNow = (command: Command, context?: ElsewhereContext): boolean => {
  if (!OTHER_SERVICE.has(command)) return false
  const when = ELSEWHERE_WHEN.get(command)
  if (!when || !context) return true
  try {
    return when(context)
  } catch {
    return true
  }
}

/**
 * Whether the command changes the source: the service the CLI works with, or another service it writes to. What
 * only changes the owner's computer is a read for a `readonly` level and the MCP read tool (owner, 2026-12-08,
 * replacing the rulings of 2026-10-27 and 2026-11-14): a sync, a download into a folder, an export, a transcription
 * or embeddings, even by a cloud model, and local metadata such as notes, tags, tasks and saved searches. Still a
 * change: a command without effects (fails closed), an authority change, which could lift the profile's own limits
 * (but not one marked `grantsAuthorityWithinLimits`), a local write that destroys or replaces the owner's data
 * (`destroysLocalData`), and a call to another service not marked `processesElsewhere`. Not `writes()`: a retry and the MCP queue still judge every local write.
 */
export const changesSource = (command: Command): boolean => {
  const effects = metaOf(command).effects
  if (!effects || destroysNow(command)) return true
  if (changesAuthority(command) && !WITHIN_LIMITS.has(command)) return true
  if (OTHER_SERVICE.has(command)) return !PROCESSING.has(command)
  return effects.remote === "write" && !WRITES_UNDER_OWN_KEY.has(command)
}

const WRITES_UNDER_OWN_KEY = new WeakSet<Command>()

/**
 * Marks a command whose only changes of the source are sends judged one by one under a key of their own, when they
 * happen: serve listens and keeps what arrives here, and an automatic reply is sent only while `replies.send` is
 * `allow`. A `readonly` level, the owner's write switch included, lets it run and still stops each send (owner,
 * 2026-12-17). Its effects still say it writes, so `deny` on its key and the read-only lock judge it as before.
 * @experimental
 */
export const writesOnlyUnderOwnKey = <T extends Command>(command: T): T => {
  WRITES_UNDER_OWN_KEY.add(command)
  return command
}

/** `changesSource` by command path under `root`; an unknown path does. */
export const changesSourceAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    return at === undefined || changesSource(at)
  }

/** What a `readonly` level lets run, as `commandAvailability` and the MCP catalogues ask it: not `changesSourceAt`. */
export const staysLocalAt = (root: Command) => {
  const changes = changesSourceAt(root)
  return (path: readonly string[]): boolean => !changes(path)
}

/**
 * What an MCP server runs through `read`: what does not change the source (`changesSource`) but a sign-in, and a
 * command whose only write is a file the tool cannot name (`writesFileOnlyWith`).
 */
export const readsOverMcp = (command: Command): boolean =>
  (!changesSource(command) && !LOGIN.has(command)) || FILE_OPTION.has(command)

/** `readsOverMcp` by command path under `root`, as an MCP catalogue asks it; an unknown path is not one. */
export const readsOverMcpAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    return at !== undefined && readsOverMcp(at)
  }

/**
 * What an MCP call may run beside (`callQueue`, `src/mcp/queue.ts`). `free` runs at once: it reads, from the store or
 * over the connection, whose requests the session takes in turns (`MessengerSession`). `writes`, `fetch` and `service`
 * each run one call at a time: sends keep their order, two syncs never fetch the same chat twice over, and a long
 * write to another service (a model, an embedding provider) never holds the messenger's sends back. `alone` waits until
 * no other call runs, and holds the rest until it ends: a `store` write may swap the file the others hold open, as
 * the command server knows (`runsAlone`), and a dry run holds the write lock across awaits (`rehearse`), so a write
 * beside it would block the thread for the whole `busy_timeout`.
 */
export type Lane = "free" | "writes" | "fetch" | "service" | "alone"

/**
 * The lane of one call, by the command's effects and the input it was given, never by a list of paths. What only
 * changes this computer is offered as a read (`changesSource`), so `writes` alone cannot tell a sync, a tag or a
 * store backup from a search. `context` answers a `processesElsewhereWhen` mark, asked only for such a command,
 * so a cloud transcription waits behind other model calls and a local one behind syncs.
 */
export const laneAt =
  (root: Command, context?: () => ElsewhereContext) =>
  (path: readonly string[], input: Record<string, unknown>, writes: boolean): Lane => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    if (!at) return "writes"
    const effects = metaOf(at).effects
    const localWrite = effects?.local === "write"
    const localOnly = localWrite && effects?.remote === "none"
    if ((path[0] === "store" && (writes || localOnly)) || (input.dry_run === true && localOnly)) return "alone"
    if (
      leavesNow(at, ELSEWHERE_WHEN.has(at) ? context?.() : undefined) &&
      (writes || effects?.remote === "write" || localWrite)
    )
      return "service"
    if (writes || (localOnly && !FILE_OPTION.has(at))) return "writes"
    if ((localWrite && effects?.remote === "read") || input.sync_first === true) return "fetch"
    return "free"
  }

/**
 * Whether `<PREFIX>_READ_ONLY` refuses the command as a change to the store. Every write that stays on this machine
 * is refused unless `destroysNothing` marks it or it is of the `propose` tier, so a new one fails closed
 * (WC-PERM-12). A fetch (`remote: "read"`) keeps receiving, a remote write is `changesMessenger`'s, and an authority
 * change has its own refusal.
 */
export const isStoreChange = (command: Command): boolean => {
  const effects = metaOf(command).effects
  return (
    (effects?.remote === "none" || STORE_WRITES.has(command)) &&
    effects?.local === "write" &&
    !KEPT_UNDER_LOCK.has(command) &&
    !isProposal(command) &&
    !changesAuthority(command) &&
    writesFileNow(command)
  )
}

/**
 * `isStoreChange` by command path, as a catalogue asks it before any option is parsed: a command whose only write is
 * the file of an owner-only option (`writesFileOnlyWith`) never gets that option over MCP, so the lock lets it run.
 * @experimental
 */
export const storeChangeAt =
  (root: Command) =>
  (path: readonly string[]): boolean => {
    let at: Command | undefined = root
    for (const word of path) at = at?.commands.find((one) => one.name() === word)
    return at !== undefined && !FILE_OPTION.has(at) && isStoreChange(at)
  }

export const STORE_CHANGE_REFUSAL = "change the message store"

/**
 * ` --dry-run` where the program has it, so an example of a command that calls a provider calls nothing.
 * @experimental
 */
export const previewFlag = (program: Command): string =>
  program.options.some((option) => option.long === "--dry-run") ? " --dry-run" : ""

/**
 * What a read-only refusal says the command would do: the store holds more than messages outside a messenger.
 * @experimental
 */
export const storeChangeRefusal = (app: Pick<AppIdentity, "messenger">): string =>
  app.messenger === false ? "change the local store" : STORE_CHANGE_REFUSAL

/** Under `<PREFIX>_READ_ONLY`, refuses a change to the store — for a caller outside `run()`, an MCP tool. */
export const refuseStoreChange = (app: AppIdentity, env: NodeJS.ProcessEnv): void => {
  const lock = readOnlyLockOf(app, env)
  if (lock) throw readOnlyRefusal(lock, storeChangeRefusal(app))
}

const pathOf = (command: Command): string[] => {
  const words: string[] = []
  for (let at: Command | null = command; at.parent; at = at.parent) words.unshift(at.name())
  return words
}

/**
 * A change on the messenger, judged from the command alone, so the read-only lock refuses it before anything connects:
 * the send guard refuses it too, but only once the command has connected and found its chat. A server that runs until stopped, a call to another service and a login (no key) have rules of their own.
 */
export const changesMessenger = (
  command: Command | Pick<CommandInfo, "path" | "effects" | "lifetime" | "reaches">,
): boolean => {
  const { path, effects, lifetime, reaches } =
    "path" in command ? command : { path: pathOf(command), ...metaOf(command) }
  return (
    effects?.remote === "write" &&
    lifetime !== "persistent" &&
    reaches !== "other_service" &&
    Boolean(keyForCommand(path))
  )
}

const OTHER_SERVICE = new WeakSet<Command>()

/**
 * Marks a command whose remote side is a service other than the messenger — an embedding or analysis provider, a
 * model host. Its effects still say what leaves the machine, but serve's relay has no connection to lend it, so it
 * always runs here. Its description says `reaches: "other_service"`, so the commands page does not call it a change
 * in the messenger.
 * @experimental
 */
export const reachesOtherService = <T extends Command>(command: T): T => {
  OTHER_SERVICE.add(command)
  return annotate(command, { reaches: "other_service" })
}

/** @experimental */
export const isOtherServiceCall = (command: Command, context?: ElsewhereContext): boolean => leavesNow(command, context)

/** Whether the command's mark depends on the settings (`processesElsewhereWhen`), so a caller resolves them first. */
export const leavesBySetting = (command: Command): boolean => ELSEWHERE_WHEN.has(command)

/** An option only the owner passes: MCP tools leave it out of their input (`mcp: false`). */
export const ownerOnlyOption = (flags: string, description: string): Option =>
  annotateOption(new Option(flags, description), { mcp: false })

/**
 * Desktop saying the owner clicked. Terminal agents run with the owner's rights by the owner's choice (owner,
 * 2026-12-04); MCP is the boundary, so MCP tools never take it. Hidden from help, `commands --json`, the generated
 * pages and the skill, where agents would learn it; it still works in a terminal.
 */
export const fromAppOption = (): Option => ownerOnlyOption("--from-app", "you did this in WireCat Desktop").hideHelp()

/**
 * `sync --allow-deletions <count>`: the only way past a sync's mass-deletion guard, for as many as the held pass
 * named, and never offered to an MCP agent.
 */
export const allowDeletionsOption = (): Option =>
  ownerOnlyOption(
    "--allow-deletions <count>",
    "let this run mark deleted up to this many of what its full list no longer has, when the guard holds it",
  ).argParser((text) => {
    const count = Number(text)
    if (!Number.isSafeInteger(count) || count < 1) throw new InvalidArgumentError("a whole number, 1 or more")
    return count
  })

/**
 * The effects a retry or an unasked step is judged on: only what the service sees. Running a sync or a
 * cached read twice rewrites the same local rows, so a local write alone never makes either unsafe. Unknown stays
 * unknown, which cli-base counts as a write.
 */
export const judgedEffects = (effects: Effects | undefined): Effects | undefined =>
  effects && { remote: effects.remote, local: "none" }

/**
 * An unasked step is judged stricter than a retry: only a fetch's local write is incidental. A command that reads
 * nothing remotely and writes here (`server restart`, `store rebuild`) is the whole point of the step, so it waits
 * to be asked.
 */
const judgedStepEffects = (effects: Effects | undefined): Effects | undefined =>
  effects?.remote === "none" ? effects : judgedEffects(effects)

/** `stepTargets`, with each command's effects judged for running unasked. @experimental */
export const judgedTargets = (root: Command): NonNullable<StepInput["targets"]> => {
  const targets = stepTargets(root)
  const apart = new Map<Command, ReturnType<typeof stepTargets>>()
  // A step into a lazy group this run left unbuilt is read from the group built apart, only when a step names it.
  const targetOf = (command: string) => {
    const [top] = command.split(" ")
    const group = root.commands.find((one) => one.name() === top)
    if (!group || !isUnbuilt(group)) return targets(command)
    let inner = apart.get(group)
    if (!inner) {
      inner = stepTargets(detachedGroup(group).parent as Command)
      apart.set(group, inner)
    }
    return inner(command)
  }
  return (command) => {
    const target = targetOf(command)
    if (!target) return undefined
    const effects = judgedStepEffects(target.effects)
    return { names: target.names, ...(effects ? { effects } : {}) }
  }
}

/**
 * Refuses under `<PREFIX>_READ_ONLY` a write the send guard never sees: linking or unlinking the device (`session
 * start`, `session end`), a messenger's own setup. Call it first in the action, before anything connects.
 */
export const refuseUnderReadOnly = (command: Command, what: string): void => {
  const { app, env } = environmentOf(command)
  if (!app) throw new Error("refuseUnderReadOnly runs inside run(), which says whose lock to read")
  const lock = readOnlyLockOf(app, env ?? process.env)
  if (lock) throw readOnlyRefusal(lock, what)
}
