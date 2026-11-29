import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { answerSchema, listOf } from "../cli/envelope.js"
import { agentView, answered, DEFAULT_OUTPUT_BYTES } from "./mcp.js"

const list = listOf("messages list", {
  items: [
    { ref: "msg:max/7/1/1", id: "1", provider: "max", account: "7", chat_id: "1", edited_at: null, attachments: [] },
  ],
  limit: 20,
  has_more: false,
})

describe("the mcp entry's answer path, for a CLI with a server of its own", () => {
  it("answers a read lean with a view, whole without one, in the declared envelope", () => {
    const lean = answered(list, DEFAULT_OUTPUT_BYTES, undefined, {}).structuredContent
    expect(lean).toMatchObject({ items: [{ ref: "msg:max/7/1/1", id: "1", chat_id: "1" }], page: { mode: "page" } })
    expect((lean as { items: object[] }).items[0]).toEqual({
      ref: "msg:max/7/1/1",
      id: "1",
      provider: "max",
      account: "7",
      chat_id: "1",
    })
    expect(v.safeParse(answerSchema(), lean).success).toBe(true)
    expect(answered(list).structuredContent).toMatchObject({ items: [{ edited_at: null, attachments: [] }] })
    expect(agentView(list).items[0]).toEqual({
      ref: "msg:max/7/1/1",
      id: "1",
      provider: "max",
      account: "7",
      chat_id: "1",
    })
  })
})
