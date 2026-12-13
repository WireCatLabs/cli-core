import {
  CliError,
  CREDENTIAL_STORAGE_ENV,
  CREDENTIALS_UNREACHABLE,
  type CredentialSource,
  Credentials,
  type CredentialsOptions,
  isMovedRun,
  keyringService,
  systemKeyring,
  type WriteOptions,
} from "@wirecat/cli-base"
import type { AppSource, OAuthClient, TokenSet } from "./provider.js"

export interface StoredTokens {
  tokens: TokenSet
  /** The app the entry was signed in with, when the entry records it; refresh must use that one. */
  client?: OAuthClient
  /** The account an account-bound entry (`accountTokenCodec`) was signed in to: its base URL and the user's id. */
  account?: { host: string; userId: string }
}

export interface EncodeInput {
  tokens: TokenSet
  client: OAuthClient
  /** The entry as stored before, so fields the codec does not own survive a write. */
  previous?: string
  /** Fields a CLI adds at sign-in, such as drive's `principal`. */
  extra?: Record<string, unknown>
  /** A new sign-in, not a refresh: a codec takes the account's fields from `extra` only. */
  signIn?: boolean
}

/** Every failure throws a fixed message: a parser's message would quote the secret. */
export interface TokenCodec {
  decode(raw: string): StoredTokens
  encode(input: EncodeInput): string
  /** The provider gives a new refresh token on every refresh and kills the old one (amoCRM, Kommo). */
  readonly rotating?: boolean
}

export interface TokenStorage {
  /** Names the entry across processes; the lock is keyed by it. */
  readonly key: string
  /**
   * A run with moved folders: cli-base sends its writes to a temporary keyring entry, so a refresh is kept in memory
   * instead of copying the owner's sign-in there. Only a new sign-in is saved.
   */
  readonly moved?: boolean
  /**
   * The codec's `rotating`: a moved run then never refreshes, since the rotated token would land in its temporary
   * entry and the owner's own entry would keep a dead one.
   */
  readonly rotating?: boolean
  /** Throws when the entry cannot be saved, so a sign-in fails before the browser, not after consent. */
  probe(): void
  read(): StoredTokens | undefined
  /** `signIn` moves an entry the file holds back to the keyring when it takes it (WC-SECR-4); a refresh leaves it. */
  write(input: Omit<EncodeInput, "previous">, options?: WriteOptions): void
  remove(): CredentialSource[]
}

const invalid = () =>
  new CliError("authentication_error", "the saved sign-in cannot be read; sign in again", { reason: "oauth.invalid" })

const parse = (raw: string): Record<string, unknown> => {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw invalid()
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)
const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined
const previousOf = (raw?: string): Record<string, unknown> => {
  if (raw === undefined) return {}
  try {
    return parse(raw)
  } catch {
    return {}
  }
}
const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T

export const oauthAccount = (providerId: string, profile: string): string => {
  if (!profile.trim())
    throw new CliError("validation_error", "name a profile: a sign-in always belongs to one", {
      reason: "profile.missing",
    })
  return `oauth:${providerId}:${profile}`
}

/** The entry every new sign-in writes: account `oauth:<provider>:<profile>` under the CLI's own service. */
export const standardCodec = (providerId: string): TokenCodec => ({
  decode: (raw) => {
    const value = parse(raw)
    const refreshToken = text(value.refreshToken)
    const clientId = text(value.clientId)
    if (value.version !== 1 || value.provider !== providerId || !refreshToken || !clientId) throw invalid()
    if (!Array.isArray(value.scopes) || !value.scopes.every((scope) => typeof scope === "string")) throw invalid()
    const source = text(value.clientSource) as AppSource | undefined
    return {
      client: defined({ clientId, clientSecret: text(value.clientSecret), source }),
      tokens: defined({
        accessToken: text(value.accessToken),
        refreshToken,
        expiresAt: finite(value.expiresAt),
        refreshExpiresAt: finite(value.refreshExpiresAt),
        scopes: value.scopes as string[],
        tokenType: text(value.tokenType),
      }),
    }
  },
  encode: ({ tokens, client, previous, extra }) =>
    JSON.stringify(
      defined({
        ...previousOf(previous),
        ...extra,
        version: 1,
        provider: providerId,
        clientId: client.clientId,
        // Only WireCat's secret, which is public: a later release may ship another default app, and a refresh needs
        // the secret of the app that signed in. An owner's own secret stays where the owner keeps it.
        clientSecret: client.source === "constants" ? client.clientSecret : undefined,
        clientSource: client.source,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        scopes: tokens.scopes,
        tokenType: tokens.tokenType,
      }),
    ),
})

/**
 * drive's entry as drive-cli writes it today: `{principal, clientId, clientSecret?, tokens: {access_token,
 * refresh_token, expiry_date, scope, token_type, …}}`. A write keeps every field it does not own.
 */
export const driveSessionCodec: TokenCodec = {
  decode: (raw) => {
    const value = parse(raw)
    const tokens = value.tokens
    if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens)) throw invalid()
    const fields = tokens as Record<string, unknown>
    const refreshToken = text(fields.refresh_token)
    const clientId = text(value.clientId)
    if (!refreshToken || !clientId || typeof value.principal !== "string") throw invalid()
    return {
      client: defined({
        clientId,
        clientSecret: text(value.clientSecret),
        source: text(value.clientSource) as AppSource | undefined,
      }),
      tokens: defined({
        accessToken: text(fields.access_token),
        refreshToken,
        expiresAt: finite(fields.expiry_date),
        scopes: typeof fields.scope === "string" ? fields.scope.split(/\s+/).filter(Boolean) : [],
        tokenType: text(fields.token_type),
      }),
    }
  },
  encode: ({ tokens, client, previous, extra }) => {
    const before = previousOf(previous)
    const oldTokens = typeof before.tokens === "object" && before.tokens !== null ? before.tokens : {}
    const session: Record<string, unknown> = {
      ...before,
      ...extra,
      clientId: client.clientId,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
      ...(client.source ? { clientSource: client.source } : {}),
      tokens: defined({
        ...oldTokens,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expiry_date: tokens.expiresAt,
        ...(tokens.scopes.length ? { scope: tokens.scopes.join(" ") } : {}),
        token_type: tokens.tokenType,
      }),
    }
    if (typeof session.principal !== "string")
      throw new CliError("configuration_error", "drive's sign-in entry needs the account's principal")
    return JSON.stringify(session)
  },
}

const googleStandard = standardCodec("google")

/**
 * Google's entry: the standard one plus the client secret, which a Google Desktop client needs to refresh while its
 * client file is read only at sign-in. A client without a secret drops the one the profile signed in with before.
 */
export const googleTokenCodec: TokenCodec = {
  decode: (raw) => {
    const stored = googleStandard.decode(raw)
    const clientSecret = text(parse(raw).clientSecret)
    return clientSecret ? { ...stored, client: { clientId: stored.client?.clientId ?? "", clientSecret } } : stored
  },
  encode: (input) => {
    const entry = parse(googleStandard.encode(input))
    if (input.client.clientSecret) entry.clientSecret = input.client.clientSecret
    else delete entry.clientSecret
    return JSON.stringify(entry)
  },
}

/**
 * An entry bound to one CRM account through the owner's own app (Bitrix24's local application, a Kommo
 * integration): the standard entry plus the owner's client secret, which every refresh needs, the account's base URL
 * (`host`) and the signed-in user's id. A sign-in passes `host` and `userId` as `extra`; a refresh keeps them, and
 * saves a rotated refresh token. A moved run's writes go to its temporary entry (`credentialStorage`).
 */
export const accountTokenCodec = (providerId: string): TokenCodec => {
  const standard = standardCodec(providerId)
  return {
    rotating: true,
    decode: (raw) => {
      const stored = standard.decode(raw)
      const value = parse(raw)
      const clientSecret = text(value.clientSecret)
      const host = text(value.host)
      const userId = text(value.userId)
      if (!host || !userId || !clientSecret) throw invalid()
      return { ...stored, client: { ...(stored.client as OAuthClient), clientSecret }, account: { host, userId } }
    },
    encode: (input) => {
      const entry = parse(standard.encode(input))
      const from = input.signIn ? (input.extra ?? {}) : entry
      if (!input.client.clientSecret || typeof from.host !== "string" || typeof from.userId !== "string")
        throw new CliError("configuration_error", "an account-bound sign-in needs the app's secret, its host and user")
      entry.clientSecret = input.client.clientSecret
      return JSON.stringify(entry)
    },
  }
}

/** zm's entry as zoom-cli writes it today: `{accessToken, refreshToken, expiresAt, scopes}`, all four required. */
export const zoomTokenCodec: TokenCodec = {
  decode: (raw) => {
    const value = parse(raw)
    const accessToken = text(value.accessToken)
    const refreshToken = text(value.refreshToken)
    const expiresAt = finite(value.expiresAt)
    if (!accessToken || !refreshToken || expiresAt === undefined) throw invalid()
    if (!Array.isArray(value.scopes) || !value.scopes.every((scope) => typeof scope === "string")) throw invalid()
    return { tokens: { accessToken, refreshToken, expiresAt, scopes: value.scopes as string[] } }
  },
  encode: ({ tokens }) => {
    if (!tokens.accessToken) throw new CliError("invalid_response", "zm's sign-in entry needs an access token")
    return JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt ?? 0,
      scopes: tokens.scopes,
    })
  },
}

/** An older entry: an account under the same service, or one an older version kept under another service. */
export type LegacyAccount = string | { service: string; account: string }

export interface CredentialStorageOptions {
  /** What the CLI passes `Credentials` today; the same options address the same entry. */
  credentials: CredentialsOptions
  account: string
  /**
   * Older entries read when `account` is empty. A hit is copied to `account`, in the store it was read from, and left
   * in place; `remove` removes them too. A run with moved folders only reads them.
   */
  legacyAccounts?: readonly LegacyAccount[]
  codec: TokenCodec
}

// On a write or a removal the keyring's own words go to `--debug` and the run record as the cause, never into the
// answer; a store that echoes what it was handed loses the secret from them first. A read's failure is cli-base's own
// credentials.unreachable, which names the platform's reason. So is a write's or a removal's with keyring-only
// storage: it goes on as that reason, so a locked keyring reads as locked, not as a failed save.
const keyringFailure = (thrown: unknown, secret?: string) => {
  const words = thrown instanceof Error ? thrown.message : String(thrown)
  const safe = (text: string) => (secret ? text.replaceAll(secret, "[secret]") : text)
  const failure =
    thrown instanceof CliError && thrown.details.reason === CREDENTIALS_UNREACHABLE
      ? new CliError(thrown.code, safe(thrown.message), thrown.details)
      : new CliError(
          "configuration_error",
          "could not reach the saved sign-in; use an available keyring or file storage",
          {
            reason: "oauth.not-saved",
          },
        )
  failure.cause = new Error(safe(words))
  return failure
}

export const credentialStorage = (options: CredentialStorageOptions): TokenStorage => {
  if (!options.credentials.keyring)
    throw new CliError("configuration_error", "a sign-in store needs its keyring passed in, never a default")
  const credentials = new Credentials(options.credentials)
  const { account, codec } = options
  // cli-base also counts a moved HOME as moved, but only with the system keyring; the sandboxed tests move HOME.
  const moved =
    options.credentials.isolated === true ||
    (options.credentials.keyring === systemKeyring &&
      isMovedRun({ appName: options.credentials.service, env: options.credentials.env ?? process.env }))
  const service = keyringService(
    options.credentials.service,
    options.credentials.configDir,
    options.credentials.isolated,
  )
  const legacies = (options.legacyAccounts ?? []).map((legacy) =>
    typeof legacy === "string"
      ? { account: legacy, store: credentials }
      : { account: legacy.account, store: new Credentials({ ...options.credentials, service: legacy.service }) },
  )
  const sourced = (name: string, store = credentials) => {
    try {
      return store.read(name)
    } catch (error) {
      // cli-base's own error already says what to do, in words safe for the answer.
      if (error instanceof CliError) throw error
      throw keyringFailure(error)
    }
  }
  const raw = (name: string) => sourced(name)?.secret
  // A sign-in on a machine with no keyring writes to the file, so an old entry it cannot read is no old entry. With
  // keyring-only storage, passed or chosen in WIRECAT_CREDENTIAL_STORAGE, there is no file to fall back on: the save
  // would fail too, after the browser.
  const chosen = (options.credentials.env ?? process.env)[CREDENTIAL_STORAGE_ENV]?.trim()
  const given = options.credentials.storage
  const fallsBack = given === "file" || (given !== "keyring" && chosen !== "keyring")
  const replaced = (name: string) => {
    try {
      return raw(name)
    } catch (error) {
      if (fallsBack && error instanceof CliError && error.details.reason === CREDENTIALS_UNREACHABLE) return undefined
      throw error
    }
  }
  const save = (value: string, writeOptions?: WriteOptions) => {
    try {
      credentials.write(account, value, writeOptions)
    } catch (error) {
      throw keyringFailure(error, value)
    }
  }
  const current = () => {
    const own = raw(account)
    if (own !== undefined) return own
    for (const legacy of legacies) {
      const found = sourced(legacy.account, legacy.store)
      if (found === undefined) continue
      codec.decode(found.secret)
      // A sign-in the owner kept in the file must not move to the keyring by being copied.
      if (!moved && found.source === "file")
        try {
          new Credentials({ ...options.credentials, storage: "file" }).write(account, found.secret)
        } catch (error) {
          throw keyringFailure(error, found.secret)
        }
      else if (!moved) save(found.secret)
      return found.secret
    }
    return undefined
  }
  return {
    key: `${service}\u0000${account}`,
    moved,
    ...(codec.rotating ? { rotating: true } : {}),
    probe: () => {
      replaced(account)
    },
    read: () => {
      const value = current()
      return value === undefined ? undefined : codec.decode(value)
    },
    write: (input, writeOptions) =>
      save(
        codec.encode({ ...input, previous: replaced(account), ...(writeOptions?.signIn ? { signIn: true } : {}) }),
        writeOptions,
      ),
    remove: () => {
      try {
        // The next read would copy an older entry back and sign the profile in again.
        const older = moved ? [] : legacies.flatMap((legacy) => legacy.store.remove(legacy.account))
        return [...new Set([...credentials.remove(account), ...older])]
      } catch (error) {
        throw keyringFailure(error)
      }
    },
  }
}
