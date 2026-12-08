import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { CliError, configFilePath, resolvePaths } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { FetchLike } from "@wirecat/cli-base/http"
import { timezoneOf } from "@wirecat/cli-base/query"
import { clockMeta } from "@wirecat/cli-base/standards"
import { isNewer } from "@wirecat/cli-base/update"
import { Command } from "commander"
import type { OAuthClientReport } from "../constants/index.js"
import { enginesReport } from "../engines/report.js"
import { type AppIdentity, envName, readOnlyLockOf } from "../ports/app.js"
import { storePath } from "../store/path.js"
import {
  type Deprecation,
  deprecationLine,
  deprecationsOf,
  installedWireCatClis,
  latestRelease,
  npmRegistry,
  type Release,
} from "../update/deprecation.js"
import type { ConfigIssue } from "./config-issues.js"
import { type BaseEnvironment, environmentOf, inCommandRun, outputFor, setExitCode } from "./context.js"
import { doctorReportsCommand } from "./doctor-reports-command.js"
import { DOCTOR_ONLINE_OPTION, DOCTOR_SUMMARY } from "./doctor-text.js"
import { REMOTE_READ } from "./effects.js"
import { itemOf, renderAnswer } from "./envelope.js"
import { privateFiles } from "./messenger/private-files.js"
import { unknownPermissionIssues } from "./permission-keys.js"
import { profileFree, rootOf } from "./profile.js"
import type { Configuration } from "./settings.js"
import { skillSourceOf } from "./skill-command.js"
import { skillReport } from "./skill-refresh.js"
import { upkeepCommand } from "./upkeep.js"
import { writesState } from "./writes-switch.js"

export interface AppDoctorOptions {
  /**
   * The OAuth app a new sign-in would use (WC-SECR-25), read from the environment and files only, usually
   * `oauthClientReport` of the tool's `googleApp`/`oauthApp`. A throw is reported as a null client with its message as
   * the reason.
   */
  oauthClient?: (env: NodeJS.ProcessEnv) => OAuthClientReport
  /** The npm package, so `--online` can say whether a newer version is published; without it that check is left out. */
  packageName?: string
  /**
   * What `--online` checks of the service: a login, a folder read. Its fields join the `online` answer, and `ok: false`
   * (or a throw, reported as `error_code` and `error`) makes the whole check fail without failing the command.
   */
  online?: (env: NodeJS.ProcessEnv) => Promise<{ ok: boolean } & Record<string, unknown>>
  /**
   * What the CLI reads of its own state from disk, with no call out: a run left half done, a deadline near. `fields`
   * join the answer, and win over the shared ones of the same name; each of `notes` goes to stderr, as a fix does.
   * `failing` makes doctor exit 1. A throw is reported as `local.error`.
   */
  local?: (env: NodeJS.ProcessEnv, command: Command) => AppDoctorLocal | Promise<AppDoctorLocal>
  /**
   * A CLI with no profiles keeps its own config file: its path, whether it exists and its problems, read here in place
   * of the `configuration`'s, which is then `null`. A `CliError` it throws is reported as `settings.error`.
   */
  config?: (env: NodeJS.ProcessEnv, command: Command) => { path: string; found: boolean; issues: ConfigIssue[] }
  /** The answer as a person reads it; cli-core's item view without it. */
  view?: (item: Record<string, unknown>) => string
}

export interface AppDoctorLocal {
  fields: Record<string, unknown>
  notes?: string[]
  failing?: boolean
}

const localCheck = async (env: NodeJS.ProcessEnv, command: Command, options: AppDoctorOptions) => {
  if (!options.local) return { fields: {}, notes: [], failing: false }
  try {
    const { fields, notes = [], failing = false } = await options.local(env, command)
    return { fields, notes, failing }
  } catch (error) {
    return {
      fields: { local: { error: error instanceof Error ? error.message : String(error) } },
      notes: [],
      failing: false,
    }
  }
}

const onlineCheck = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  fetcher: FetchLike,
  options: AppDoctorOptions,
  script: string | undefined,
) => {
  const started = Date.now()
  const { packageName } = options
  const service = async (): Promise<Record<string, unknown>> => {
    if (!options.online) return { ok: true }
    try {
      return await options.online(env)
    } catch (error) {
      return {
        ok: false,
        error_code: error instanceof CliError ? error.code : "generic_failure",
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const [checked, release, others] = await Promise.all([
    service(),
    packageName ? latestRelease(packageName, fetcher) : Promise.resolve<Release | undefined>(undefined),
    packageName ? deprecationsOf(installedWireCatClis(script, packageName), fetcher) : Promise.resolve([]),
  ])
  const latest = release?.version
  const deprecated: Deprecation[] = [
    ...(packageName && release?.deprecated
      ? [{ package: packageName, installed: app.version, message: release.deprecated }]
      : []),
    ...others,
  ]
  return {
    ...checked,
    duration_ms: Date.now() - started,
    ...(packageName
      ? {
          version: {
            current: app.version,
            latest: latest ?? null,
            newer: latest !== undefined && isNewer(latest, app.version),
          },
        }
      : {}),
    ...(deprecated.length > 0 ? { deprecated } : {}),
  }
}

const failure = (error: unknown) => {
  if (error instanceof CliError) return error.message
  throw error
}

const configFiles = (path: string) => {
  const files = privateFiles({ files: [path], dirs: [dirname(path)] })
  if (!files.checked) return { files, fixes: [] }
  return {
    files: { ...files, problems: files.problems.map(({ path, mode, want }) => ({ path, mode, want })) },
    fixes: files.problems.map((problem) => problem.fix),
  }
}

/**
 * Run when everything else is broken, so a problem in the config file or the OAuth setting is a field, never a throw.
 * It reads no keyring, opens no store and calls no service: each can hang or prompt. `fixes` are the `chmod` commands
 * that make the config private; they go to stderr, not into the answer.
 * @experimental
 */
export const appDoctorReport = (
  app: AppIdentity,
  configuration: Configuration | null,
  env: NodeJS.ProcessEnv,
  command: Command,
  options: AppDoctorOptions = {},
) => {
  const paths = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env })
  const store = resolve(storePath(env))
  let oauth: OAuthClientReport | undefined
  if (options.oauthClient)
    try {
      oauth = options.oauthClient(env)
    } catch (error) {
      oauth = { client: null, source: null, reason: failure(error) }
    }
  const common = {
    version: app.version,
    runtime: { node: process.versions.node, platform: process.platform },
    paths: { config: paths.config, state: paths.state, cache: paths.cache },
    store: { path: store, exists: existsSync(store) },
    engines: enginesReport(env),
    ...(oauth ? { oauth_client: oauth } : {}),
    read_only: readOnlyLockOf(app, env) ?? null,
    profile_lock: env[envName(app, "PROFILE_LOCK")]?.trim() || null,
  }
  try {
    if (configuration === null) {
      const config = options.config?.(env, command) ?? {
        path: configFilePath(paths.config),
        found: existsSync(configFilePath(paths.config)),
        issues: [],
      }
      const { files, fixes } = configFiles(config.path)
      return { report: { ...common, config, profiles: null, files }, fixes }
    }
    const settings = configuration.resolveSettings({}, { env, readOnly: true, needsProfile: false, withIssues: true })
    const { files, fixes } = configFiles(settings.configPath)
    return {
      report: {
        ...common,
        config: {
          path: settings.configPath,
          found: settings.configFound,
          issues: [
            ...(settings.configIssues ?? []),
            ...unknownPermissionIssues(command, settings, app.command, configuration.permissions),
          ],
        },
        profiles: settings.configuredProfiles,
        files,
      },
      fixes,
    }
  } catch (error) {
    const file = configFilePath(paths.config)
    const { files, fixes } = configFiles(file)
    return {
      report: {
        ...common,
        config: { path: file, found: existsSync(file), issues: [] },
        settings: { error: failure(error) },
        profiles: null,
        files,
      },
      fixes,
    }
  }
}

/**
 * `doctor` for a CLI that is not a messenger: gcal, drive, zoom. A messenger's is `doctorCommand(messenger)`, and both
 * say the same thing: the state from disk, and only with `--online` a call out. Here that call is `options.online`
 * and, with `options.packageName`, whether npm has a newer version.
 */
export const appDoctorCommand = upkeepCommand(
  (app: AppIdentity, configuration: Configuration | null, options: AppDoctorOptions = {}) =>
    profileFree(
      annotate(new Command("doctor"), {
        effects: REMOTE_READ,
        examples: [`${app.command} doctor`, `${app.command} doctor --json`],
      }),
    )
      .description(DOCTOR_SUMMARY)
      .option("--online", DOCTOR_ONLINE_OPTION)
      .action(async function (this: Command) {
        const environment = environmentOf<BaseEnvironment & { fetch?: FetchLike; scriptPath?: string }>(this)
        const env = environment.env ?? process.env
        const { report, fixes } = appDoctorReport(app, configuration, env, this, options)
        const local = await localCheck(env, this, options)
        const skill = skillSourceOf(rootOf(this), app.appName) ? skillReport(app, env) : undefined
        const writes = writesState(app, env)
        const answer = async () => {
          const online = this.opts<{ online?: boolean }>().online
            ? await onlineCheck(app, env, environment.fetch ?? npmRegistry(), options, environment.scriptPath)
            : undefined
          const output = outputFor(this)
          renderAnswer(
            this,
            output,
            itemOf(
              {
                ...report,
                writes,
                ...(skill === undefined ? {} : { skill: skill && { targets: skill.targets } }),
                ...local.fields,
                ...(online ? { online } : {}),
              },
              { meta: clockMeta(Date.now(), timezoneOf()) },
            ),
            options.view && ((body) => options.view?.((body as { item: Record<string, unknown> }).item) ?? ""),
          )
          for (const note of new Set([...fixes.map((fix) => `to make it private: ${fix}`), ...local.notes]))
            output.renderer.note(note)
          if (skill?.problem) output.renderer.note(`for AI agents: ${skill.problem}`)
          // A profile can be signed in without a line in the config file, and doctor reads no keyring.
          if (
            Array.isArray(report.profiles) &&
            report.profiles.length === 0 &&
            rootOf(this).commands.some((one) => one.name() === "session")
          )
            output.renderer.note(
              `profiles lists the config file's profiles only; ${app.command} session list shows the signed-in ones`,
            )
          if (writes.fix)
            output.renderer.note(`WireCat writes are off for ${app.command}; to turn them on: ${writes.fix}`)
          for (const one of online?.deprecated ?? []) output.renderer.warn(deprecationLine(one))
          if (local.failing) setExitCode(this, 1)
        }
        // A call out is recorded and ended by `--timeout` as any other command's; a config that will not load opens no
        // run, and doctor still answers.
        if (this.opts<{ online?: boolean }>().online && !("settings" in report)) await inCommandRun(this, answer)
        else await answer()
      })
      .addCommand(reportsCommand(app, configuration, options)),
)

const INCLUDES = [
  "the version, the runtime and the operating system",
  "what `doctor` answers: paths with the home folder shown as ~, the store's path, the config's problems, the locks",
  "the failed run — the newest, or the one named: each request's operation, duration and error code",
  "every id replaced by a label that means nothing outside the file",
]
const EXCLUDES = ["what the tool reads or writes", "names", "e-mail addresses", "phone numbers", "the sign-in"]

/** `doctor reports`: one file for the author, as a messenger's `doctor reports` writes it, without the send journal. */
const reportsCommand = (app: AppIdentity, configuration: Configuration | null, options: AppDoctorOptions): Command =>
  doctorReportsCommand({
    app,
    includes: INCLUDES,
    excludes: EXCLUDES,
    example: app.command,
    check: "ids are labels",
    collect: async (command) => ({
      doctor: appDoctorReport(app, configuration, environmentOf(command).env ?? process.env, command, options).report,
      sends: [],
    }),
  })
