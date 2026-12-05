import { describe, expect, it } from "vitest"
import { type DeviceCode, deviceAuthorize } from "./device.js"
import type { DeviceProvider } from "./provider.js"
import { requestTokens } from "./requests.js"
import { type FakeDeviceFlowOptions, fakeDeviceFlow } from "./testing/device-flow.js"

const START = Date.UTC(2026, 11, 5, 12)

const setup = (options: FakeDeviceFlowOptions = {}, endsBy?: number) => {
  const server = fakeDeviceFlow({ accessExpiresIn: 28_800, refreshExpiresIn: 15_897_600, ...options })
  const provider: DeviceProvider = {
    id: "hub",
    name: "Hub",
    deviceUrl: server.deviceUrl,
    tokenUrl: server.tokenUrl,
    client: { clientId: "public-client" },
  }
  let clock = START
  const slept: number[] = []
  const shown: DeviceCode[] = []
  const signIn = () =>
    deviceAuthorize({
      provider,
      scopes: ["repo:read"],
      fetch: server.fetch,
      signInCommand: "hub personal session start",
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
        clock += ms
      },
      show: (code) => void shown.push(code),
      ...(endsBy === undefined ? {} : { endsBy }),
    })
  return { server, provider, signIn, slept, shown }
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as Error & { code: string; details: Record<string, unknown> }
  }
  throw new Error("the sign-in did not fail")
}

describe("deviceAuthorize", () => {
  it("shows the code, polls at the interval, slows down when told and returns both tokens with their ends", async () => {
    const { server, signIn, slept, shown } = setup({ polls: ["pending", "slow_down", "approved"] })
    const tokens = await signIn()
    expect(shown).toEqual([
      { userCode: "WDJB-MJHT", verificationUri: server.verificationUri, expiresAt: START + 900_000 },
    ])
    expect(slept).toEqual([5_000, 5_000, 10_000])
    expect(tokens).toMatchObject({
      accessToken: "synthetic-access-1",
      refreshToken: "synthetic-refresh-1",
      expiresAt: START + 20_000 + 28_800_000,
      refreshExpiresAt: START + 20_000 + 15_897_600_000,
    })
    const [device, ...polls] = server.calls
    expect(Object.fromEntries(device?.form ?? [])).toEqual({ client_id: "public-client", scope: "repo:read" })
    expect(polls.map(({ form }) => Object.fromEntries(form))).toEqual(
      Array(3).fill({
        client_id: "public-client",
        device_code: server.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    )
  })

  it("adds 5 s on slow_down when the answer names no interval, as RFC 8628 says", async () => {
    const { signIn, slept } = setup({ polls: ["slow_down", "slow_down", "approved"], slowDownInterval: 0 })
    await signIn()
    expect(slept).toEqual([5_000, 10_000, 15_000])
  })

  it.each([
    ["expired", "timeout", "oauth.timeout"],
    ["denied", "authentication_error", "oauth.declined"],
    ["disabled", "configuration_error", "sign-in.client-rejected"],
  ] as const)("maps %s to %s (%s), never naming either code", async (poll, code, reason) => {
    for (const errorStatus of [200, 400] as const) {
      const { server, signIn } = setup({ polls: ["pending", poll], errorStatus })
      const error = await failure(signIn())
      expect(error).toMatchObject({ code, details: { reason } })
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(server.userCode)
      expect(error.message).not.toContain(server.deviceCode)
      expect(error.message).toContain("hub personal session start")
    }
  })

  it("stops polling once the code has expired, though the server keeps saying pending", async () => {
    const { signIn, slept } = setup({ polls: ["pending"], expiresIn: 30 })
    const error = await failure(signIn())
    expect(error).toMatchObject({ code: "timeout", details: { reason: "oauth.timeout" } })
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(30_000)
  })

  it("shows the run's own end when it comes before the code's", async () => {
    const { signIn, shown } = setup({ polls: ["approved"] }, START + 300_000)
    await signIn()
    expect(shown[0]?.expiresAt).toBe(START + 300_000)
  })

  it("refuses a device answer without a code or with a page that is not https", async () => {
    for (const body of [
      { device_code: "d", verification_uri: "https://x.test/device", expires_in: 900 },
      { device_code: "d", user_code: "U", verification_uri: "http://x.test/device", expires_in: 900 },
    ]) {
      const { provider } = setup()
      const error = await failure(
        deviceAuthorize({
          provider,
          scopes: [],
          fetch: (async () => Response.json(body)) as typeof fetch,
          signInCommand: "hub personal session start",
          show: () => {},
          sleep: async () => {},
        }),
      )
      expect(error).toMatchObject({ code: "invalid_response", details: { reason: "oauth.invalid-response" } })
    }
  })

  it("tells a busy provider from a refused app, whatever error the body names", async () => {
    const { provider } = setup()
    const code = { device_code: "d", user_code: "U", verification_uri: "https://x.test/device", expires_in: 900 }
    const run = (answers: Response[]) =>
      failure(
        deviceAuthorize({
          provider,
          scopes: [],
          fetch: (async () => answers.shift()) as typeof fetch,
          signInCommand: "hub personal session start",
          show: () => {},
          sleep: async () => {},
        }),
      )
    expect(await run([Response.json({ error: "Not Found" }, { status: 404 })])).toMatchObject({
      code: "configuration_error",
      details: { reason: "sign-in.client-rejected" },
    })
    expect(await run([Response.json({ error: "server_error" }, { status: 503 })])).toMatchObject({
      details: { reason: "oauth.unavailable", retryable: true },
    })
    expect(
      await run([Response.json(code), Response.json({ error: "temporarily_unavailable" }, { status: 503 })]),
    ).toMatchObject({ details: { reason: "oauth.unavailable" } })
  })

  it("says an app whose tokens never expire cannot keep the sign-in, rather than to sign in again", async () => {
    const { provider } = setup()
    const answers = [
      { device_code: "d", user_code: "U", verification_uri: "https://x.test/device", expires_in: 900 },
      { access_token: "a", token_type: "bearer", scope: "" },
    ]
    const error = await failure(
      deviceAuthorize({
        provider,
        scopes: [],
        fetch: (async () => Response.json(answers.shift())) as typeof fetch,
        signInCommand: "hub personal session start",
        show: () => {},
        sleep: async () => {},
      }),
    )
    expect(error).toMatchObject({ code: "configuration_error", details: { reason: "sign-in.client-rejected" } })
    expect(error.message).toContain("expire")
  })

  it("names the run's time limit when that ends the wait", async () => {
    const { signIn } = setup({ polls: ["pending"] }, START + 60_000)
    const error = await failure(signIn())
    expect(error).toMatchObject({ code: "timeout", details: { reason: "oauth.timeout" } })
    expect(error.message).toContain("--timeout")
  })

  it("takes Google's verification_url", async () => {
    const { provider } = setup()
    const shown: DeviceCode[] = []
    const answers = [
      { device_code: "d", user_code: "U", verification_url: "https://www.google.test/device", expires_in: 900 },
      { access_token: "a", refresh_token: "r", expires_in: 3600 },
    ]
    await deviceAuthorize({
      provider,
      scopes: [],
      fetch: (async () => Response.json(answers.shift())) as typeof fetch,
      signInCommand: "hub personal session start",
      show: (code) => void shown.push(code),
      sleep: async () => {},
    })
    expect(shown[0]?.verificationUri).toBe("https://www.google.test/device")
  })
})

describe("a refresh a provider refuses with 200", () => {
  it("is oauth.expired, as a 400 is, and a rotated refresh token keeps its own end", async () => {
    const { server, provider, signIn } = setup()
    const first = await signIn()
    const context = {
      fetch: server.fetch,
      client: provider.client,
      now: () => START,
      signInCommand: "hub personal session start",
      previous: first,
    }
    const second = await requestTokens(
      provider,
      { grant_type: "refresh_token", refresh_token: first.refreshToken },
      context,
    )
    expect(second).toMatchObject({
      refreshToken: "synthetic-refresh-2",
      refreshExpiresAt: START + 15_897_600_000,
    })
    expect(server.calls.at(-1)?.form.has("client_secret")).toBe(false)
    const used = await failure(
      requestTokens(provider, { grant_type: "refresh_token", refresh_token: first.refreshToken }, context),
    )
    expect(used).toMatchObject({ code: "authentication_error", details: { reason: "oauth.expired" } })
  })
})
