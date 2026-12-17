import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError, CREDENTIALS_UNREACHABLE, captureStreams } from "@wirecat/cli-base"
import { logRecordSchema } from "@wirecat/cli-base/standards"
import { expectRegisteredEvents } from "@wirecat/cli-base/testing"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import type { MessageEvent } from "../../domain/models.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { CORE_LOG_EVENTS } from "../../runs/log-events.js"
import { listRuns, runsDirFor } from "../../runs/run.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { serveCommand } from "./serve-command.js"
import {
  isLockedKeyring,
  KEYRING_LONGEST_WAIT_MS,
  keyringBackoff,
  keyringOutOfReach,
  sessionBusGap,
} from "./serve-keyring.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "serve-keyring-"))
  return {
    root,
    lock: join(root, "state", "serve", "default.lock"),
    env: {
      CHAT_PROFILE: "default",
      CHAT_STATE_DIR: join(root, "state"),
      MESSAGING_STORE: join(root, "m.db"),
      // A session bus that is there, so a locked keyring is what serve waits on; no test reaches it.
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "bus")}`,
    } as NodeJS.ProcessEnv,
  }
}

const locked = () =>
  new CliError("provider_unavailable", "the OS keyring is locked or did not answer", {
    reason: CREDENTIALS_UNREACHABLE,
  })

/** A messenger whose connect throws what `failures` hands it, in order, and then listens until stopped. */
const serve = async ({
  env,
  failures,
  signal,
  onFailure = () => {},
  onListening = () => {},
  backoff = () => 1,
  dropsAt,
}: {
  /** The attempt whose connection listens and then loses the keyring. */
  dropsAt?: number
  env: NodeJS.ProcessEnv
  failures: Error[]
  signal: AbortSignal
  backoff?: (attempt: number) => number
  onFailure?: (attempt: number) => void
  onListening?: () => void
}) => {
  let attempt = 0
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect: async () => {
      const failure = failures[attempt]
      attempt += 1
      if (failure) {
        onFailure(attempt)
        throw failure
      }
      return {
        self: () => "500",
        close: async () => {},
        watch: async (_onEvent: (event: MessageEvent) => void, stop: AbortSignal, onReady?: () => void) => {
          onReady?.()
          if (attempt === dropsAt) throw locked()
          onListening()
          await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))
        },
      } as unknown as MessengerAdapter
    },
    chatArgument: "a chat",
  }
  const streams = captureStreams()
  const code = await run(
    ["serve", "--json"],
    { app, commands: () => [serveCommand(messenger)] },
    { streams, tty: false, env, signal, keyringBackoff: backoff },
  )
  // The error envelope a failed serve ends with is not a log record.
  const records = streams.stderr
    .map((line) => JSON.parse(line))
    .filter((line) => !("error" in line))
    .map((line) => v.parse(logRecordSchema, line))
  return { code, stderr: streams.stderr, records, attempts: attempt }
}

const codes = (records: { attributes?: Record<string, unknown> }[]) =>
  records.map((record) => record.attributes?.code).filter((code) => code !== undefined)

describe("serve and a locked keyring", () => {
  it("**stays up, says so once, and connects by itself** once the keyring answers", async () => {
    const { env, lock } = setup()
    const stop = new AbortController()
    const lockWhileWaiting: unknown[] = []

    const { code, records, stderr, attempts } = await serve({
      env,
      failures: [locked(), locked(), locked()],
      signal: stop.signal,
      onFailure: (attempt) => {
        if (attempt === 2) lockWhileWaiting.push(JSON.parse(readFileSync(lock, "utf8")))
      },
      onListening: () => {
        lockWhileWaiting.push(JSON.parse(readFileSync(lock, "utf8")))
        setTimeout(() => stop.abort(), 5)
      },
    })

    expect(code).toBe(0)
    expect(attempts).toBe(4)
    // Once on entering the wait and once on leaving it, not on each of the three looks.
    expect(codes(records)).toEqual(["keyring_waiting", "keyring_unlocked", "listening"])
    expect(records[0]).toMatchObject({
      severity: "warn",
      attributes: { event: "serve.warning", code: "keyring_waiting", error_code: CREDENTIALS_UNREACHABLE },
    })
    expect(lockWhileWaiting[0]).toMatchObject({
      pid: process.pid,
      waiting: { reason: CREDENTIALS_UNREACHABLE, since: expect.any(String) },
    })
    expect(lockWhileWaiting[0]).not.toHaveProperty("listeningAt")
    expect(lockWhileWaiting[1]).toMatchObject({ listeningAt: expect.any(String) })
    expect(lockWhileWaiting[1]).not.toHaveProperty("waiting")
    expectRegisteredEvents(stderr, CORE_LOG_EVENTS)
    expect(existsSync(lock)).toBe(false)
  })

  it("waits too when the keyring is lost after it listened, and listens again", async () => {
    const { env, lock } = setup()
    const stop = new AbortController()

    const { code, records, attempts } = await serve({
      env,
      failures: [],
      dropsAt: 1,
      signal: stop.signal,
      onListening: () => {
        setTimeout(() => stop.abort(), 5)
      },
    })

    expect(code).toBe(0)
    expect(attempts).toBe(2)
    expect(codes(records)).toEqual(["listening", "keyring_waiting", "keyring_unlocked", "listening"])
    expect(existsSync(lock)).toBe(false)
  })

  it("ends at once when stopped while it waits, and frees its lock", async () => {
    const { env, lock } = setup()
    const stop = new AbortController()

    const failures = Array.from({ length: 1_000 }, locked)
    const { code, attempts } = await serve({
      env,
      failures,
      signal: stop.signal,
      onFailure: (attempt) => {
        if (attempt === 3) stop.abort()
      },
    })

    expect(code).toBe(0)
    expect(attempts).toBe(3)
    expect(existsSync(lock)).toBe(false)
  })

  it("keeps a new wait's first failure after it connected, and any other failure while it waits", async () => {
    const dropped = setup()
    const stop = new AbortController()
    const again = await serve({
      env: dropped.env,
      failures: [locked(), locked()],
      dropsAt: 3,
      signal: stop.signal,
      onListening: () => {
        setTimeout(() => stop.abort(), 5)
      },
    })
    expect(again.code).toBe(0)
    expect(listRuns(runsDirFor(app, dropped.env)).filter((one) => one.status === "failed")).toHaveLength(2)

    const revoked = setup()
    const ended = await serve({
      env: revoked.env,
      failures: [locked(), locked(), new CliError("authentication_error", "ended", { reason: "login.revoked" })],
      signal: new AbortController().signal,
    })
    expect(ended.code).not.toBe(0)
    expect(listRuns(runsDirFor(app, revoked.env)).filter((one) => one.status === "failed")).toHaveLength(2)
  })

  it("waits when the bus goes away after it connected: it comes back at the next login", async () => {
    const { env } = setup()
    const stop = new AbortController()

    const { code, records } = await serve({
      env: { ...env, DBUS_SESSION_BUS_ADDRESS: undefined, XDG_RUNTIME_DIR: undefined },
      failures: [],
      dropsAt: 1,
      signal: stop.signal,
      onListening: () => {
        setTimeout(() => stop.abort(), 5)
      },
    })

    expect(code).toBe(0)
    expect(codes(records)).toEqual(["listening", "keyring_waiting", "keyring_unlocked", "listening"])
  })

  it("keeps one failed run for a waiting period, not one for each look", async () => {
    const { env } = setup()
    const stop = new AbortController()

    const { code, attempts } = await serve({
      env,
      failures: [locked(), locked(), locked()],
      signal: stop.signal,
      onListening: () => {
        setTimeout(() => stop.abort(), 5)
      },
    })

    expect(code).toBe(0)
    expect(attempts).toBe(4)
    const failed = listRuns(runsDirFor(app, env)).filter((one) => one.status === "failed")
    expect(failed).toHaveLength(1)
  })

  // Elsewhere the keyring is not reached over a session bus; `sessionBusGap` below covers every platform.
  it.runIf(process.platform === "linux")("ends at once, saying why, when it runs with no session bus", async () => {
    const { env, lock } = setup()
    const noBus = { ...env, DBUS_SESSION_BUS_ADDRESS: undefined, XDG_RUNTIME_DIR: undefined }

    const { code, attempts, records, stderr } = await serve({
      env: noBus,
      failures: [locked(), locked()],
      signal: new AbortController().signal,
    })

    expect(code).not.toBe(0)
    expect(attempts).toBe(1)
    expect(codes(records)).not.toContain("keyring_waiting")
    const error = JSON.parse(stderr.find((line) => line.includes('"error"')) ?? "{}").error
    expect(error).toMatchObject({ code: "configuration_error", reason: "serve.no-session-bus" })
    expect(error.message).toContain("XDG_RUNTIME_DIR")
    expect(existsSync(lock)).toBe(false)
  })

  it("still fails on a login that is not valid, without waiting", async () => {
    const { env, lock } = setup()

    const { code, attempts, records } = await serve({
      env,
      failures: [new CliError("authentication_error", "Telegram ended this login", { reason: "login.revoked" })],
      signal: new AbortController().signal,
    })

    expect(code).not.toBe(0)
    expect(attempts).toBe(1)
    expect(codes(records)).not.toContain("keyring_waiting")
    expect(existsSync(lock)).toBe(false)
  })

  it("a stop ends a long pause at once", async () => {
    const { env, lock } = setup()
    const stop = new AbortController()
    const before = Date.now()

    const { code, attempts } = await serve({
      env,
      failures: Array.from({ length: 10 }, locked),
      signal: stop.signal,
      backoff: () => 60_000,
      onFailure: () => setTimeout(() => stop.abort(), 5),
    })

    expect(code).toBe(0)
    expect(attempts).toBe(1)
    expect(Date.now() - before).toBeLessThan(10_000)
    expect(existsSync(lock)).toBe(false)
  })
})

describe("keyringBackoff", () => {
  it("doubles from 30 s and stops at 5 min", () => {
    expect([0, 1, 2, 3, 4, 10].map(keyringBackoff)).toEqual([
      30_000,
      60_000,
      120_000,
      240_000,
      KEYRING_LONGEST_WAIT_MS,
      KEYRING_LONGEST_WAIT_MS,
    ])
  })

  it("tells a missing or disabled session bus from a locked keyring, on Linux only", () => {
    const linux = { platform: "linux" as const, exists: (path: string) => path === "/run/user/1000/bus" }
    expect(sessionBusGap({ XDG_RUNTIME_DIR: "/run/user/1000" }, linux)).toBeUndefined()
    expect(sessionBusGap({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus" }, linux)).toBeUndefined()
    expect(sessionBusGap({}, linux)).toBe("no_session_bus")
    expect(sessionBusGap({ XDG_RUNTIME_DIR: "/run/user/1001" }, linux)).toBe("no_session_bus")
    expect(sessionBusGap({ DBUS_SESSION_BUS_ADDRESS: "disabled:", XDG_RUNTIME_DIR: "/run/user/1000" }, linux)).toBe(
      "session_bus_disabled",
    )
    expect(sessionBusGap({}, { platform: "darwin" })).toBeUndefined()
    expect(keyringOutOfReach("chat", {}, { platform: "darwin" })).toBeUndefined()
    expect(keyringOutOfReach("chat", { XDG_RUNTIME_DIR: "/run/user/1001" }, linux)?.message).toContain(
      "/run/user/1001/bus does not exist",
    )
  })

  it("knows a locked keyring from other failures", () => {
    expect(isLockedKeyring(locked())).toBe(true)
    expect(isLockedKeyring(new CliError("provider_unavailable", "down"))).toBe(false)
    expect(isLockedKeyring(new Error("credentials.unreachable"))).toBe(false)
  })
})
