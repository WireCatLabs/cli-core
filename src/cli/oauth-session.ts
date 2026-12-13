import { CliError, isMovedRun, type KeyringStore, resolvePaths, systemKeyring } from "@wirecat/cli-base"
import type { OAuthFlow } from "@wirecat/cli-base/codegen/runtime"
import { annotate } from "@wirecat/cli-base/commands"
import { hostFetch } from "@wirecat/cli-base/http"
import { Command, type Option } from "commander"
import type { DeviceCode } from "../oauth/device.js"
import { type TokenKeeper, tokenKeeper } from "../oauth/keeper.js"
import type { DeviceProvider, OAuthClient, OAuthProvider, TokenSet } from "../oauth/provider.js"
import {
  credentialStorage,
  type LegacyAccount,
  oauthAccount,
  standardCodec,
  type TokenCodec,
} from "../oauth/storage.js"
import type { AppIdentity } from "../ports/app.js"
import type { EventSink } from "../runs/events.js"
import { editDistance } from "../search/correct.js"
import { answerStdinOption, lineReader, type SignInSteps, signInSteps } from "../terminal/sign-in-steps.js"
import { stepLines } from "../terminal/step-lines.js"
import { type BaseEnvironment, baseContext, environmentOf, outputFor } from "./context.js"
import { refuseOffline } from "./early-refusal.js"
import { LOCAL_READ, LOCAL_WRITE, logsInOrOut, REMOTE_READ, REMOTE_WRITE } from "./effects.js"
import { itemOf, listOf, renderAnswer } from "./envelope.js"
import { profilesHere, rememberAccount } from "./messenger/accounts.js"
import { commandWords, profileFree, refuseCommandName, rootOf } from "./profile.js"
import type { TokenStorage } from "./profile-token.js"
import type { ServiceApiManifest } from "./service-api-manifest.js"
import type { GlobalFlags, ResolveOptions, Settings } from "./settings.js"
import { storageOf, unknownSignIn } from "./token-session.js"
import { upkeepCommand } from "./upkeep.js"

/**
 * The authorization code flow an OpenAPI spec declares; a GraphQL service (Linear) writes the same object by hand.
 * @experimental
 */
export const oauthFlowOf = (manifest: ServiceApiManifest, scheme?: string): OAuthFlow => {
  const schemes = Object.entries(manifest.securitySchemes ?? {}).filter(
    ([name, one]) => (scheme === undefined || name === scheme) && one.flows?.authorizationCode !== undefined,
  )
  const flow = schemes.length === 1 ? schemes[0]?.[1].flows?.authorizationCode : undefined
  if (!flow?.authorizationUrl || !flow.tokenUrl)
    throw new CliError(
      "configuration_error",
      schemes.length > 1
        ? `the api has ${schemes.length} OAuth sign-ins in the browser; name one`
        : `the api declares no OAuth authorization code flow with its URLs${scheme ? ` under ${scheme}` : ""}`,
    )
  return flow
}

/** @experimental */
export interface OAuthPresetOptions {
  /** A short word, part of the keyring account: `attio`. */
  id: string
  /** The name people know: `Attio`. */
  name: string
  client: OAuthClient
  /** What the CLI asks for; each must be one the flow lists. */
  scopes: readonly string[]
  /** The spec cannot say which redirect the app registered; a provider that wants an exact one needs `relay`. */
  redirect: OAuthProvider["redirect"]
  revokeUrl?: string
  authorizeParams?: Record<string, string>
  /** The provider sends a new refresh token on each refresh; a run with moved folders then never refreshes. */
  rotating?: boolean
}

/** @experimental */
export interface OAuthPreset {
  /** A browser sign-in's provider, or a device sign-in's from `devicePreset`. */
  provider: OAuthProvider | DeviceProvider
  scopes: readonly string[]
  rotating: boolean
}

/**
 * An installed app's sign-in (authorization code with PKCE) from the flow a spec declares, and the scopes it asks.
 * @experimental
 */
export const oauthPreset = (flow: OAuthFlow, options: OAuthPresetOptions): OAuthPreset => {
  const known = Object.keys(flow.scopes)
  const unknown = options.scopes.filter((scope) => !known.includes(scope))
  if (unknown.length)
    throw new CliError(
      "configuration_error",
      unknown
        .map((scope) => {
          const near = known.find((one) => editDistance(scope, one, 2) <= 2)
          return `the ${options.name} sign-in has no scope ${scope}${near ? `; did you mean ${near}?` : ""}`
        })
        .join("; "),
    )
  if (flow.refreshUrl && flow.refreshUrl !== flow.tokenUrl)
    throw new CliError("configuration_error", `${options.name} refreshes at another URL, which the sign-in cannot use`)
  const plain = [flow.authorizationUrl, flow.tokenUrl, options.revokeUrl].find(
    (url) => url !== undefined && !url.startsWith("https://"),
  )
  // The code, the client secret and the tokens would cross the network in the clear.
  if (plain) throw new CliError("configuration_error", `${options.name} signs in at ${plain}, which is not https`)
  const provider: OAuthProvider = {
    id: options.id,
    name: options.name,
    authorizeUrl: flow.authorizationUrl as string,
    tokenUrl: flow.tokenUrl as string,
    client: options.client,
    redirect: options.redirect,
    ...(options.revokeUrl ? { revokeUrl: options.revokeUrl } : {}),
    ...(options.authorizeParams ? { authorizeParams: options.authorizeParams } : {}),
  }
  return { provider, scopes: [...options.scopes], rotating: options.rotating === true }
}

/** @experimental */
export interface DevicePresetOptions {
  /** A short word, part of the keyring account: `github`. */
  id: string
  name: string
  /** A public client: the id only. RFC 8628's grant and its refresh need no secret. */
  client: OAuthClient
  deviceUrl: string
  tokenUrl: string
  revokeUrl?: string
  scopes: readonly string[]
  /** The provider sends a new refresh token on each refresh (GitHub, Microsoft): a moved run then never refreshes. */
  rotating?: boolean
}

/**
 * A sign-in where the person enters a code on the provider's page (RFC 8628): GitHub Apps, the Microsoft identity
 * platform, Google's limited-input devices. Goes to `oauthSessionCommand` with `signIn: "device"`.
 * @experimental
 */
export const devicePreset = (options: DevicePresetOptions): OAuthPreset => {
  const plain = [options.deviceUrl, options.tokenUrl, options.revokeUrl].find(
    (url) => url !== undefined && !url.startsWith("https://"),
  )
  // The codes and the tokens would cross the network in the clear.
  if (plain) throw new CliError("configuration_error", `${options.name} signs in at ${plain}, which is not https`)
  const provider: DeviceProvider = {
    id: options.id,
    name: options.name,
    deviceUrl: options.deviceUrl,
    tokenUrl: options.tokenUrl,
    client: options.client,
    ...(options.revokeUrl ? { revokeUrl: options.revokeUrl } : {}),
  }
  return { provider, scopes: [...options.scopes], rotating: options.rotating === true }
}

/** What the CLI's entry hands `run()` beside cli-core's own; a test hands a fake service and browser. @experimental */
export interface OAuthEnvironment extends BaseEnvironment {
  fetch?: typeof fetch
  /** Gets the command, so the entry opens nothing under `--json`, `--no-input`, CI or without a terminal. */
  openBrowser?: (url: string, command?: Command) => Promise<void>
  /** The wait between a device sign-in's polls; a test passes one that returns at once. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** @experimental */
export interface OAuthKeeperOptions {
  app: AppIdentity
  /** The preset's `id`, part of the keyring account `oauth:<provider>:<profile>`. */
  providerId: string
  profile: string
  preset: OAuthPreset
  env: NodeJS.ProcessEnv
  /** The system keyring when not given; a test passes `memoryKeyring()`. */
  keyring?: KeyringStore | undefined
  /** Only the provider's sign-in hosts when not given. */
  fetch?: typeof fetch | undefined
  signal?: AbortSignal | undefined
  codec?: TokenCodec | undefined
  legacyAccounts?: readonly LegacyAccount[] | undefined
  storage?: "auto" | "file" | "keyring"
  warn?: (message: string) => void
}

const pathsOf = (app: AppIdentity, env: NodeJS.ProcessEnv) => ({ appName: app.appName, prefix: app.envPrefix, env })

const oauthStorage = (options: Omit<OAuthKeeperOptions, "preset" | "fetch" | "signal"> & { rotating?: boolean }) => {
  const codec = options.codec ?? standardCodec(options.providerId)
  return credentialStorage({
    credentials: {
      service: options.app.appName,
      configDir: resolvePaths(pathsOf(options.app, options.env)).config,
      storage: options.storage ?? "auto",
      env: options.env,
      isolated: isMovedRun(pathsOf(options.app, options.env)),
      keyring: options.keyring ?? systemKeyring,
      ...(options.warn ? { warn: options.warn } : {}),
    },
    account: oauthAccount(options.providerId, options.profile),
    ...(options.legacyAccounts ? { legacyAccounts: options.legacyAccounts } : {}),
    codec: options.rotating && !codec.rotating ? { ...codec, rotating: true } : codec,
  })
}

const hostsOf = (provider: OAuthProvider | DeviceProvider) => [
  ...new Set(
    [
      "authorizeUrl" in provider ? provider.authorizeUrl : undefined,
      "deviceUrl" in provider ? provider.deviceUrl : undefined,
      provider.tokenUrl,
      provider.revokeUrl,
    ]
      .filter((url): url is string => url !== undefined)
      .map((url) => new URL(url).hostname),
  ),
]

/**
 * The keeper `session start` signs in with, for a CLI's own requests: the same entry, lock and refresh, and a preset
 * that rotates its refresh token keeps a run with moved folders from refreshing the owner's sign-in (WC-SECR-24).
 * @experimental
 */
export const oauthKeeper = (options: OAuthKeeperOptions): TokenKeeper => {
  const { provider, rotating } = options.preset
  return tokenKeeper({
    provider,
    storage: oauthStorage({ ...options, rotating }),
    lockDir: resolvePaths(pathsOf(options.app, options.env)).config,
    // Only the provider's own sign-in hosts: a token request never reaches anything else. Providers often sign in and
    // hand out tokens on one host; hostFetch refuses a host listed twice.
    fetch: options.fetch ?? (hostFetch({ hosts: hostsOf(provider) }) as typeof fetch),
    signInCommand: `${options.app.command} ${options.profile} session start`,
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

/** What `afterSignIn` gets once the sign-in is kept. @experimental */
export interface OAuthSignedIn {
  env: NodeJS.ProcessEnv
  profile: string
  /** `verify`'s `id` and `account`. */
  id: string
  account: Readonly<Record<string, unknown>>
  /** The client the preset gave this sign-in, which its refreshes need. */
  client: OAuthClient
  scopes: readonly string[]
}

/** @experimental */
export interface OAuthSessionOptions {
  app: AppIdentity
  resolveSettings: (flags: GlobalFlags, options?: ResolveOptions) => Settings
  /** The preset's `id` and `name`: `session list` and `status` read the sign-in without choosing a client. */
  providerId: string
  service: string
  /**
   * From `oauthPreset`; the client is the CLI's own choice (a flag, a variable, the config, WireCat's app). It reads its
   * `startOptions` from `command.opts()`. In `session start` it gets the sign-in's steps too, so with `--answer-stdin`
   * it may ask for what it lacks, such as the client id.
   */
  preset: (command: Command, steps?: SignInSteps) => OAuthPreset | Promise<OAuthPreset>
  /**
   * Asks the service whose the access token is; `id` names the account, `account` is what start and status show.
   * `extra` is saved in the entry by the codec at sign-in, such as drive's `principal`. `scopes` are the ones the
   * service granted, so a CLI can refuse a sign-in that lacks one before it is kept (the account may untick a scope).
   */
  verify: (
    command: Command,
    accessToken: string,
    events: EventSink,
    scopes: readonly string[],
  ) => Promise<{ id: string; account: Readonly<Record<string, unknown>>; extra?: Record<string, unknown> }>
  /** Runs before anything is saved; by default only remembers the account. A CLI that refuses a taken one throws. */
  claim?: (env: NodeJS.ProcessEnv, profile: string, id: string) => void
  /** The entry's format; `standardCodec` by default. A CLI that kept its sign-ins before passes the format it wrote. */
  codec?: TokenCodec
  /**
   * Where older versions kept a profile's sign-in. Read when the profile's own entry is empty and copied to it, so
   * nobody signs in again; `session end` removes them too. A run with moved folders only reads them.
   */
  legacyAccounts?: (env: NodeJS.ProcessEnv, profile: string) => readonly LegacyAccount[]
  /** More `session start` options, such as the client or the scopes to ask; `preset` reads them. */
  startOptions?: readonly Option[]
  /** Runs once the sign-in is kept, before the answer: the CLI saves what belongs beside it (WC-SECR-25). */
  afterSignIn?: (command: Command, signedIn: OAuthSignedIn) => void | Promise<void>
  /** The profiles `session list` names; by default the configured ones and those signed in here before. */
  profiles?: (env: NodeJS.ProcessEnv) => readonly string[]
  /**
   * `device`: the person enters a code on the provider's page (`devicePreset`). Decided here, not by the preset, so
   * the help says which; a preset of the other kind is refused.
   */
  signIn?: "browser" | "device"
  /**
   * More fields for `session status` of a saved sign-in, placed after `scopes`, read from the scopes kept on this
   * computer with no call to the service: what they allow, such as gcal's and drive's `access`.
   */
  statusFields?: (command: Command, scopes: readonly string[]) => Readonly<Record<string, unknown>>
}

const PASTE_PROMPT = "the address the browser shows after you allow access, when it does not come back here"

/**
 * `session start | status | end | list` for a service signed in in the browser (WC-SECR-22): PKCE on the loopback,
 * the account checked before the tokens are kept, refreshes under one lock, and a run with moved folders that never
 * removes the owner's sign-in.
 * @experimental
 */
export const oauthSessionCommand = upkeepCommand((options: OAuthSessionOptions): Command => {
  const { app, providerId, service } = options
  const device = options.signIn === "device"
  const storageFor = (
    where: { env: NodeJS.ProcessEnv; keyring?: KeyringStore | undefined; warn?: (message: string) => void },
    profile: string,
    storage: "auto" | "file" | "keyring" = "auto",
  ) =>
    oauthStorage({
      app,
      providerId,
      profile,
      ...where,
      storage,
      codec: options.codec,
      legacyAccounts: options.legacyAccounts?.(where.env, profile),
    })
  const contextOf = (command: Command) => {
    const base = baseContext(command, options.resolveSettings)
    const environment = environmentOf<OAuthEnvironment>(command)
    const where = { env: base.env, keyring: base.keyring, warn: base.renderer.warn }
    const { profile } = base.settings
    /** The preset is asked only here, after the refusals: a CLI's client choice may fail on its own. */
    const keeperOf = async (storage?: "file", steps?: SignInSteps) => {
      const preset = await options.preset(command, steps)
      const keeper = oauthKeeper({
        app,
        providerId,
        profile,
        preset,
        ...where,
        storage: storage ?? "auto",
        codec: options.codec,
        legacyAccounts: options.legacyAccounts?.(base.env, profile),
        fetch: environment.fetch,
        signal: environment.signal,
      })
      return { keeper, scopes: preset.scopes, client: preset.provider.client, provider: preset.provider }
    }
    const saved = () => storageFor(where, profile).read()
    return { ...base, environment, where, profile, keeperOf, saved }
  }
  const answer = (command: Command, item: unknown) => renderAnswer(command, outputFor(command), itemOf(item))

  const start = logsInOrOut(
    annotate(new Command("start"), {
      effects: REMOTE_WRITE,
      lifetime: "interactive",
      mcp: false,
      examples: [
        `${app.command} personal session start`,
        `${app.command} personal session start --no-browser`,
        device
          ? `${app.command} personal session start --json`
          : `${app.command} personal session start --json --answer-stdin`,
      ],
    }),
  )
    .summary(device ? `sign in to ${service}: enter a code on its page` : `sign in to ${service} in the browser`)
    .description(
      `${
        device
          ? `sign this profile in to ${service}: enter the code this shows on ${service}'s page, from any device`
          : `sign this profile in to ${service} in the browser`
      }; the account is checked before anything is kept, in the keyring or, with --credential-storage file, a ` +
        "private file",
    )
    .option(
      "--no-browser",
      device
        ? "print the page and wait, without offering to open it"
        : "print the sign-in URL instead of opening a browser",
    )
    .option(
      "--credential-storage <storage>",
      "where the sign-in is kept: keyring only (a locked keyring is an error) or file only; left out, the keyring with a private file behind it",
      storageOf,
      "keyring" as TokenStorage,
    )
    .addOption(answerStdinOption())
  for (const option of options.startOptions ?? []) start.addOption(option)
  start.action(async function (
    this: Command,
    args: { browser: boolean; credentialStorage: TokenStorage; answerStdin?: boolean },
  ) {
    const context = contextOf(this)
    refuseCommandName(context.profile, commandWords(rootOf(this)), app.command)
    refuseOffline(this, service)
    const { streams } = outputFor(this)
    const steps = signInSteps({
      diagnostic: (line) => streams.diagnostic(`${line}\n`),
      json: context.format !== "pretty" || context.environment.tty === false,
      answers: args.answerStdin === true,
      ...(context.environment.stdin ? { input: context.environment.stdin } : {}),
    })
    const {
      keeper,
      scopes: asked,
      client,
      provider,
    } = await context.keeperOf(args.credentialStorage === "file" ? "file" : undefined, steps)
    if (device !== "deviceUrl" in provider)
      throw new CliError(
        "configuration_error",
        `${service}'s sign-in is set up ${device ? "for the browser" : "with a code"}, which this command does not take`,
      )
    let shown: Readonly<Record<string, unknown>> = {}
    let accountId = ""
    // Before anything is saved, so a refused account leaves the profile's sign-in as it was.
    const accept = (events: EventSink) => async (tokens: TokenSet) => {
      if (!tokens.accessToken) throw new CliError("authentication_error", `${service} returned no access token`)
      const { id, account, extra } = await options.verify(this, tokens.accessToken, events, tokens.scopes)
      ;(options.claim ?? ((env, profile, key) => rememberAccount(app, profile, key, env)))(
        context.env,
        context.profile,
        id,
      )
      shown = account
      accountId = id
      return extra
    }
    const enter = new AbortController()
    const showCode = (code: DeviceCode) => {
      const page = code.verificationUri
      if (steps.json) {
        steps.openUrl(page, `Enter the sign-in code on ${service}'s page`)
        // `pairing_code` with the page as `url`: a Desktop that does not read `url` drops only that field, while a new
        // event name it would drop whole (signin_steps.rs).
        stepLines(
          (line) => streams.diagnostic(`${line}\n`),
          true,
        )({
          event: "pairing_code",
          code: code.userCode,
          where: `Open ${page} and enter it there`,
          expires_at: new Date(code.expiresAt).toISOString(),
          url: page,
        })
        return
      }
      const minutes = Math.max(1, Math.round((code.expiresAt - Date.now()) / 60_000))
      streams.diagnostic(`Your one-time code: ${code.userCode}\n`)
      streams.diagnostic(`Enter it at ${page}. The code works for ${minutes} minutes.\n`)
      if (args.browser) {
        streams.diagnostic("Press Enter to open that page in your browser.\n")
        lineReader(context.environment.stdin ?? process.stdin)(enter.signal)
          .then(() => context.environment.openBrowser?.(page, this))
          .catch(() => {})
      }
      streams.diagnostic(`Waiting for ${service}...\n`)
    }
    // Read inside `run()`: only the running command's deadline exists, and the code shown must not outlive it.
    const endsBy = () => context.environment.deadline?.()?.endsAt
    const { scopes } = await context
      .run((events) =>
        device
          ? keeper.deviceSignIn({
              scopes: asked,
              show: showCode,
              ...(context.environment.sleep ? { sleep: context.environment.sleep } : {}),
              ...(endsBy() === undefined ? {} : { endsBy: endsBy() as number }),
              accept: accept(events),
            })
          : keeper.signIn({
              scopes: asked,
              openBrowser: async (url) => {
                if (args.browser) await context.environment.openBrowser?.(url, this)
              },
              ...(steps.answers
                ? {
                    readPaste: (stop: AbortSignal) =>
                      steps
                        .ask({ field: "redirect", secret: true, prompt: PASTE_PROMPT }, stop)
                        // The browser's callback won the race; the question is withdrawn, not failed.
                        .catch((error: unknown) =>
                          stop.aborted ? new Promise<string>(() => {}) : Promise.reject(error),
                        ),
                  }
                : {}),
              showUrl: (url) => {
                steps.openUrl(url, `Sign in to ${service} and allow access`)
                streams.diagnostic(`Open ${service} sign-in: ${url}\n`)
              },
              accept: accept(events),
            }),
      )
      .finally(() => enter.abort())
    // The owner chose the file: an older keyring copy must not outlive it with a live refresh token.
    if (args.credentialStorage === "file")
      try {
        storageFor(context.where, context.profile, "keyring").remove()
      } catch {
        // No keyring on this computer: there is no copy to forget.
      }
    await options.afterSignIn?.(this, {
      env: context.env,
      profile: context.profile,
      id: accountId,
      account: shown,
      client,
      scopes,
    })
    answer(this, { ...shown, profile: context.profile, signed_in: true, scopes })
  })

  const status = annotate(new Command("status"), {
    effects: REMOTE_READ,
    examples: [`${app.command} personal session status`, `${app.command} personal session status --check --json`],
  })
    .summary("show this profile's sign-in; tokens are never printed")
    .description(`show this profile's sign-in and its scopes, never a token; --check asks ${service} whose it is`)
    .option("--check", `ask ${service} whether the sign-in still works, and whose it is`)
    .action(async function (this: Command, args: { check?: boolean }) {
      // Before the read: under --offline, --check must not open the keyring, which may be locked.
      if (args.check) refuseOffline(this, service)
      const context = contextOf(this)
      const saved = context.saved()
      if (!saved) return answer(this, { profile: context.profile, state: "missing", verified: false })
      const { expiresAt, refreshExpiresAt } = saved.tokens
      const state = {
        profile: context.profile,
        state: "saved",
        scopes: saved.tokens.scopes,
        ...options.statusFields?.(this, saved.tokens.scopes),
        // The access token's end, which a refresh moves on; a sign-in itself ends only at session end or in the service.
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
        // Where the provider says: the sign-in ends then unless a refresh renews it before.
        ...(refreshExpiresAt ? { refresh_expires_at: new Date(refreshExpiresAt).toISOString() } : {}),
      }
      if (!args.check) return answer(this, { ...state, verified: false })
      const { keeper } = await context.keeperOf()
      const { account } = await context.run(async (events) => {
        const tokens = await keeper.tokens()
        if (!tokens.accessToken) throw new CliError("authentication_error", `${service} returned no access token`)
        return options.verify(this, tokens.accessToken, events, tokens.scopes)
      })
      answer(this, { ...account, ...state, verified: true })
    })

  const end = logsInOrOut(
    annotate(new Command("end"), {
      effects: LOCAL_WRITE,
      mcp: false,
      examples: [`${app.command} personal session end`],
    }),
  )
    .summary("sign this profile out on this computer")
    .description(
      `forget this profile's sign-in on this computer; the grant stays in ${service}, and a run with moved folders ` +
        "never removes the owner's sign-in",
    )
    .action(async function (this: Command) {
      const context = contextOf(this)
      if (!context.saved()) return answer(this, { profile: context.profile, ended: false })
      const { removed } = await (await context.keeperOf()).keeper.signOut()
      const left = () => {
        try {
          return context.saved()
        } catch (error) {
          // No keyring answers: the sign-in was in the file, which is now empty, and only the keyring read fails.
          if (removed.includes("file")) return undefined
          throw error
        }
      }
      if (!left()) return answer(this, { profile: context.profile, ended: true, removed })
      answer(this, {
        profile: context.profile,
        ended: false,
        removed,
        why: isMovedRun(pathsOf(app, context.env))
          ? "this run has moved folders: the owner's sign-in in the system keyring stays, and this run still reads it"
          : "the sign-in could not be removed from the keyring",
      })
    })

  const list = profileFree(
    annotate(new Command("list"), {
      effects: LOCAL_READ,
      examples: [`${app.command} session list`, `${app.command} session list --json`],
    }),
  )
    .summary("list the profiles here and whether each is signed in")
    .description("list the profiles on this computer and whether each is signed in; picks none")
    .action(function (this: Command) {
      const environment = environmentOf<OAuthEnvironment>(this)
      const env = environment.env ?? process.env
      const { warn } = outputFor(this).renderer
      const where = { env, keyring: environment.keyring, warn }
      const profiles =
        options.profiles?.(env) ??
        profilesHere(app, options.resolveSettings({}, { env, needsProfile: false }).configuredProfiles, env)
      const unknown = unknownSignIn(warn)
      const items = profiles.map((profile) => {
        try {
          const saved = storageFor(where, profile).read() !== undefined
          return { profile, signed_in: saved, state: saved ? "saved" : "missing" }
        } catch (error) {
          return unknown(profile, error)
        }
      })
      renderAnswer(
        this,
        outputFor(this),
        listOf("session list", { items, limit: Math.max(1, items.length), has_more: false }),
      )
    })

  return annotate(new Command("session"), { effects: LOCAL_READ })
    .description(
      `sign in to ${service} ${device ? "with a code on its page" : "in the browser"} and manage this profile's sign-in`,
    )
    .addCommand(start)
    .addCommand(status)
    .addCommand(end)
    .addCommand(list)
})
