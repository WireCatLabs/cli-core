import { existsSync, readFileSync, statSync } from "node:fs"
import { CliError, pathsAreOverridden, writeSecurely } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command, Option } from "commander"
import { REPAIR_WORDS, repairConfigText } from "../domain/config-repair.js"
import { type AppIdentity, envName } from "../ports/app.js"
import { agentOf } from "../runs/run-context.js"
import { AUTHORITY_KEY, BOT_API_KEY, LEVELS, type Level, levelFor, type PermissionKey } from "../sends/permissions.js"
import { backupPathFor } from "../store/shared-config.js"
import { fixVerb } from "./config-issues.js"
import { baseContext, environmentOf } from "./context.js"
import { grantsAuthority, LOCAL_READ, LOCAL_WRITE } from "./effects.js"
import { itemOf, renderAnswer } from "./envelope.js"
import { knownBeside, type PermissionKeySource, permissionKeysFor, unknownPermissionIssues } from "./permission-keys.js"
import { profileFree } from "./profile.js"
import { type Configuration, fromFile, NONE_NAMED, type Settings } from "./settings.js"
import { nextStep } from "./steps.js"
import {
  changeStoreSetting,
  isOwnerOnlyStoreSetting,
  isStoreSetting,
  offersStoreSetting,
  storeSettings,
  storeSettingsOf,
} from "./store-settings.js"
import { upkeepCommand } from "./upkeep.js"
import { changeWrites, isWritesSetting, WRITES_SETTINGS, writesRows } from "./writes-switch.js"

/**
 * The settings in force and where each came from, and changing them. Printed whole: no field the
 * configuration accepts can hold a secret — the schema has nowhere to put one.
 */

/**
 * Settings and permission keys an agent with `mcp.authority` still may not change, beyond the ones that let it in:
 * where the password goes (a server host), or a permission the app reads only from the owner's file.
 */
export interface OwnerOnlySettings {
  settings?: readonly string[]
  /** A key here covers the keys under it too: `messages.send.others` covers `messages.send.others.x`. */
  permissions?: readonly string[]
}

export const configCommand = upkeepCommand(
  (
    app: AppIdentity,
    config: Configuration,
    {
      permissionKey = config.permissions,
      ownerOnly = {},
    }: { permissionKey?: PermissionKeySource | undefined; ownerOnly?: OwnerOnlySettings } = {},
  ): Command => {
    const command = new Command("config").description("the settings in force, and where each one came from")

    // Only a messenger has bots, and with them the personal and bot sections of the file. Elsewhere the options stay
    // accepted, so a script that passes one still runs, but help, `commands --json` and MCP leave them out.
    const bots = app.messenger !== false
    const kindOption = (flags: string, description: string) => new Option(flags, description).hideHelp(!bots)
    const show = annotate(command.command("show"), {
      effects: LOCAL_READ,
      examples: [`${app.command} personal config show`],
    }).description("the profile, the profiles that exist, and each setting with where it came from")
    show.addOption(
      kindOption("--bot", "the settings a bot command on this profile gets, rather than the personal account's"),
    )
    show.action(async function (this: Command) {
      const bot = this.opts<{ bot?: boolean }>().bot === true
      const context = baseContext(this, (flags, options) =>
        config.resolveSettings(flags, {
          ...options,
          readOnly: true,
          needsProfile: false,
          withIssues: true,
          ...(bot ? { kind: "bot" } : {}),
        }),
      )
      const { settings, renderer, env } = context
      const overridden = pathsAreOverridden({ appName: app.appName, prefix: app.envPrefix, env })

      renderAnswer(
        this,
        context,
        itemOf({
          profile: settings.sources.profile === NONE_NAMED ? null : settings.profile,
          profile_from: settings.sources.profile,
          kind: settings.kind,
          permissions: settings.permissions,
          permission_sources: settings.permissionSources,
          profiles: settings.profilesHere,
          config_file: settings.configPath,
          config_found: settings.configFound,
          paths_overridden: overridden,
          settings: [...config.allSettings, "command_timeout_ms"]
            .filter((setting) => bot || setting !== "read_other_bots")
            .map((setting) => {
              const declared = config.declaredSettings.find(({ key }) => key === `defaults.${setting}`)
              return {
                ...sourced(settings, setting),
                ...(declared ? { default: declared.default, description: declared.description } : {}),
              }
            }),
          store_settings: [
            ...writesRows(app, env),
            ...(await storeSettings(env)).filter(({ setting }) => offersStoreSetting(app, setting)),
          ],
        }),
      )

      for (const issue of [
        ...(settings.configIssues ?? []),
        ...unknownPermissionIssues(this, settings, app.command, permissionKey),
      ])
        renderer.warn(`${issue.what}, so it is left out${issue.fix ? ` — \`${issue.fix}\` ${fixVerb(issue)}s it` : ""}`)
      if (overridden) {
        renderer.note(
          `${envName(app, "CONFIG_DIR")}, ${envName(app, "STATE_DIR")} or ${envName(app, "CACHE_DIR")} is set — ` +
            "a session is still read from the usual keyring entry, but a sign-in made with them is kept apart, in a " +
            "temporary entry that session end removes",
        )
      }
    })

    for (const action of ["set", "unset"] as const) {
      const sub = grantsAuthority(
        annotate(command.command(action), {
          effects: LOCAL_WRITE,
          examples: [`${app.command} personal config ${action} limit${action === "set" ? " 20" : ""}`],
        }),
      )
        .argument(
          "<setting>",
          `one of: ${[...config.allSettings, ...WRITES_SETTINGS, ...storeSettingsOf(app)].join(", ")}`,
        )
        .option("--defaults", "change what every profile gets, rather than this profile")
        .addOption(kindOption("--personal", "only for personal accounts — the personal section of the file"))
        .addOption(kindOption("--bot", "only for bots — the bot section of the file"))
      if (action === "set")
        sub
          .argument("<value>", "a number, true or false; for a group tg:work,max:Alice,email:me@x")
          .description("save a setting to the configuration file")
      else sub.description("remove a setting from the configuration file")

      sub.action(async function (this: Command, setting: string, given: unknown) {
        const {
          defaults: everyone,
          personal,
          bot,
        } = this.opts<{ defaults?: boolean; personal?: boolean; bot?: boolean }>()
        const context = baseContext(this, (flags, options) =>
          config.resolveSettings(flags, { ...options, needsProfile: false, withIssues: true }),
        )
        const { settings, renderer, env } = context
        if (isWritesSetting(setting)) {
          if (everyone || personal || bot)
            throw new CliError(
              "validation_error",
              `${setting} is for the whole computer — --defaults, --personal and --bot do not apply`,
            )
          const environment = environmentOf(this)
          const changed = changeWrites(app, env, setting, action === "set" ? String(given) : undefined, {
            agent: environment.agent !== undefined,
            terminal: environment.tty ?? process.stdin.isTTY === true,
          })
          renderAnswer(this, context, itemOf(changed.result))
          renderer.note(changed.note)
          return
        }
        if (isStoreSetting(setting) && !offersStoreSetting(app, setting))
          throw new CliError(
            "validation_error",
            `no setting called "${setting}" here — it belongs to the messenger CLIs; one of: ${[...config.allSettings, ...storeSettingsOf(app)].join(", ")}`,
          )
        if (isStoreSetting(setting)) {
          // A guard against a change by mistake, not a boundary: an agent can drop its markers or write the store file.
          if (isOwnerOnlyStoreSetting(setting) && (environmentOf(this).agent || agentOf(env)))
            throw new CliError(
              "permission_error",
              `${setting} is the owner's to set, in a terminal: an agent's run is stopped from changing it by mistake`,
              {
                setting,
              },
            )
          if (everyone || personal || bot)
            throw new CliError(
              "validation_error",
              `${setting} is store-wide — --defaults, --personal and --bot do not apply`,
            )
          const lock = envName(app, "PROFILE_LOCK")
          if (env[lock]) {
            throw new CliError(
              "permission_error",
              `this process is locked to profile ${settings.profile} (${lock}) — ${setting} changes every profile, tg and MAX`,
            )
          }
          const changed = await changeStoreSetting(
            app,
            env,
            setting,
            action === "set" ? String(given) : undefined,
            (line) => renderer.note(line),
          )
          renderAnswer(
            this,
            context,
            itemOf(changed.result, {
              next:
                "reindex" in changed
                  ? [nextStep("store.reindex", { args: {} })]
                  : "rebuild" in changed
                    ? [nextStep("mentions.rebuild", { args: { kind: "phone" } })]
                    : [],
            }),
          )
          renderer.note(changed.note)
          return
        }
        const defaults = everyone === true
        // The unset `doctor` gives for a problem outside any profile: one with no profile typed reaches it, whatever
        // profile the environment names.
        const root =
          action === "unset" &&
          !defaults &&
          !personal &&
          !bot &&
          settings.sources.profile !== "first word" &&
          (settings.configIssues ?? []).some((issue) => issue.fix === `${app.command} config unset ${setting}`)
        if (!root && !defaults && settings.sources.profile === NONE_NAMED)
          config.resolveSettings(this.optsWithGlobals(), { env, withIssues: true })
        if (personal && bot)
          throw new CliError("validation_error", "--personal and --bot name different sections; use one")
        const kind = bot ? "bot" : personal ? "personal" : undefined
        const lock = envName(app, "PROFILE_LOCK")
        if ((defaults || root) && env[lock]) {
          // The defaults are every other profile's settings too, and the top of the file is everyone's.
          throw new CliError(
            "permission_error",
            `this process is locked to profile ${settings.profile} (${lock}) — ${root ? setting : "--defaults"} changes other profiles`,
          )
        }
        // An agent's own shell counts too: Hermes and OpenClaw run the tool there for anyone their chat accepts (SEC-116).
        if (environmentOf(this).agent || agentOf(env)) {
          refuseGuardedKey(setting, action === "set" ? String(given) : undefined, ownerOnly)
          refuseLoosening(settings.permissions, setting, action === "set" ? String(given) : undefined, {
            wide: Boolean(everyone || root || personal || bot),
          })
        }
        if (action === "set") refuseUnknownKey(this, setting, String(given), permissionKey)
        const saved = config.changeSetting(settings.configPath, {
          profile: defaults || root ? undefined : settings.profile,
          setting,
          value: action === "set" ? String(given) : undefined,
          kind,
          root,
        })
        renderAnswer(
          this,
          context,
          itemOf({
            config_file: settings.configPath,
            scope: root ? "file" : scopeOf(kind, defaults ? undefined : settings.profile),
            setting,
            value: saved,
          }),
        )
      })
    }

    command.addCommand(migrateCommand(app, config))
    command.addCommand(repairCommand(app, config))
    return command
  },
)

const migrateCommand = (app: AppIdentity, config: Configuration): Command =>
  profileFree(
    grantsAuthority(
      annotate(new Command("migrate"), { effects: LOCAL_WRITE, examples: [`${app.command} config migrate`] }),
    ),
  )
    .description("write each setting the file lacks at its default, keeping yours")
    .action(function (this: Command) {
      const context = baseContext(this, (flags, options) =>
        config.resolveSettings(flags, { ...options, needsProfile: false, withIssues: true }),
      )
      const file = context.settings.configPath
      const added = config.migrate(file)
      renderAnswer(this, context, itemOf({ config_file: file, added }))
      context.renderer.note(
        added.length > 0 ? `added ${added.join(", ")} to ${file}` : `${file} already has every setting`,
      )
    })

/**
 * Mends JSON syntax with one reading and keeps every value: no network, no AI, since the file may hold
 * keys. Anything else is refused with nothing changed.
 */
const repairCommand = (app: AppIdentity, config: Configuration): Command =>
  profileFree(
    grantsAuthority(
      annotate(new Command("repair"), {
        effects: LOCAL_WRITE,
        examples: [`${app.command} config repair`, `${app.command} config repair --dry-run`],
      }),
      { unless: "dryRun" },
    ),
  )
    .summary("fix the settings file's JSON syntax, keeping every value")
    .description(
      "fix broken JSON syntax in the settings file — comments, a missing or extra comma, unquoted keys, single " +
        "quotes, missing closing brackets at the end — keeping every value, with a backup beside it; refuses " +
        "anything with more than one reading and changes nothing then",
    )
    .option("--dry-run", "say what it would fix, and change nothing")
    .action(function (this: Command) {
      const dryRun = this.opts<{ dryRun?: boolean }>().dryRun === true
      const context = baseContext(this, (flags, options) =>
        config.resolveSettings(flags, { ...options, readOnly: true, needsProfile: false, withIssues: true }),
      )
      const { settings, renderer, env } = context
      const file = settings.configPath
      // The desktop reads these names (wirecat-desktop#83).
      const answer = (fields: { repaired: boolean; reason?: string; changes?: unknown[]; backup?: string | null }) =>
        renderAnswer(
          this,
          context,
          itemOf({ file, found: existsSync(file), dry_run: dryRun, changes: [], backup: null, ...fields }),
        )
      if (!existsSync(file)) {
        answer({ repaired: false, reason: "no settings file" })
        return
      }
      const bytes = readFileSync(file)
      const result = repairConfigText(bytes.toString("utf8"))
      if (result.state === "valid") {
        answer({ repaired: false, reason: "nothing to repair" })
        return
      }
      if (result.state === "refused")
        throw new CliError(
          "configuration_error",
          `${file}: cannot repair it safely — ${result.why}, at line ${result.line}, column ${result.column}; ` +
            "nothing was changed, so fix that part by hand",
          { reason: "config.unrepairable", file, line: result.line, column: result.column },
        )
      const cut = result.fixes.some((one) => one.kind === "missing_closer")
      // What came after the cut may have been a deny; only the owner decides the shorter file is what they meant.
      if (cut && !dryRun && (environmentOf(this).agent || agentOf(env)))
        throw new CliError(
          "permission_error",
          `${file} stops before its end, and a setting after the cut may be lost — the owner repairs it in a terminal`,
        )
      let backup: string | null = null
      if (!dryRun) {
        backup = backupPathFor(file)
        writeSecurely(backup, bytes, statSync(file).mode & 0o777)
        writeSecurely(file, result.text, 0o600)
      }
      answer({ repaired: !dryRun, changes: result.fixes, backup })
      for (const one of result.fixes)
        renderer.note(`line ${one.line}: ${dryRun ? "would fix" : "fixed"} ${REPAIR_WORDS[one.kind]}`)
      if (backup) renderer.note(`the old file is kept as ${backup}`)
    })

/**
 * A key no command or write is checked against would be saved and do nothing — whether it
 * comes as `permissions.<key>` or inside a whole `permissions` object.
 * @experimental
 */
export const refuseUnknownKey = (
  command: Command,
  setting: string,
  value: string,
  permissionKey?: PermissionKeySource,
): void => {
  const keys = setting.startsWith("permissions.")
    ? [setting.slice("permissions.".length)]
    : setting === "permissions"
      ? objectKeys(value)
      : []
  if (keys.length === 0) return
  const { known, renamed } = permissionKeysFor(command, permissionKey, keys)
  for (const key of keys) {
    if (known.has(key)) continue
    const beside = knownBeside(key, known)
    const now = renamed().get(key)
    throw new CliError(
      "validation_error",
      `permissions.${key} names no command` +
        (now !== undefined
          ? `: its command moved, so use permissions.${now}`
          : beside.length > 0
            ? ` — the known ones there are ${beside.join(", ")}`
            : ""),
    )
  }
}

/**
 * An agent may hold `mcp.authority` or `bot.api` and change other settings, but never the key that let it in: on any
 * profile, in the defaults, or by replacing `permissions` whole. Only the owner, in a terminal, turns it on or off.
 */
export const refuseGuardedKey = (setting: string, value: string | undefined, ownerOnly: OwnerOnlySettings): void => {
  if (ownerOnly.settings?.includes(setting))
    throw new CliError("permission_error", `an agent cannot change ${setting} — the owner sets it in a terminal`, {
      setting,
    })
  const keys = setting.startsWith("permissions.")
    ? [setting.slice("permissions.".length)]
    : setting === "permissions"
      ? value === undefined
        ? ["mcp"]
        : objectKeys(value)
      : []
  const under = (key: string, guarded: string) => key === guarded || key.startsWith(`${guarded}.`)
  const listed = keys.flatMap((key) => (ownerOnly.permissions ?? []).filter((guarded) => under(key, guarded)))
  const guarded = keys.some((key) => under(key, BOT_API_KEY))
    ? BOT_API_KEY
    : keys.some((key) => under(key, "mcp"))
      ? AUTHORITY_KEY
      : listed[0]
  if (!guarded) return
  throw new CliError(
    "permission_error",
    `an agent cannot change permissions.${guarded} — the owner sets it in a terminal`,
    { permission: guarded },
  )
}

/**
 * An agent may tighten a permission, never loosen one: a message in a chat the agent reads must not be able to talk it
 * into lifting the owner's `readonly`. Removing a key, replacing `permissions` whole, or changing what several profiles
 * get can loosen in ways this profile's levels cannot show, so there an agent may only set `deny`.
 */
const refuseLoosening = (
  levels: Readonly<Record<PermissionKey, Level>>,
  setting: string,
  value: string | undefined,
  { wide }: { wide: boolean },
): void => {
  if (setting !== "permissions" && !setting.startsWith("permissions.")) return
  const key = setting.slice("permissions.".length)
  const refuse = (why: string) => {
    throw new CliError(
      "permission_error",
      `an agent cannot loosen permissions: ${why} — the owner does it in a terminal`,
      {
        permission: key || "permissions",
      },
    )
  }
  if (value === "deny" && setting !== "permissions") return
  if (value === undefined) refuse(`unsetting ${setting} can lift a limit`)
  if (setting === "permissions" || wide)
    refuse(`only deny may be set for ${setting} with --defaults, --personal, --bot or the whole object`)
  const now = levelFor(levels, key).level
  if (LEVELS.indexOf(value as Level) > LEVELS.indexOf(now)) refuse(`${setting} is ${now}, ${value} is looser`)
}

/** The keys of a `permissions` object given whole; anything else is left to the schema to refuse. */
const objectKeys = (value: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : []
  } catch {
    return []
  }
}

const scopeOf = (kind: string | undefined, profile: string | undefined): string =>
  [kind, profile === undefined ? "defaults" : `profiles.${profile}`].filter(Boolean).join(".")

/** A shared setting from what was resolved; a messenger's own from the file, where it lives. */
const sourced = (settings: Settings, setting: string) => {
  if (setting === "models") {
    return {
      setting,
      value: settings.models ?? {},
      from: "resolved per purpose",
      sources: Object.fromEntries(Object.entries(settings.sources).filter(([key]) => key.startsWith("models."))),
    }
  }
  // Every layer adds to `permissions`, so the nearest layer's object alone is not what holds.
  if (setting === "permissions") {
    const from = Object.keys(settings.permissions).length > 0 ? "config file" : "default"
    return { setting, value: settings.permissions, from, sources: settings.permissionSources }
  }
  // The code reads `timeoutMs`; the file says `timeout_ms`.
  const field = setting.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
  if (field in settings.sources) {
    const value = (settings as unknown as Record<string, unknown>)[field]
    return { setting, value: value ?? null, from: settings.sources[field] }
  }
  const { value, from } = fromFile<unknown>(settings, setting, UNLISTED_DEFAULTS[setting] ?? null)
  return { setting, value, from }
}

/** Settings read where they are used rather than in `resolveSettings`, and what an unset one means there. */
const UNLISTED_DEFAULTS: Record<string, unknown> = { transcribe_with: "auto" }
