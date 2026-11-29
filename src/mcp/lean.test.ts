import { describe, expect, it } from "vitest"
import { leansRead } from "./index.js"

describe("leansRead", () => {
  it("**is true only for a read of records**, a view of one too", () => {
    expect(leansRead({ writes: false, entity: "message" })).toBe(true)
    expect(leansRead({ writes: false, entity: "message.hit" })).toBe(true)
    expect(leansRead({ writes: true, entity: "message" })).toBe(false)
    expect(leansRead({ writes: false, entity: "store_info" })).toBe(false)
    expect(leansRead({ writes: false })).toBe(false)
  })
})
