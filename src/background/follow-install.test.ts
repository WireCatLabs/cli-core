import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { AppIdentity } from "../ports/app.js"
import { followInstallNotice, followServeUnits } from "./follow-install.js"
import type { ServerSystem } from "./system.js"

const app = { appName: "chat", envPrefix: "CHAT", command: "chat" } as AppIdentity

const setup = (execStart: string, environment = "") => {
  const root = mkdtempSync(join(tmpdir(), "follow-"))
  const units = join(root, "config", "systemd", "user")
  mkdirSync(units, { recursive: true })
  const file = join(units, "chat-serve-personal.service")
  writeFileSync(
    file,
    `[Unit]\nDescription=chat serve\n\n[Service]\nExecStart=${execStart}\n${environment}Restart=on-failure\n`,
  )
  const ran: string[][] = []
  const system: ServerSystem = {
    platform: "linux",
    run: async (argv) => {
      ran.push(argv)
      return { code: 0, stdout: "", stderr: "" }
    },
    entry: ["/opt/pnpm/home/bin/chat"],
    running: { node: "/opt/node/bin/node", script: "/opt/pnpm/home/global/v11/abc/node_modules/chat/dist/chat.js" },
    uid: 1000,
    spawn: () => 0,
    pause: async () => {},
  }
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), PATH: "/opt/pnpm/home/bin:/usr/bin" }
  return { file, ran, system, env }
}

describe("followServeUnits", () => {
  it("points a serve unit whose Node folder was removed at this install, adds PATH, and starts nothing", async () => {
    const gone = "/gone/.nvm/versions/node/v24.19.0"
    const { file, ran, system, env } = setup(
      `"${gone}/bin/node" "${gone}/lib/node_modules/chat/dist/chat.js" "serve"`,
      'Environment="CHAT_PROFILE=personal"\n',
    )

    const notice = await followInstallNotice(app, env, system)

    const unit = readFileSync(file, "utf8")
    expect(unit).toContain(
      'ExecStart="/opt/pnpm/home/bin/chat" "serve"\nEnvironment="PATH=/opt/pnpm/home/bin:/usr/bin"',
    )
    expect(unit).toContain('Environment="CHAT_PROFILE=personal"')
    expect(ran).toEqual([["systemctl", "--user", "daemon-reload"]])
    expect(notice).toBe(
      `chat: serve unit chat-serve-personal.service started ${gone}/bin/node ${gone}/lib/node_modules/chat/dist/chat.js, which is gone; it now starts /opt/pnpm/home/bin/chat`,
    )
  })

  it("leaves a unit whose program exists, and keeps the PATH a unit already has", async () => {
    const working = setup(`"${process.execPath}" "serve"`)
    expect(await followServeUnits(app, working.system, working.env)).toEqual([])
    expect(working.ran).toEqual([])

    const pathed = setup('"/gone/node" "/gone/chat.js" "serve"', 'Environment="PATH=/kept"\n')
    await followServeUnits(app, pathed.system, pathed.env)
    const unit = readFileSync(pathed.file, "utf8")
    expect(unit).toContain('ExecStart="/opt/pnpm/home/bin/chat" "serve"\nEnvironment="PATH=/kept"\n')
    expect(unit.match(/PATH=/g)).toHaveLength(1)
  })

  it("mends the unit `server install` wrote under an nvm Node that was removed, restart loop and all", async () => {
    const gone = "/home/owner/.nvm/versions/node/v24.19.0"
    const { file, system, env } = setup(
      `"${gone}/bin/node" "${gone}/lib/node_modules/@wirecat/chat/dist/bin/chat.js" "serve"`,
      'Environment="CHAT_PROFILE=personal"\nRestartSec=30\nRestartPreventExitStatus=4 5\n',
    )

    expect((await followServeUnits(app, system, env)).map(({ name }) => name)).toEqual(["chat-serve-personal.service"])
    expect(readFileSync(file, "utf8")).toBe(
      "[Unit]\nDescription=chat serve\n\n[Service]\n" +
        'ExecStart="/opt/pnpm/home/bin/chat" "serve"\nEnvironment="PATH=/opt/pnpm/home/bin:/usr/bin"\n' +
        'Environment="CHAT_PROFILE=personal"\nRestartSec=30\nRestartPreventExitStatus=4 5\nRestart=on-failure\n',
    )
  })

  it("leaves a checkout's unit, which runs on other folders, and moves it only from that checkout's run", async () => {
    const { file, system, env } = setup(
      '"/gone/node" "/gone/chat.js" "serve"',
      'Environment="CHAT_STATE_DIR=/dev/state"\n',
    )

    expect(await followServeUnits(app, system, env)).toEqual([])
    expect(readFileSync(file, "utf8")).toContain('ExecStart="/gone/node"')
    expect(await followServeUnits(app, system, { ...env, CHAT_STATE_DIR: "/dev/state" })).toHaveLength(1)
  })

  it("does not move a unit to a checkout or `npx`, which may go at any time", async () => {
    const { ran, system, env } = setup('"/gone/node" "/gone/chat.js" "serve"')
    const checkout = { ...system, entry: ["/opt/node/bin/node", "/home/me/src/chat/dist/chat.js"] }
    delete checkout.running

    expect(await followServeUnits(app, checkout, env)).toEqual([])
    expect(ran).toEqual([])
  })
})
