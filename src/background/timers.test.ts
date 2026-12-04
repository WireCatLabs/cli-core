import { expect, it } from "vitest"
import type { ServerSystem } from "./system.js"
import { systemdTimer } from "./timers.js"

const app = { command: "lnr", appName: "linear-cli", envPrefix: "LNR", description: "x", version: "1.0.0" }
const system = {} as ServerSystem

it("names a systemd unit by storeKey, so a timer installed before the typed word changed is still found", () => {
  const env = { XDG_CONFIG_HOME: "/config" }
  expect(systemdTimer({ ...app, storeKey: "linear" }, system, env, "/home").where("sync")).toBe(
    "/config/systemd/user/linear-schedule-sync.timer",
  )
  expect(systemdTimer(app, system, env, "/home").where("sync")).toBe("/config/systemd/user/lnr-schedule-sync.timer")
})
