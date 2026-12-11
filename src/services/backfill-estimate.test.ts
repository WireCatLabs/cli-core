import { describe, expect, it } from "vitest"
import { estimateWindow } from "./backfill-estimate.js"

const MINUTE = 60_000
const pacing = { page: 100, maxPages: 10, pauseMs: 1000 }
const held = { ranges: [{ from: 101, to: 200 }], heldSince: 0, heldTop: 100, perMs: 1 / MINUTE }

describe("estimateWindow", () => {
  it("prices nothing for a chat the list shows quiet since the floor", () => {
    const kept = { ...held, newest: { id: 200, at: 0 }, lastMessageAt: 0 }
    expect(estimateWindow(kept, { floor: MINUTE, ...pacing })).toMatchObject({
      missing: 0,
      requests: 0,
      basis: "quiet",
    })
    const unread = { ...held, lastMessageAt: 0 }
    expect(estimateWindow(unread, { floor: MINUTE, ...pacing })).toMatchObject({ missing: 0, requests: 1 })
  })

  it("leaves unpriced a chat with nothing stored, or nothing since the floor and no list time", () => {
    expect(estimateWindow({ ...held, ranges: [] }, { floor: 0, ...pacing }).basis).toBe("unpriced")
    const old = { ...held, newest: { id: 200, at: 0 } }
    expect(estimateWindow(old, { floor: MINUTE, ...pacing })).toMatchObject({ missing: null, basis: "unpriced" })
  })

  it("prices a window held whole at nothing, and the time not held at the chat's pace", () => {
    const newest = { id: 200, at: 100 * MINUTE }
    const whole = { ...held, newest, heldSince: 51, beforeFloor: { id: 149, at: 49 * MINUTE } }
    expect(estimateWindow(whole, { floor: 50 * MINUTE, ...pacing })).toMatchObject({ missing: 0, basis: "held" })
    const gappy = { ...held, newest, heldSince: 11 }
    expect(estimateWindow(gappy, { floor: 50 * MINUTE, ...pacing })).toMatchObject({ missing: 40, requests: 2 })
  })
})
