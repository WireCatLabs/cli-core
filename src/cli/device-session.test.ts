import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams, type KeyringStore } from "@wirecat/cli-base"
import { memoryKeyring } from "@wirecat/cli-base/testing"
import type { Command } from "commander"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type FakeDeviceFlowOptions, fakeDeviceFlow } from "../oauth/testing/device-flow.js"
import { runsDirFor } from "../runs/run.js"
import { devicePreset, type OAuthSessionOptions, oauthKeeper, oauthPreset } from "./oauth-session.js"
import { run } from "./program.js"
import { settingsFor } from "./settings.js"
import { oauthSessionCommand } from "./shared-command-exports.js"

const app = { command: "hub", appName: "hub-cli", envPrefix: "HUB", description: "synthetic", version: "1.0.0" }
const ACCOUNT = "oauth:hub:personal"

// Every test folder is a moved run; only this switch reaches the owner's own run, which refreshes.
const owner = vi.hoisted(() => ({ run: false }))
vi.mock("@wirecat/cli-base", async (original) => {
  const base = await original<typeof import("@wirecat/cli-base")>()
  return {
    ...base,
    isMovedRun: (options: Parameters<typeof base.isMovedRun>[0]) => !owner.run && base.isMovedRun(options),
  }
})

const roots: string[] = []
afterEach(() => {
  owner.run = false
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const filesUnder = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true })
        .map((name) => join(dir, String(name)))
        .filter((path) => statSync(path).isFile())
    : []

const setup = (
  flow: FakeDeviceFlowOptions = {},
  {
    keyring = memoryKeyring(),
    more = {},
    tty = false,
    ownFetch = true,
  }: { keyring?: KeyringStore; more?: Partial<OAuthSessionOptions>; tty?: boolean; ownFetch?: boolean } = {},
) => {
  const root = mkdtempSync(join(tmpdir(), "device-session-"))
  roots.push(root)
  mkdirSync(join(root, "config"), { recursive: true })
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, "xdg"),
    HUB_STATE_DIR: join(root, "state"),
    HUB_CONFIG_DIR: join(root, "config"),
    HUB_CACHE_DIR: join(root, "cache"),
  }
  const server = fakeDeviceFlow({ accessExpiresIn: 28_800, refreshExpiresIn: 15_897_600, ...flow })
  const preset = () =>
    devicePreset({
      id: "hub",
      name: "Hub",
      client: { clientId: "public-client", source: "constants" },
      deviceUrl: server.deviceUrl,
      tokenUrl: server.tokenUrl,
      scopes: [],
      rotating: true,
    })
  const verified: string[] = []
  const opened: string[] = []
  const slept: number[] = []
  const stdin = new PassThrough()
  const environment = (streams: ReturnType<typeof captureStreams>) =>
    ({
      streams,
      tty,
      env,
      keyring,
      ...(ownFetch ? { fetch: server.fetch } : {}),
      stdin,
      sleep: async (ms: number) => void slept.push(ms),
      openBrowser: async (url: string, _command?: Command) => void opened.push(url),
    }) as never
  const cli = async (argv: string[]) => {
    const streams = captureStreams()
    const code = await run(
      argv,
      {
        app,
        commands: () => [
          oauthSessionCommand({
            app,
            resolveSettings: settingsFor(app).resolveSettings,
            providerId: "hub",
            service: "Hub",
            signIn: "device",
            preset,
            verify: async (_command, accessToken) => {
              verified.push(accessToken)
              return { id: "user-1", account: { login: "octocat" } }
            },
            ...more,
          }),
        ],
      },
      environment(streams),
    )
    const out = streams.stdout.join("")
    const err = streams.stderr.join("")
    const lines = err
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return {
      code,
      out,
      err,
      json: out.startsWith("{") ? JSON.parse(out) : undefined,
      steps: lines.filter((line) => typeof line.event === "string"),
      error: lines.find((line) => line.error)?.error as Record<string, unknown> | undefined,
    }
  }
  const entry = () => {
    const raw = keyring.get("hub-cli", ACCOUNT)
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
  }
  return { cli, server, keyring, env, entry, verified, opened, slept, stdin, preset }
}

const expiredEntry = (refreshToken: string) =>
  JSON.stringify({
    version: 1,
    provider: "hub",
    clientId: "public-client",
    clientSource: "constants",
    accessToken: "synthetic-access-old",
    refreshToken,
    expiresAt: Date.UTC(2020, 0, 1),
    scopes: [],
  })

describe("oauthSessionCommand with a device sign-in", () => {
  it("under --json tells the page, then the code with its link, and keeps both tokens and their ends", async () => {
    const { cli, server, entry, slept, verified } = setup({ polls: ["pending", "slow_down", "approved"] })
    const started = await cli(["personal", "session", "start", "--json"])
    expect(started.error).toBeUndefined()
    expect(started.json.item).toMatchObject({ profile: "personal", signed_in: true, login: "octocat" })
    expect(started.steps.map((step) => step.event)).toEqual(["open_url", "pairing_code"])
    expect(started.steps[0]).toMatchObject({ url: server.verificationUri })
    expect(started.steps[1]).toMatchObject({
      code: server.userCode,
      url: server.verificationUri,
      where: `Open ${server.verificationUri} and enter it there`,
    })
    expect(Date.parse(String(started.steps[1]?.expires_at))).toBeGreaterThan(Date.now())
    expect(slept).toEqual([5_000, 5_000, 10_000])
    expect(verified).toEqual(["synthetic-access-1"])
    expect(entry()).toMatchObject({
      provider: "hub",
      clientId: "public-client",
      clientSource: "constants",
      refreshToken: "synthetic-refresh-1",
      expiresAt: expect.any(Number),
      refreshExpiresAt: expect.any(Number),
    })
    expect(entry()).not.toHaveProperty("clientSecret")
    expect(server.calls.some(({ form }) => form.has("client_secret"))).toBe(false)
    expect(started.out).not.toContain(server.userCode)
    expect(`${started.out}${started.err}`).not.toMatch(/synthetic-(access|refresh|device-code)/)

    const status = await cli(["personal", "session", "status", "--json"])
    expect(status.json.item).toMatchObject({ state: "saved", refresh_expires_at: expect.any(String) })
  })

  it("shows and waits only as long as the run's --timeout, and names it when that ends the wait", async () => {
    const { cli } = setup({ polls: ["pending"] })
    const before = Date.now()
    // Shorter than the 5 s poll interval, so the wait ends before the first poll and the test waits for nothing.
    const ended = await cli(["personal", "session", "start", "--json", "--timeout", "3s"])
    const shown = Date.parse(String(ended.steps.find((step) => step.event === "pairing_code")?.expires_at))
    expect(shown).toBeLessThanOrEqual(Date.now() + 3_000)
    expect(shown).toBeGreaterThanOrEqual(before)
    expect(ended.error).toMatchObject({ reason: "oauth.timeout" })
    expect(String(ended.error?.message)).toContain("--timeout")
  })

  it("at a terminal shows the code before the page, and opens the page on Enter", async () => {
    const { cli, server, opened, stdin } = setup({ polls: ["pending", "approved"] }, { tty: true })
    stdin.write("\n")
    const started = await cli(["personal", "session", "start"])
    expect(started.code).toBe(0)
    const code = started.err.indexOf(server.userCode)
    const page = started.err.indexOf(server.verificationUri)
    expect(code).toBeGreaterThanOrEqual(0)
    expect(page).toBeGreaterThan(code)
    expect(started.err).toContain("Press Enter to open")
    expect(started.err).toContain("15 minutes")
    expect(started.steps).toEqual([])
    expect(opened).toEqual([server.verificationUri])
  })

  it("with --no-browser only prints the page", async () => {
    const { cli, server, opened, stdin } = setup({}, { tty: true })
    stdin.write("\n")
    const started = await cli(["personal", "session", "start", "--no-browser"])
    expect(started.code).toBe(0)
    expect(started.err).toContain(server.verificationUri)
    expect(started.err).not.toContain("Press Enter")
    expect(opened).toEqual([])
  })

  it.each([
    ["denied", "oauth.declined"],
    ["expired", "oauth.timeout"],
    ["disabled", "sign-in.client-rejected"],
  ] as const)("keeps nothing when the wait ends %s (%s), and no run record holds a code", async (poll, reason) => {
    const { cli, server, entry, env } = setup({ polls: ["pending", poll] })
    const failed = await cli(["personal", "session", "start", "--json"])
    expect(failed.error).toMatchObject({ reason })
    expect(entry()).toBeUndefined()
    const records = filesUnder(runsDirFor(app, env))
    expect(records.length).toBeGreaterThan(0)
    for (const record of records) {
      const text = readFileSync(record, "utf8")
      expect(text).not.toContain(server.userCode)
      expect(text).not.toContain(server.deviceCode)
    }
  })

  it("refreshes before expiry and keeps the rotated refresh token", async () => {
    owner.run = true
    const { cli, entry, verified } = setup({ accessExpiresIn: 1 })
    expect((await cli(["personal", "session", "start", "--json"])).code).toBe(0)
    const checked = await cli(["personal", "session", "status", "--check", "--json"])
    expect(checked.error).toBeUndefined()
    expect(verified).toEqual(["synthetic-access-1", "synthetic-access-2"])
    expect(entry()).toMatchObject({ refreshToken: "synthetic-refresh-2" })
  })

  it("a refused refresh asks for a new sign-in (oauth.expired)", async () => {
    owner.run = true
    const keyring = memoryKeyring({ [`hub-cli:${ACCOUNT}`]: expiredEntry("synthetic-refresh-revoked") })
    const { cli } = setup({ refresh: "refuse" }, { keyring })
    const checked = await cli(["personal", "session", "status", "--check", "--json"])
    expect(checked.error).toMatchObject({ code: "authentication_error", reason: "oauth.expired" })
    expect(String(checked.error?.message)).toContain("hub personal session start")
  })

  it("never refreshes the owner's rotating sign-in in a run with moved folders", async () => {
    const owners = expiredEntry("owner-refresh")
    const keyring = memoryKeyring({ [`hub-cli:${ACCOUNT}`]: owners })
    const { cli, server, preset, env } = setup({}, { keyring })
    const checked = await cli(["personal", "session", "status", "--check", "--json"])
    expect(checked.error).toMatchObject({ reason: "oauth.moved-rotating" })
    const keeper = oauthKeeper({ app, providerId: "hub", profile: "personal", preset: preset(), env, keyring })
    await expect(keeper.accessToken()).rejects.toMatchObject({ details: { reason: "oauth.moved-rotating" } })
    expect(server.calls).toEqual([])
    expect(keyring.get("hub-cli", ACCOUNT)).toBe(owners)
  })

  it("gives a CLI's request path the same keeper, which refreshes the owner's sign-in", async () => {
    owner.run = true
    const { cli, server, preset, env, keyring } = setup({ accessExpiresIn: 1 })
    expect((await cli(["personal", "session", "start", "--json"])).code).toBe(0)
    const keeper = oauthKeeper({
      app,
      providerId: "hub",
      profile: "personal",
      preset: preset(),
      env,
      keyring,
      fetch: server.fetch,
    })
    expect(await keeper.accessToken()).toBe("synthetic-access-2")
  })

  it("reaches the device and the token hosts when no fetch is given", async () => {
    const { cli, server } = setup(
      {
        deviceUrl: "https://device.provider.test/device/code",
        tokenUrl: "https://login.provider.test/oauth/access_token",
      },
      { ownFetch: false },
    )
    const hosts: string[] = []
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      hosts.push(new URL(String(url)).hostname)
      return server.fetch(url, init)
    })
    const started = await cli(["personal", "session", "start", "--json"])
    expect(started.error).toBeUndefined()
    expect([...new Set(hosts)]).toEqual(["device.provider.test", "login.provider.test"])
  })

  it("says device sign-in in its help, and refuses a preset of the other kind", async () => {
    const help = await setup().cli(["personal", "session", "start", "--help"])
    expect(help.out).toContain("enter the code this shows on Hub's page")
    expect(help.out).not.toContain("in the browser")
    const { cli: browserPreset } = setup(
      {},
      {
        more: {
          preset: () =>
            oauthPreset(
              {
                authorizationUrl: "https://login.provider.test/authorize",
                tokenUrl: "https://login.provider.test/t",
                scopes: {},
              },
              { id: "hub", name: "Hub", client: { clientId: "c" }, scopes: [], redirect: { kind: "loopback" } },
            ),
        },
      },
    )
    const refused = await browserPreset(["personal", "session", "start", "--json"])
    expect(refused.error).toMatchObject({ code: "configuration_error" })
  })
})
