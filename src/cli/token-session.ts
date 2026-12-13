import { CliError, CREDENTIALS_UNREACHABLE, type KeyringStore, type StoredCredential } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { FetchLike } from "@wirecat/cli-base/http"
import type { NextStep } from "@wirecat/cli-base/standards"
import { Command } from "commander"
import { at as valueAt } from "../crm/manifest/map.js"
import type { CliVerify } from "../manifest/index.js"
import type { AppIdentity } from "../ports/app.js"
import type { EventSink } from "../runs/events.js"
import { plainSetupText } from "../setup/plain.js"
import { drawsHyperlinks, hyperlink } from "../terminal/hyperlink.js"
import { readSecret } from "../terminal/prompt.js"
import { baseContext, environmentOf, outputFor, secretInputOf } from "./context.js"
import { honoursDryRun } from "./dry-run-guard.js"
import { refuseOffline } from "./early-refusal.js"
import { FETCH, LOCAL_READ, LOCAL_WRITE, logsInOrOut, REMOTE_READ, refuseUnderReadOnly } from "./effects.js"
import { itemOf, listOf, renderAnswer } from "./envelope.js"
import { profilesHere, rememberAccount } from "./messenger/accounts.js"
import { answerOf } from "./messenger/ask.js"
import { commandWords, profileFree, refuseCommandName, rootOf } from "./profile.js"
import { ProfileTokenStore, type TokenStorage } from "./profile-token.js"
import { serviceApiCall } from "./service-api-call.js"
import { type ServiceApiManifest, siteValue } from "./service-api-manifest.js"
import type { GlobalFlags, ResolveOptions, Settings } from "./settings.js"
import { sharedCommand } from "./shared-contracts.js"
import { skillSourceOf } from "./skill-command.js"
import { offerSkill, skipsSkillRefresh } from "./skill-refresh.js"
import { nextStep } from "./steps.js"
import { upkeepCommand } from "./upkeep.js"

export interface TokenSessionOptions {
  app: AppIdentity
  /** The service's name, as the owner knows it: "Notion". */
  service: string
  resolveSettings: (flags: GlobalFlags, options?: ResolveOptions) => Settings
  /**
   * Asks the service whose the token is. `id` names the account, so one profile stays one account; `account` is what
   * `session start` and `session status --check` show. `mode` says which of the two asks: `start` before the token is
   * kept, `check` for one already kept.
   */
  verify: (
    command: Command,
    token: string,
    events: EventSink,
    site: string | undefined,
    mode?: "start" | "check",
  ) => Promise<{ id: string; account: Readonly<Record<string, unknown>> }>
  /**
   * The service runs on the owner's own site, its server's `{site}`: `session start` takes `--site`, verifies the
   * token there and keeps the site in the token's own entry, written and forgotten with it, so the token only ever
   * goes to that site (`signedInSite`). `<PREFIX>_TOKEN` needs `<PREFIX>_TOKEN_SITE` beside it. The example is a site
   * for the help, such as "blog.example.com".
   */
  site?: { example: string }
  /**
   * The token reads one resource owner's data, as a GitHub fine-grained token reads one user's or organization's
   * repositories: `session start` takes `--owner <name>`, keeps it beside the token (`signedInOwner`) and makes the
   * account `<id>/<owner>`, lowercased, so one sign-in on two owners is two accounts and one's sync never marks the
   * other's rows deleted. `<PREFIX>_TOKEN` takes `<PREFIX>_TOKEN_OWNER` beside it. The example is an owner for the help.
   */
  owner?: { example: string }
  /**
   * The secret is a password for a user name, as WordPress's application passwords: `session start --login <name>`
   * asks only the password hidden, and the profile keeps `<name>:<password>`, which a `basic` scheme sends.
   * `page` names where the owner makes one, shown before the question. `<PREFIX>_TOKEN` then holds
   * `<name>:<password>` too.
   */
  login?: { page?: (site: string | undefined) => string }
  /**
   * Keeps the account a profile signed in to; by default only remembers it. A CLI that refuses a taken one says so.
   * With `site`, `id` is `<site>:<id>`, the site as `--site` was cleaned.
   */
  claim?: (
    env: NodeJS.ProcessEnv,
    profile: string,
    id: string,
    tokens: ProfileTokenStore,
    keyring: KeyringStore | undefined,
  ) => void
  /** What the token is, for the prompt and help: "API token" when not given. */
  token?: string
  /** One sentence more for `session start --help`: which token, and what it can see. */
  about?: string
  /**
   * How a person who never made one gets the token: the steps and their links, in plain words, as the restricted
   * Markdown of a setup text (a `##` heading, `**bold**`, `[words](link)`). `session start` prints it before the
   * question at a terminal, its links drawn as links where the terminal shows them, and `session start --help` ends
   * with it.
   */
  guide?: string
  /** One sentence more for `session end --help`, such as what of the service's own tools it leaves alone. */
  endNote?: string
  /**
   * The profile's entry keeps more than the token, as hubspot keeps the account id, its UI domain and time zone beside
   * its key: `write` makes the stored value from the token and `verify`'s answer, and `read` gets the token back with
   * the account `session status` and `session list` show. A token from `<PREFIX>_TOKEN` comes to `read` as it is.
   * Unset, the entry is the token alone. Not with `site`.
   */
  entry?: TokenEntry
}

/** How a profile's entry holds the token and what is kept beside it (`TokenSessionOptions.entry`). */
export interface TokenEntry {
  write: (token: string, verified: { id: string; account: Readonly<Record<string, unknown>> }) => string
  /** Throws a `CliError` with the reason `session.unreadable` for an entry it cannot read. */
  read: (saved: StoredCredential, env: NodeJS.ProcessEnv) => { token: string; account?: string }
}

export interface ManifestVerifyOptions {
  manifest: ServiceApiManifest
  /** The service's name in messages: "Attio". */
  service: string
  /** The config's `auth.verify`: the operation, where its answer holds the id and a name, and whether it is live. */
  verify: CliVerify
  /**
   * The command's host-checked fetch, such as `hostsFetch(hosts, environment.fetch)`. `site` is the one `session start
   * --site` names, for a service on the owner's own site: its host is not among the CLI's own.
   */
  fetch: (command: Command, site: string | undefined) => FetchLike
}

/**
 * `verify` for `tokenSessionCommand` from a config's `auth.verify`: the one operation is sent with the token, a token the
 * answer does not call active is refused, and the account is the id and name the answer holds.
 */
export const manifestVerify =
  ({ manifest, service, verify, fetch }: ManifestVerifyOptions): TokenSessionOptions["verify"] =>
  async (command, token, _events, site) => {
    const call = serviceApiCall({
      manifest,
      service,
      fetch: fetch(command, site),
      token: () => token,
      ...(site === undefined ? {} : { serverVariables: { site } }),
    })
    const answer = await call(verify.operation, { path: {}, query: {}, headers: {}, fields: {} })
    // A service such as Attio answers a revoked key with 200 and `active: false`, not with 401.
    if (verify.active !== undefined && valueAt(answer, verify.active) !== true)
      throw new CliError("authentication_error", `${service} does not accept this token; sign in again`)
    const id = valueAt(answer, verify.id)
    if (typeof id !== "string" && typeof id !== "number")
      throw new CliError("provider_error", `${service} answered ${verify.operation} without ${verify.id}`, {
        reason: "verify.no-id",
      })
    const name = verify.name === undefined ? undefined : valueAt(answer, verify.name)
    return { id: String(id), account: { id: String(id), ...(typeof name === "string" ? { name } : {}) } }
  }

const UNREADABLE = new Set([CREDENTIALS_UNREACHABLE, "oauth.not-saved", "oauth.invalid", "session.unreadable"])

/**
 * `session list`'s row for a profile whose sign-in cannot be read: a keyring this run cannot reach or a broken entry
 * must not hide the other profiles (WC-ACCT-12), and `session status` names the cause. Warns once per reason.
 */
export const unknownSignIn = (warn: (message: string) => void) => {
  const warned = new Set<string>()
  return (profile: string, error: unknown) => {
    if (!(error instanceof CliError) || !UNREADABLE.has(String(error.details.reason))) throw error
    // By reason, not message: cli-base's credentials.unreachable names the profile, and the cause is the same for all.
    const reason = String(error.details.reason)
    if (!warned.has(reason)) warn(error.message)
    warned.add(reason)
    return { profile, signed_in: null, state: "unknown" } as const
  }
}

export const storageOf = (raw: string): TokenStorage => {
  if (raw === "keyring" || raw === "file") return raw
  throw new CliError("validation_error", `--credential-storage takes keyring or file; got ${raw}`)
}

/**
 * `session start | status | end | list` for a service signed in with one token (WC-ACCT-12): the token is asked hidden
 * or read from stdin, checked with the service, and only then kept in the keyring or a private file.
 */
const tokenSessionCommandDefinition = (options: TokenSessionOptions): Command => {
  const { app, service, entry } = options
  if (entry && options.site)
    throw new CliError("configuration_error", "tokenSessionCommand takes entry or site, not both")
  // An entry names the account `session status` shows, which would lack the owner.
  if (entry && options.owner)
    throw new CliError("configuration_error", "tokenSessionCommand takes entry or owner, not both")
  const word = options.token ?? (options.login ? "password" : "API token")
  const held = (saved: StoredCredential, env: NodeJS.ProcessEnv) =>
    entry ? entry.read(saved, env) : { token: saved.secret }
  const accountOf = (account: string | undefined) => (entry ? { account: account ?? null } : {})
  const contextOf = (command: Command) => {
    const base = baseContext(command, options.resolveSettings)
    const tokens = new ProfileTokenStore({
      app,
      env: base.env,
      ...(base.keyring ? { keyring: base.keyring } : {}),
      warn: base.renderer.warn,
    })
    return { ...base, profile: base.settings.profile, tokens }
  }
  const answer = (command: Command, item: unknown, next: NextStep[] = []) =>
    renderAnswer(command, outputFor(command), itemOf(item, next.length ? { next } : {}))
  /** The owner's yes installs the guide for agents; nobody at a terminal gets the command as the next step. */
  const offeredSkill = async (command: Command): Promise<NextStep[]> => {
    const { env, renderer } = contextOf(command)
    const skill = skillSourceOf(rootOf(command), app.appName)
    if (!skill || skipsSkillRefresh(app, env)) return []
    const missing = await offerSkill({
      app,
      skill,
      env,
      ask: (question) => answerOf(command, question),
      note: renderer.note,
    })
    return missing ? [nextStep("skill.install", {})] : []
  }

  const siteOf = (site: string | undefined) => (options.site ? { site: site ?? null } : {})
  const ownerOf = (owner: string | undefined) => (options.owner ? { owner: owner ?? null } : {})
  const start = logsInOrOut(
    annotate(new Command("start"), {
      effects: FETCH,
      lifetime: "interactive",
      mcp: false,
      examples: [
        `${app.command} personal session start${options.site ? ` --site ${options.site.example}` : ""}${options.owner ? ` --owner ${options.owner.example}` : ""}${options.login ? " --login <name>" : ""}`,
        `${app.command} personal session start --credential-storage file`,
      ],
    }),
  )
    .summary(`sign in to ${service} with its ${word}`)
    .description(
      `sign this profile in: the ${service} ${word} is asked hidden or read from stdin, never taken as an argument, ` +
        `checked with ${service}, and only then kept in the keyring, or in a private file` +
        (options.about ? `. ${options.about}` : ""),
    )
    .option(
      "--credential-storage <storage>",
      "where the token is kept: keyring only (a locked keyring is an error) or file only; left out, the keyring with a private file behind it",
      storageOf,
      "keyring" as TokenStorage,
    )
  if (options.guide) start.addHelpText("after", `\n${plainSetupText(options.guide)}`)
  if (options.login) start.option("--login <name>", `the ${service} user name the password belongs to`)
  if (options.site)
    start.option(
      "--site <address>",
      `the ${service} site, as https://${options.site.example} or ${options.site.example}`,
    )
  if (options.owner)
    start.option("--owner <name>", `the user or organization whose data the token reads, as ${options.owner.example}`)
  start.action(async function (
    this: Command,
    args: { credentialStorage: TokenStorage; site?: string; login?: string; owner?: string },
  ) {
    const { env, profile, tokens, run, renderer, keyring, streams } = contextOf(this)
    refuseCommandName(profile, commandWords(rootOf(this)), app.command)
    if (options.site && args.site === undefined)
      throw new CliError("validation_error", `give the ${service} site: --site ${options.site.example}`)
    const site = options.site && args.site !== undefined ? siteValue(args.site) : undefined
    const owner = options.owner ? args.owner?.trim() : undefined
    if (options.owner && !owner)
      throw new CliError(
        "validation_error",
        `give the owner whose data the token reads: --owner ${options.owner.example}`,
      )
    if (owner !== undefined) checkOwner(owner)
    const login = args.login?.trim()
    if (options.login && !login) throw new CliError("validation_error", `give the ${service} user name: --login <name>`)
    // Basic sign-in splits at the first colon, so a colon in the name would move part of it into the password.
    if (login?.includes(":")) throw new CliError("validation_error", "a user name with a colon cannot sign in")
    refuseOffline(this, service)
    const page = options.login?.page?.(site)
    const input = secretInputOf(this).input ?? process.stdin
    // Only a person at a terminal pastes it; piped in, the note would stand before the answer on stderr.
    if ((input as { isTTY?: boolean }).isTTY) {
      if (options.guide) {
        const link = drawsHyperlinks(env) ? hyperlink : undefined
        streams.diagnostic(`${plainSetupText(options.guide, link ? { link } : {})}\n\n`)
      }
      if (page) renderer.note(`the ${word} of ${login}: make one at ${page}, then paste it here`)
    }
    // A secret is never an argument: it would land in shell history and in the run record (WC-SECR-5).
    const secret = (await readSecret(`${service} ${word}: `, secretInputOf(this))).trim()
    if (!secret) throw new CliError("validation_error", `no ${word} was given`)
    const token = login === undefined ? secret : `${login}:${secret}`
    const verified = await run((events) => options.verify(this, token, events, site, "start"))
    const { id, account } = verified
    ;(options.claim ?? ((at, name, key) => rememberAccount(app, name, key, at)))(
      env,
      profile,
      ownerAccount(siteAccount(site, id), owner),
      tokens,
      keyring,
    )
    const kept = entry ? entry.write(token, verified) : token
    const storedIn = tokens.write(profile, kept, args.credentialStorage, {
      ...(site === undefined ? {} : { site }),
      ...(owner === undefined ? {} : { [OWNER]: owner }),
    })
    answer(
      this,
      {
        profile,
        state: "saved",
        stored_in: storedIn,
        verified: true,
        ...siteOf(site),
        ...ownerOf(owner),
        ...account,
      },
      await offeredSkill(this),
    )
  })

  const status = annotate(new Command("status"), {
    effects: REMOTE_READ,
    examples: [`${app.command} personal session status`, `${app.command} personal session status --check --json`],
  })
    .summary("show where this profile's token comes from; never the token")
    .description(
      `show where this profile's token comes from: ${app.envPrefix}_TOKEN, the keyring or a file, never the token; ` +
        `--check asks ${service} whose token it is`,
    )
    .option("--check", `ask ${service} whether the token still works, and whose it is`)
    .action(async function (this: Command, args: { check?: boolean }) {
      const { env, profile, tokens, run } = contextOf(this)
      const saved = tokens.read(profile)
      const found = saved ? held(saved, env) : undefined
      const site = options.site ? tokens.readWith(profile, SITE)?.secret : undefined
      const owner = options.owner ? tokens.readWith(profile, OWNER)?.secret : undefined
      const state = {
        profile,
        state: saved ? "saved" : "missing",
        token_from: saved?.source ?? null,
        ...siteOf(site),
        ...ownerOf(owner),
        ...accountOf(found?.account),
      }
      if (!args.check || !found) return answer(this, { ...state, verified: false })
      if (options.site && site === undefined) throw noSite(app, profile)
      refuseOffline(this, service)
      const { account } = await run((events) => options.verify(this, found.token, events, site, "check"))
      answer(this, { ...state, verified: true, ...account })
    })

  const end = logsInOrOut(
    annotate(new Command("end"), {
      effects: LOCAL_WRITE,
      mcp: false,
      examples: [`${app.command} personal session end`],
    }),
  )
    .summary("forget this profile's token on this computer")
    .description(
      `forget this profile's token on this computer; the token itself stays valid in ${service}` +
        (options.endNote ? `. ${options.endNote}` : ""),
    )
    .action(function (this: Command) {
      refuseUnderReadOnly(this, "session end")
      const { profile, tokens } = contextOf(this)
      answer(this, { profile, ended: tokens.remove(profile) })
    })

  const list = profileFree(
    annotate(new Command("list"), {
      effects: LOCAL_READ,
      examples: [`${app.command} session list`, `${app.command} session list --json`],
    }),
  )
    .summary("list the profiles here and whether each is signed in")
    .description("list the profiles on this computer and whether each has a token; picks none")
    .action(function (this: Command) {
      const environment = environmentOf(this)
      const env = environment.env ?? process.env
      const { configuredProfiles } = options.resolveSettings({}, { env, needsProfile: false })
      const tokens = new ProfileTokenStore({
        app,
        env,
        ...(environment.keyring ? { keyring: environment.keyring } : {}),
        warn: outputFor(this).renderer.warn,
      })
      const unknown = unknownSignIn(outputFor(this).renderer.warn)
      const items = profilesHere(app, configuredProfiles, env).map((profile) => {
        try {
          const saved = tokens.read(profile)
          return {
            profile,
            signed_in: saved !== undefined,
            state: saved ? "saved" : "missing",
            token_from: saved?.source ?? null,
            ...accountOf(saved ? held(saved, env).account : undefined),
          }
        } catch (error) {
          return { ...unknown(profile, error), token_from: null, ...accountOf(undefined) }
        }
      })
      renderAnswer(
        this,
        outputFor(this),
        listOf("session list", { items, limit: Math.max(1, items.length), has_more: false }),
      )
    })

  return annotate(new Command("session"), { effects: LOCAL_READ })
    .description(`keep this profile's ${service} ${word} in the OS keyring`)
    .addCommand(start)
    .addCommand(status)
    .addCommand(end)
    .addCommand(list)
}

/** cli-core's own command (WC-CMD-34): a CLI changes it only through its options. */
export const tokenSessionCommand: (options: TokenSessionOptions) => Command = upkeepCommand(
  honoursDryRun(sharedCommand(tokenSessionCommandDefinition)),
)

const SITE = "site"
const OWNER = "owner"

// The account joins the id and the owner with a slash, and a CLI puts the owner into request paths.
const checkOwner = (owner: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner))
    throw new CliError("validation_error", `not an owner name: ${owner}`, { reason: "session.owner" })
  return owner
}

/** With an owner, the account is `<id>/<owner>`, lowercased: GitHub matches owners in any letter case. */
const ownerAccount = (id: string, owner: string | undefined): string =>
  owner === undefined ? id : `${id}/${owner.toLowerCase()}`

/**
 * The resource owner this run's profile signed in for (`TokenSessionOptions.owner`): from the profile's entry, or
 * `<PREFIX>_TOKEN_OWNER` beside `<PREFIX>_TOKEN`; never one of each.
 */
export const signedInOwner = (
  app: AppIdentity,
  resolveSettings: TokenSessionOptions["resolveSettings"],
): ((command: Command) => { owner: string }) => {
  return (command) => {
    const { env, keyring, settings } = baseContext(command, resolveSettings)
    const tokens = new ProfileTokenStore({ app, env, ...(keyring ? { keyring } : {}) })
    const owner = tokens.readWith(settings.profile, OWNER)?.secret
    if (owner === undefined)
      throw new CliError(
        "authentication_error",
        `profile ${settings.profile} is not signed in for an owner — run \`${app.command} ${settings.profile} ` +
          "session start --owner <name>`",
        { reason: "session.missing" },
      )
    return { owner: checkOwner(owner) }
  }
}

/**
 * The account a profile keeps: on a service of the owner's own site, `<site>:<id>`, as bitrix24-cli keeps
 * `<portal>:<user id>`. Each site numbers its users from 1, so the id alone would put two sites' records together.
 */
const siteAccount = (site: string | undefined, id: string): string => (site === undefined ? id : `${site}:${id}`)
const noSite = (app: AppIdentity, profile: string) =>
  new CliError(
    "authentication_error",
    `profile ${profile} is not signed in to a site — run \`${app.command} ${profile} session start --site <address>\``,
    { reason: "session.missing" },
  )

/**
 * The site this run's profile signed in to, as the `{ site }` server variable of `serviceApiCommand` (give it as is)
 * and `serviceApiCall` (give it the command's). It comes from where the token does: the profile's entry, or
 * `<PREFIX>_TOKEN_SITE` beside `<PREFIX>_TOKEN`; never one of each.
 */
export const signedInSite = (
  app: AppIdentity,
  resolveSettings: TokenSessionOptions["resolveSettings"],
): ((command: Command) => { site: string }) => {
  return (command) => {
    const { env, keyring, settings } = baseContext(command, resolveSettings)
    const tokens = new ProfileTokenStore({ app, env, ...(keyring ? { keyring } : {}) })
    const site = tokens.readWith(settings.profile, SITE)?.secret
    if (site === undefined) throw noSite(app, settings.profile)
    // <PREFIX>_TOKEN_SITE skips session start's cleaning, and `host/blog/..` would be the root site.
    return { site: siteValue(site) }
  }
}
