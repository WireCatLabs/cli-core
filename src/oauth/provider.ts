import type { Logger } from "@wirecat/cli-base"

/** The app identity a provider issued; an installed app's secret is public, not account access. */
export interface OAuthClient {
  clientId: string
  clientSecret?: string
  /** Where the sign-in found the app (WC-SECR-25); saved with the entry, so `doctor` reports the app it used. */
  source?: AppSource
}

/** `flag`: `--client-file` or `--client-id`; `env`: `<TOOL>_<PROVIDER>_CLIENT_ID`; `config`: the account's
 * `<provider>.client_id`; `constants`: WireCat's app. */
export type AppSource = "flag" | "env" | "config" | "constants"

export interface TokenSet {
  accessToken?: string
  refreshToken: string
  /** UTC milliseconds; unknown means "refresh before use". */
  expiresAt?: number
  /** UTC milliseconds the refresh token works until, when the provider says (GitHub: 6 months). */
  refreshExpiresAt?: number
  scopes: string[]
  tokenType?: string
}

export interface RequestContext {
  fetch: typeof fetch
  client: OAuthClient
  now: () => number
  signal?: AbortSignal
  log?: Logger
  /** The command that signs in again, named in every failure that needs it. */
  signInCommand: string
}

export interface ExchangeContext extends RequestContext {
  /** The tokens being refreshed; absent for the first exchange. */
  previous?: TokenSet
}

/** What every sign-in kind shares: the token endpoint that refreshes, and the revoke. */
export interface TokenEndpoint {
  /** A short word, part of new keyring account names: `google`, `zoom`. */
  id: string
  /** The name people know, used in messages: `Google`. */
  name: string
  tokenUrl: string
  revokeUrl?: string
  client: OAuthClient
  exchange?: (params: Record<string, string>, context: ExchangeContext) => Promise<TokenSet>
  revoke?: (tokens: TokenSet, context: RequestContext) => Promise<void>
}

/**
 * A sign-in where the person enters a short code on the provider's page, from any device (RFC 8628): no browser on
 * this computer and no loopback. A public client: the id only, no secret.
 */
export interface DeviceProvider extends TokenEndpoint {
  deviceUrl: string
}

/**
 * A provider as a CLI declares it. cli-core holds no provider's URLs or ids; every step may be replaced, and the
 * keeper still holds the lock and the storage around it.
 */
export interface OAuthProvider extends TokenEndpoint {
  authorizeUrl: string
  /**
   * `loopback` sends the browser to `http://127.0.0.1:<port>/callback`, or to `http://localhost:<port>/callback` with
   * `host: "localhost"` (the listener then takes `127.0.0.1` and `::1`). `relay` sends it to a fixed page that
   * forwards to the loopback port, which it reads from `state` (`<port>.<random>`).
   */
  redirect: { kind: "loopback"; host?: "localhost" } | { kind: "relay"; url: string }
  authorizeParams?: Record<string, string>
}

/** Google's endpoints for a Desktop client; `loginHint` preselects the account the browser offers. */
export const googleProvider = (client: OAuthClient, { loginHint }: { loginHint?: string } = {}): OAuthProvider => ({
  id: "google",
  name: "Google",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  revokeUrl: "https://oauth2.googleapis.com/revoke",
  client,
  redirect: { kind: "loopback" },
  // Without offline access Google returns no refresh token; without consent it does not return one again.
  authorizeParams: {
    access_type: "offline",
    prompt: "select_account consent",
    ...(loginHint ? { login_hint: loginHint } : {}),
  },
})
