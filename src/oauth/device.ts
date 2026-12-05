import { CliError, isCliError, type Logger, realSleep } from "@wirecat/cli-base"
import { withTimeLimit } from "../http/time-limit.js"
import type { DeviceProvider, ExchangeContext, TokenSet } from "./provider.js"
import {
  clientFields,
  oauthErrorOf,
  postForm,
  REQUEST_LIMIT_MS,
  readObject,
  type TokenLog,
  tokenLog,
  tokenSetOf,
} from "./requests.js"

/** What the person needs: the code to enter and the page to enter it on. A secret until it expires. */
export interface DeviceCode {
  userCode: string
  verificationUri: string
  /** The page with the code filled in, when the provider gives one (RFC 8628 §3.3.1). */
  verificationUriComplete?: string
  /** UTC milliseconds: the code's own end, or the run's when that comes first. */
  expiresAt: number
}

export interface DeviceAuthorizeOptions {
  provider: DeviceProvider
  scopes: readonly string[]
  fetch: typeof fetch
  /** `gthb personal session start`: named in every failure that needs a new sign-in. */
  signInCommand: string
  show: (code: DeviceCode) => void | Promise<void>
  now?: () => number
  /** The wait between polls; a test passes one that returns at once. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  log?: Logger
  /** UTC milliseconds the run must end by: polling stops there, and the code shown says so. */
  endsBy?: number
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
const DEFAULT_INTERVAL_S = 5
const SLOW_DOWN_S = 5

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)
const https = (value: unknown): string | undefined => {
  const url = text(value)
  return url?.startsWith("https://") ? url : undefined
}

/**
 * The RFC 8628 errors the person or the app's settings cause, with the reasons a sign-in in the browser gives for
 * the same outcome. `authorization_declined` and `bad_verification_code` are Microsoft's words.
 */
const refusalOf = (error: string, name: string, again: string): CliError | undefined => {
  switch (error) {
    case "expired_token":
    case "token_expired":
    case "incorrect_device_code":
    case "bad_verification_code":
      return new CliError("timeout", `the ${name} code expired before it was entered; ${again} for a new code`, {
        reason: "oauth.timeout",
      })
    case "access_denied":
    case "authorization_declined":
      return new CliError("authentication_error", `the ${name} sign-in was cancelled on ${name}'s page; ${again}`, {
        reason: "oauth.declined",
      })
    case "device_flow_disabled":
    case "incorrect_client_credentials":
    case "unsupported_grant_type":
    case "invalid_client":
    case "unauthorized_client":
    case "invalid_scope":
      return new CliError(
        "configuration_error",
        `${name} refused this app's sign-in; with your own app, check that its device sign-in is on and the client ` +
          `id is right, then ${again}`,
        { reason: "sign-in.client-rejected", provider_error: error },
      )
    default:
      return undefined
  }
}

interface Answer {
  status: number
  ok: boolean
  body: Record<string, unknown> | undefined
}

/**
 * The device authorization grant (RFC 8628): asks for a code, shows it, then polls the token endpoint at the interval
 * the provider gives, 5 s slower after each `slow_down`, until the person approves, refuses, or the code expires.
 * Errors are read at any HTTP status: GitHub answers them with 200. Neither code reaches a message or a log record.
 */
export const deviceAuthorize = async (options: DeviceAuthorizeOptions): Promise<TokenSet> => {
  const { provider, signal } = options
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? realSleep
  const again = `run ${options.signInCommand} again`
  const context: ExchangeContext = {
    fetch: options.fetch,
    client: provider.client,
    now,
    signInCommand: options.signInCommand,
    ...(signal ? { signal } : {}),
    ...(options.log ? { log: options.log } : {}),
  }
  const cancelled = () =>
    isCliError(signal?.reason) ? signal.reason : new CliError("cancelled", `${provider.name} sign-in was cancelled`)
  const call = (url: string, form: Record<string, string>): Promise<Answer | undefined> =>
    withTimeLimit(REQUEST_LIMIT_MS, async (deadline) => {
      const response = await postForm(
        url,
        new URLSearchParams({ ...form, ...clientFields(context) }),
        context,
        deadline,
      )
      return response && { status: response.status, ok: response.ok, body: await readObject(response) }
    })
  const unanswered = (record: TokenLog) => {
    record("warn", { outcome: "no_response" })
    return new CliError("outcome_unknown", `${provider.name} did not answer the sign-in; ${again}`, {
      reason: "oauth.no-response",
    })
  }
  const unavailable = (record: TokenLog, status: number) => {
    record("warn", { outcome: "rejected", status })
    return new CliError("provider_unavailable", `${provider.name} sign-in failed (HTTP ${status})`, {
      status,
      retryable: true,
      reason: "oauth.unavailable",
    })
  }
  const unusable = (record: TokenLog, status: number) => {
    record("error", { outcome: "invalid_response", status })
    return new CliError("invalid_response", `${provider.name} returned an answer the sign-in cannot use; ${again}`, {
      reason: "oauth.invalid-response",
    })
  }
  const refused = (record: TokenLog, answer: Answer, error: string) => {
    record("warn", { outcome: "rejected", status: answer.status })
    return refusalOf(error, provider.name, again) ?? unusable(record, answer.status)
  }

  const issue = tokenLog(provider, "device_code", context)
  const asked = await call(provider.deviceUrl, options.scopes.length ? { scope: options.scopes.join(" ") } : {})
  if (signal?.aborted) throw cancelled()
  if (!asked) throw unanswered(issue)
  if (asked.status === 429 || asked.status >= 500) throw unavailable(issue, asked.status)
  const issuedError = asked.body && oauthErrorOf(asked.body)
  // Any other refusal of the very first request is about the app: its id, or device sign-in turned off.
  if (!asked.ok) {
    issue("warn", { outcome: "rejected", status: asked.status })
    throw (
      (issuedError && refusalOf(issuedError, provider.name, again)) ??
      new CliError("configuration_error", `${provider.name} refused this app's sign-in (HTTP ${asked.status})`, {
        reason: "sign-in.client-rejected",
        status: asked.status,
      })
    )
  }
  if (issuedError) throw refused(issue, asked, issuedError)
  const deviceCode = text(asked.body?.device_code)
  const userCode = text(asked.body?.user_code)
  // Google names it verification_url.
  const verificationUri = https(asked.body?.verification_uri) ?? https(asked.body?.verification_url)
  const lifeS = positive(asked.body?.expires_in)
  if (!deviceCode || !userCode || !verificationUri || !lifeS) throw unusable(issue, asked.status)
  issue("info", { outcome: "issued", status: asked.status })
  const complete = https(asked.body?.verification_uri_complete)
  const codeEnds = now() + lifeS * 1000
  const expiresAt = Math.min(codeEnds, options.endsBy ?? Number.POSITIVE_INFINITY)
  await options.show({
    userCode,
    verificationUri,
    ...(complete ? { verificationUriComplete: complete } : {}),
    expiresAt,
  })

  const poll = tokenLog(provider, "device_code_poll", context)
  let intervalS = positive(asked.body?.interval) ?? DEFAULT_INTERVAL_S
  for (;;) {
    if (now() + intervalS * 1000 > expiresAt) {
      poll("warn", { outcome: "expired" })
      if (expiresAt < codeEnds)
        throw new CliError(
          "timeout",
          `the run's time limit ended before the ${provider.name} code was entered; ${again} with a longer --timeout`,
          { reason: "oauth.timeout" },
        )
      throw refusalOf("expired_token", provider.name, again) as CliError
    }
    await sleep(intervalS * 1000, signal).catch(() => {
      throw cancelled()
    })
    if (signal?.aborted) throw cancelled()
    const answer = await call(provider.tokenUrl, { grant_type: DEVICE_GRANT, device_code: deviceCode })
    if (signal?.aborted) throw cancelled()
    if (!answer) throw unanswered(poll)
    const error = answer.body && oauthErrorOf(answer.body)
    if (error === "authorization_pending") continue
    if (error === "slow_down") {
      poll("info", { outcome: "slow_down", status: answer.status })
      intervalS = Math.max(intervalS + SLOW_DOWN_S, positive(answer.body?.interval) ?? 0)
      continue
    }
    if (answer.status === 429 || answer.status >= 500) throw unavailable(poll, answer.status)
    if (error) throw refused(poll, answer, error)
    if (!answer.ok || !answer.body) throw unusable(poll, answer.status)
    if (!text(answer.body.refresh_token)) {
      poll("error", { outcome: "no_refresh_token", status: answer.status })
      throw new CliError(
        "configuration_error",
        `${provider.name} gave a sign-in that cannot be renewed; the app must issue user tokens that expire, with a ` +
          "refresh token",
        { reason: "sign-in.client-rejected" },
      )
    }
    return tokenSetOf(provider, answer.body, context, poll, answer.status)
  }
}
