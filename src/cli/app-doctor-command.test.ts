import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { fakeRegistry, MEMO_MESSAGE, pnpmGlobal } from "../../test/deprecation.fixture.js"
import { appDoctorCommand } from "./app-doctor-command.js"
import { run } from "./program.js"
import { settingsFor } from "./settings.js"

const OWN = "@wirecat/files-cli"
const app = { command: "files", appName: "files-cli", envPrefix: "FILES", description: "A test", version: "1.0.0" }

const doctor = async (argv: string[], registry: ReturnType<typeof fakeRegistry>, extra: Command[] = []) => {
  const root = mkdtempSync(join(tmpdir(), "app-doctor-"))
  const env = { FILES_CONFIG_DIR: join(root, "config"), FILES_STATE_DIR: join(root, "state") }
  const scriptPath = pnpmGlobal(OWN, { "@wirecat/cli-memo": "0.157.0" })
  const streams = captureStreams()
  const code = await run(
    argv,
    {
      app,
      configuration: settingsFor(app),
      commands: () => [appDoctorCommand(app, settingsFor(app), { packageName: OWN }), ...extra],
    },
    { streams, tty: false, env, fetch: registry.fetch, scriptPath } as never,
  )
  return { code, answer: JSON.parse(streams.stdout[0] ?? "{}").item, stderr: streams.stderr }
}

describe("doctor and what npm deprecated", () => {
  it("**with --online, warns of a deprecated CLI installed beside it** and of its own deprecation", async () => {
    const registry = fakeRegistry({ "@wirecat/cli-memo": MEMO_MESSAGE, [OWN]: "files is now wcat" })
    const { code, answer, stderr } = await doctor(["doctor", "--online", "--json"], registry)
    expect(code).toBe(0)
    expect(answer.online.version).toEqual({ current: "1.0.0", latest: "2.0.0", newer: true })
    expect(answer.online.deprecated).toEqual([
      { package: OWN, installed: "1.0.0", message: "files is now wcat" },
      {
        package: "@wirecat/cli-memo",
        installed: "0.157.0",
        message: MEMO_MESSAGE,
        remove: "pnpm remove -g @wirecat/cli-memo",
      },
    ])
    expect(stderr).toEqual(
      expect.arrayContaining([
        "@wirecat/files-cli is deprecated on npm: files is now wcat",
        `@wirecat/cli-memo (installed 0.157.0) is deprecated on npm: ${MEMO_MESSAGE} — ` +
          "`pnpm remove -g @wirecat/cli-memo` removes it",
      ]),
    )
  })

  it("**asks npm nothing without --online**", async () => {
    const registry = fakeRegistry({ "@wirecat/cli-memo": MEMO_MESSAGE })
    const { answer, stderr } = await doctor(["doctor", "--json"], registry)
    expect(registry.asked).toEqual([])
    expect(answer.online).toBeUndefined()
    expect(stderr.join("\n")).not.toContain("deprecated")
  })

  it("**says that profiles are the config file's**, and where the signed-in ones are, when it lists none", async () => {
    const registry = fakeRegistry({})
    const note = "profiles lists the config file's profiles only; files session list shows the signed-in ones"
    const signedIn = await doctor(["doctor", "--json"], registry, [new Command("session")])
    expect(signedIn.answer.profiles).toEqual([])
    expect(signedIn.stderr).toContain(note)
    expect((await doctor(["doctor", "--json"], registry)).stderr).not.toContain(note)
  })

  it("says nothing of deprecation when npm cannot be reached", async () => {
    const registry = fakeRegistry({ "@wirecat/cli-memo": MEMO_MESSAGE }, { down: true })
    const { code, answer, stderr } = await doctor(["doctor", "--online", "--json"], registry)
    expect(code).toBe(0)
    expect(answer.online.version).toEqual({ current: "1.0.0", latest: null, newer: false })
    expect(answer.online).not.toHaveProperty("deprecated")
    expect(stderr.join("\n")).not.toContain("deprecated")
  })
})
