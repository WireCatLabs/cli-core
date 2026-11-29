import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { isUpkeep, upkeepCommand } from "./upkeep.js"

describe("upkeep commands", () => {
  const store = upkeepCommand(() => new Command("store").addCommand(new Command("info")))

  it("**are the commands a cli-core factory builds**, not one a CLI adds under them later", () => {
    const built = store()
    const own = new Command("mine")
    built.addCommand(own)

    expect(isUpkeep(built)).toBe(true)
    expect(isUpkeep(built.commands.find((one) => one.name() === "info"))).toBe(true)
    expect(isUpkeep(own)).toBe(false)
  })

  it("are only the commands a factory adds to a group it is given, not the group", () => {
    const group = new Command("store").addCommand(new Command("export"))
    const added = upkeepCommand((into: Command) => into.addCommand(new Command("repair")))(group)

    expect(added).toBe(group)
    expect(isUpkeep(group)).toBe(false)
    expect(isUpkeep(group.commands.find((one) => one.name() === "export"))).toBe(false)
    expect(isUpkeep(group.commands.find((one) => one.name() === "repair"))).toBe(true)
  })
})
