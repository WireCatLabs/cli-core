import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import type { Command } from "commander"
import { describe, expect, it } from "vitest"
import { scheduleFile } from "../../background/schedules.js"
import type { Ran, ServerSystem } from "../../background/system.js"
import { baseContext } from "../context.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { scheduleCommandFor } from "./schedule-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }

const gated = (pending: () => number, { fails = false } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "schedule-recordings-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  // Answers with what it read on stdin: the host's input for the run.
  writeFileSync(
    join(bin, "claude"),
    fails
      ? "#!/bin/sh\n/bin/cat >/dev/null\nexit 1\n"
      : `#!/bin/sh\ninput=$(/bin/cat)\nprintf '{"type":"result","result":"%s","total_cost_usd":0}' "$input"\n`,
  )
  chmodSync(join(bin, "claude"), 0o755)
  const env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    CHAT_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "m.db"),
    PATH: bin,
    CHAT_PROFILE: "default",
  }
  const system: ServerSystem = {
    platform: "linux",
    uid: 501,
    entry: ["/opt/node", "/opt/chat/bin/chat.js"],
    run: async (): Promise<Ran> => ({ code: 0, stdout: "", stderr: "" }),
    spawn: () => 0,
    pause: async () => {},
  }
  const resolveSettings = settingsFor(app).resolveSettings
  const asked: string[] = []
  const host = {
    app,
    context: (command: Command) => {
      const base = baseContext(command, resolveSettings)
      return { ...base, profile: base.settings.profile }
    },
    pendingRecordings: async (_command: Command, schedule: { name: string }) => {
      asked.push(schedule.name)
      return pending()
    },
    agentInput: async () => `${pending()} steps wait`,
  }
  const call = async (argv: string[]) => {
    const streams = captureStreams()
    const code = await run(
      [...argv, "--json"],
      { app, commands: () => [scheduleCommandFor(host)] },
      { streams, env, system },
    )
    return { code, out: streams.stdout.join(""), err: streams.stderr.join("") }
  }
  const add = (...flags: string[]) =>
    call(["default", "schedule", "agent", "recordings-agent", "claude", "p", "--every", "5m", ...flags])
  const file = scheduleFile(env.CHAT_STATE_DIR, "recordings-agent")
  const last = () => JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8"))
  return { asked, call, add, file, last }
}

describe.runIf(process.platform !== "win32")("an agent gated on pending recording steps", () => {
  it("may check every 5 minutes only with the gate, and starts only when a step waits for it", async () => {
    let pending = 0
    const { asked, call, add, file, last } = gated(() => pending)
    expect((await add()).code).not.toBe(0)
    const added = await add("--on-pending-recordings")
    expect(added.code, added.err).toBe(0)
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ when: { every: 5 }, onPendingRecordings: true })

    await call(["schedule", "exec", file])
    expect(existsSync(join(file, "..", "last.json")) && last().exit_code !== undefined).toBe(false)
    const byHand = await call(["schedule", "run", "recordings-agent"])
    expect(JSON.parse(byHand.out).item).toMatchObject({ skipped: true, reason: "recordings.none-pending" })

    pending = 1
    expect((await call(["schedule", "run", "recordings-agent"])).code).toBe(0)
    expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("1 steps wait")
    expect(asked.length).toBeGreaterThanOrEqual(3)
  })

  it("does not pay again for the same waiting steps after a run that ended well", async () => {
    const { call, add, file, last } = gated(() => 2)
    expect((await add("--on-pending-recordings")).code).toBe(0)
    expect((await call(["schedule", "exec", file])).code).toBe(0)
    expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("2 steps wait")
    await call(["schedule", "exec", file])
    expect(last().skipped).toMatchObject({ reason: "recordings.same-input" })
  })

  it("stops paying for the same waiting steps after three failed runs, and says how to run it by hand", async () => {
    const { call, add, file, last } = gated(() => 1, { fails: true })
    expect((await add("--on-pending-recordings")).code).toBe(0)
    for (const _ of [1, 2, 3]) await call(["schedule", "exec", file])
    expect(last()).toMatchObject({ failures: 3 })
    await call(["schedule", "exec", file])
    expect(last()).toMatchObject({
      failures: 3,
      skipped: { reason: "recordings.same-input", why: expect.stringContaining("schedule run recordings-agent") },
    })
  })
})
