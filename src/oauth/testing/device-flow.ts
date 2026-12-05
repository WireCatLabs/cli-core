/** What one poll of the token endpoint answers before the person approves, or how the wait ends. @experimental */
export type FakeDevicePoll = "pending" | "slow_down" | "approved" | "expired" | "denied" | "disabled"

/** @experimental */
export interface FakeDeviceFlowOptions {
  deviceUrl?: string
  tokenUrl?: string
  /** The polls in order; the last one repeats. `["approved"]` by default. */
  polls?: readonly FakeDevicePoll[]
  /** The code's life in seconds; GitHub's is 900. */
  expiresIn?: number
  interval?: number
  /** The interval a `slow_down` answer names; RFC 8628 adds 5 s, and GitHub sends the new value. */
  slowDownInterval?: number
  /** GitHub answers its errors with 200; RFC 8628 says 400. */
  errorStatus?: 200 | 400
  /** Access token's life in seconds; `undefined` leaves `expires_in` out. */
  accessExpiresIn?: number
  refreshExpiresIn?: number
  /** `rotate` (GitHub: each refresh token works once) or `refuse` (revoked, uninstalled). */
  refresh?: "rotate" | "refuse"
  scope?: string
}

/** @experimental */
export interface FakeDeviceFlow {
  fetch: typeof fetch
  /** Every request, the form it sent; a test reads `client_id` or `grant_type` here. */
  calls: { url: string; form: URLSearchParams }[]
  readonly userCode: string
  readonly deviceCode: string
  deviceUrl: string
  tokenUrl: string
  verificationUri: string
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

/**
 * An RFC 8628 device-authorization server as a `fetch`, GitHub's flavour by default, so no test reaches the network:
 * the device code, the polls a test scripts, then tokens and refreshes that rotate, a used refresh token refused.
 * @experimental
 */
export const fakeDeviceFlow = (options: FakeDeviceFlowOptions = {}): FakeDeviceFlow => {
  const deviceUrl = options.deviceUrl ?? "https://login.provider.test/device/code"
  const tokenUrl = options.tokenUrl ?? "https://login.provider.test/oauth/access_token"
  const verificationUri = "https://login.provider.test/device"
  const userCode = "WDJB-MJHT"
  const deviceCode = "synthetic-device-code-3584d83530557fdd1f46af8289938c8ef79f9dc5"
  const polls = options.polls ?? ["approved"]
  const errorStatus = options.errorStatus ?? 200
  const calls: FakeDeviceFlow["calls"] = []
  let polled = 0
  let issued = 0
  let live: string | undefined
  const error = (code: string, extra: Record<string, unknown> = {}) =>
    Response.json({ error: code, error_description: `synthetic ${code}`, ...extra }, { status: errorStatus })
  const tokens = () => {
    issued += 1
    live = `synthetic-refresh-${issued}`
    return Response.json({
      access_token: `synthetic-access-${issued}`,
      token_type: "bearer",
      scope: options.scope ?? "",
      refresh_token: live,
      ...(options.accessExpiresIn === undefined ? {} : { expires_in: options.accessExpiresIn }),
      ...(options.refreshExpiresIn === undefined ? {} : { refresh_token_expires_in: options.refreshExpiresIn }),
    })
  }
  const answer = async (url: string, form: URLSearchParams): Promise<Response> => {
    if (url === deviceUrl)
      return Response.json({
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        expires_in: options.expiresIn ?? 900,
        interval: options.interval ?? 5,
      })
    if (url !== tokenUrl) return new Response("not found", { status: 404 })
    const grant = form.get("grant_type")
    if (grant === "refresh_token") {
      if (options.refresh === "refuse" || form.get("refresh_token") !== live) return error("bad_refresh_token")
      return tokens()
    }
    if (grant !== DEVICE_GRANT) return error("unsupported_grant_type")
    if (form.get("device_code") !== deviceCode) return error("incorrect_device_code")
    const poll = polls[Math.min(polled, polls.length - 1)]
    polled += 1
    switch (poll) {
      case "pending":
        return error("authorization_pending")
      case "slow_down":
        return error("slow_down", { interval: options.slowDownInterval ?? (options.interval ?? 5) + 5 })
      case "expired":
        return error("expired_token")
      case "denied":
        return error("access_denied")
      case "disabled":
        return error("device_flow_disabled")
      default:
        return tokens()
    }
  }
  return {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const form = new URLSearchParams(String(init?.body ?? ""))
      calls.push({ url, form })
      return answer(url, form)
    }) as typeof fetch,
    calls,
    userCode,
    deviceCode,
    deviceUrl,
    tokenUrl,
    verificationUri,
  }
}
