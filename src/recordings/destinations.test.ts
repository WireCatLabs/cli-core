import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ServerSystem } from "../background/system.js"
import type { CrmCandidate } from "../crm/index.js"
import { chosenRecord, send } from "./destinations.js"

const systemFor = (seen: NodeJS.ProcessEnv[]): ServerSystem => ({
  platform: "linux",
  entry: [],
  uid: 1000,
  spawn: () => 0,
  pause: async () => {},
  run: async (_argv, env) => {
    seen.push(env)
    return { code: 0, stdout: JSON.stringify({ item: { id: "ref-1" } }), stderr: "" }
  },
})

describe("send", () => {
  it.each([
    ["notion", "WCNOTION"],
    ["attio", "WCATTIO"],
    ["hubspot", "WCHUBSPOT"],
    ["b24", "B24"],
  ])("**runs %s without its own %s_PROFILE**, so the profile in the command wins", async (tool, prefix) => {
    const bin = mkdtempSync(join(tmpdir(), "destinations-"))
    writeFileSync(join(bin, tool), "")
    const seen: NodeJS.ProcessEnv[] = []
    const env = { PATH: bin, [`${prefix}_PROFILE`]: "other", OTHER_PROFILE: "kept" }
    const write =
      tool === "notion"
        ? {
            what: "note",
            text: "x",
            to: "notion" as const,
            profile: "work",
            place: ["--parent", "p"] as ["--parent", string],
            title: "t",
          }
        : {
            what: "comment",
            text: "x",
            to: "crm" as const,
            tool,
            profile: "work",
            kind: "comment" as const,
            subject: "deal:1",
          }

    expect(await send(systemFor(seen), env, write)).toEqual({ status: "done", ref: "ref-1" })
    expect(seen).toEqual([{ PATH: bin, OTHER_PROFILE: "kept" }])
  })
})

describe("chosenRecord", () => {
  const HOUR = 3_600_000
  const START = Date.UTC(2026, 11, 3, 20, 40)
  const one = (kind: CrmCandidate["kind"], id: string, status: CrmCandidate["status"], hours?: number) => ({
    kind,
    externalId: id,
    status,
    createdAt: hours === undefined ? null : START + hours * HOUR,
  })
  const pick = (found: CrmCandidate[], bound?: { kind: "lead" | "deal" | "person"; externalId: string }) => {
    const chosen = chosenRecord(found, START, bound && { ...bound, by: "the call's own binding" })
    return chosen && `${chosen.subject} ${chosen.level}`
  }

  it("takes the first level with any record: open deal, open lead, contact, closed deal, closed lead", () => {
    const all = [
      one("lead", "5", "closed", -10),
      one("deal", "4", "closed", -10),
      one("person", "3", null),
      one("lead", "2", "open", -10),
      one("deal", "1", "open", -10),
      one("organization", "9", null),
    ]
    expect(pick(all)).toBe("deal:crm:1 open deal")
    expect(pick(all.slice(0, 4))).toBe("lead:crm:2 open lead")
    expect(pick(all.slice(0, 3))).toBe("person:crm:3 contact")
    expect(pick(all.slice(0, 2))).toBe("deal:crm:4 closed deal")
    expect(pick(all.slice(0, 1))).toBe("lead:crm:5 closed lead")
    expect(pick([one("organization", "9", null)])).toBeUndefined()
    expect(chosenRecord(all, START)?.others).toEqual([
      { kind: "lead", id: "2", level: "open lead" },
      { kind: "person", id: "3", level: "contact" },
      { kind: "deal", id: "4", level: "closed deal" },
      { kind: "lead", id: "5", level: "closed lead" },
    ])
  })

  it("prefers the call's own binding inside a level, else the newest, and drops an open lead made over an hour after", () => {
    const leads = [one("lead", "10", "open", -48), one("lead", "11", "open", 0.5), one("lead", "12", "open", 2)]
    expect(pick(leads)).toBe("lead:crm:11 open lead")
    expect(chosenRecord(leads, START)?.others).toEqual([{ kind: "lead", id: "10", level: "open lead" }])
    expect(pick(leads, { kind: "lead", externalId: "10" })).toBe("lead:crm:10 open lead")
    expect(pick([one("deal", "20", "open", -1)], { kind: "lead", externalId: "10" })).toBe("deal:crm:20 open deal")
  })

  it("places a bound record the lookup did not return as an open one of its kind", () => {
    expect(pick([one("lead", "10", "open", -1)], { kind: "deal", externalId: "77" })).toBe("deal:crm:77 open deal")
    expect(pick([], { kind: "person", externalId: "501" })).toBe("person:crm:501 contact")
  })

  it("keeps a bound lead made over an hour after the call, and a bound closed record at its closed level", () => {
    expect(pick([one("lead", "12", "open", 2)], { kind: "lead", externalId: "12" })).toBe("lead:crm:12 open lead")
    const closed = [one("deal", "30", "closed", -5), one("person", "31", null)]
    expect(pick(closed, { kind: "deal", externalId: "30" })).toBe("person:crm:31 contact")
  })

  it("counts an open deal unchanged for over three months before the call as a closed deal", () => {
    const DAY = 24 * HOUR
    const deal = (id: string, changedDaysAgo?: number) => ({
      ...one("deal", id, "open", -400 * 24),
      updatedAt: changedDaysAgo === undefined ? null : START - changedDaysAgo * DAY,
    })
    const leads = [one("lead", "40", "open", -1), one("lead", "41", "open", 0.2)]
    expect(pick([deal("50", 120), ...leads])).toBe("lead:crm:41 open lead")
    expect(pick([deal("50", 120), one("person", "60", null)])).toBe("person:crm:60 contact")
    expect(pick([deal("50", 120), one("deal", "51", "closed", -1)])).toBe("deal:crm:51 closed deal")
    expect(pick([deal("50", 120), one("lead", "52", "closed", -1)])).toBe("deal:crm:50 closed deal")
    expect(pick([deal("50", 120), ...leads], { kind: "deal", externalId: "50" })).toBe("lead:crm:41 open lead")
    expect(pick([deal("50", 30), ...leads])).toBe("deal:crm:50 open deal")
    expect(pick([deal("50"), ...leads])).toBe("deal:crm:50 open deal")
  })
})
