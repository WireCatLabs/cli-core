import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server"
import { toJsonSchema } from "@valibot/to-json-schema"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { answerSchema, itemOf } from "../cli/envelope.js"
import { ENTITIES } from "../entities/index.js"
import { registerCommands } from "./index.js"
import { outputOf } from "./surface.js"
import { answered } from "./tool.js"

const searched = async (output?: v.GenericSchema, extra: { answers?: string; writes?: boolean } = {}) => {
  const server = new McpServer({ name: "chat", version: "0" })
  registerCommands(server, "chat", {
    "chats show": {
      title: "Show a chat",
      description: "one chat",
      writes: false,
      input: v.object({}),
      ...(output ? { output } : {}),
      ...extra,
      run: async () => answered(itemOf({ id: "2" })),
    },
  })
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "fixture", version: "0" })
  await client.connect(clientSide)
  try {
    const found = await client.callTool({
      name: "chat_tools_search",
      arguments: { query: "chats show", schema: true },
    })
    return (found.structuredContent as { items: { output: unknown }[] }).items[0]?.output
  } finally {
    await client.close()
  }
}

describe("the answer a command declares", () => {
  it("is its entity's envelope, a list or one item, which tools_search shows when asked", async () => {
    const declared = outputOf({ entity: "chat" })

    expect(toJsonSchema(declared)).toEqual(toJsonSchema(answerSchema(ENTITIES.chat)))
    const shown = JSON.stringify(await searched(declared, { answers: "chat" }))
    const full = JSON.stringify(toJsonSchema(answerSchema(ENTITIES.chat)))
    expect(shown.replace(/,?"required":\[[^\]]*\]/g, "")).toEqual(full.replace(/,?"required":\[[^\]]*\]/g, ""))
  })

  it("shows the record as an agent reads it, every field optional, and the envelope as it is", async () => {
    const shown = (await searched(outputOf({ entity: "chat" }), { answers: "chat" })) as {
      anyOf: { required?: string[]; properties: { items?: { items: object }; item?: object } }[]
    }
    const [list, one] = shown.anyOf
    expect(list?.required).toContain("items")
    expect(JSON.stringify(list?.properties.items)).not.toContain('"required"')
    expect(JSON.stringify(one?.properties.item)).not.toContain('"required"')
  })

  it("**keeps a report's and a write's fields as they are**: only a read of records goes out lean", async () => {
    const full = toJsonSchema(answerSchema(ENTITIES.chat))

    expect(await searched(outputOf({ entity: "chat" }), { answers: "chat", writes: true })).toEqual(full)
    expect(await searched(outputOf({ entity: "store_info" }), { answers: "store_info" })).toEqual(
      toJsonSchema(answerSchema(ENTITIES.store_info)),
    )
  })

  it("is any envelope for a command that declares none", async () => {
    expect(await searched()).toEqual(toJsonSchema(answerSchema()))
  })
})

describe("the answer read and write list", () => {
  const served = async (body: object) => {
    const server = new McpServer({ name: "chat", version: "0" })
    registerCommands(server, "chat", {
      "chats show": {
        title: "Show a chat",
        description: "one chat",
        writes: false,
        input: v.object({}),
        run: async () => answered(body),
      },
    })
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "fixture", version: "0" })
    await client.connect(clientSide)
    return client
  }

  it("is short, and points at tools_search for the full answer", async () => {
    const client = await served(itemOf({ id: "2" }))
    const { tools } = await client.listTools()
    const read = tools.find(({ name }) => name === "chat_read")?.outputSchema as { properties: Record<string, unknown> }

    expect(Object.keys(read.properties)).toEqual(["items", "item", "page", "next", "missing", "meta"])
    expect(read.properties.meta).toEqual(
      expect.objectContaining({ description: expect.stringContaining("chat_tools_search") }),
    )
    expect((await client.callTool({ name: "chat_read", arguments: { command: "chats show" } })).isError).toBeFalsy()
    await client.close()
  })

  it("still checks every answer against the full envelope, which the short listing would let through", async () => {
    const client = await served({ ...itemOf({ id: "2" }), meta: { ...itemOf({ id: "2" }).meta, unknown: true } })
    const result = await client.callTool({ name: "chat_read", arguments: { command: "chats show" } })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain("Output validation")
    await client.close()
  })
})

describe("an answer's byte limit", () => {
  it("counts the answer once, as the CLI does, though structuredContent repeats it", () => {
    const answer = itemOf({ id: "1", text: "x".repeat(600) })
    const unbounded = answered(answer, 0)
    const once = Buffer.byteLength(JSON.stringify(unbounded.content))
    expect(Buffer.byteLength(JSON.stringify(unbounded))).toBeGreaterThan(once + 600)
    expect(() => answered(answer, once + 10)).not.toThrow()
    expect(() => answered(answer, once - 10)).toThrow(expect.objectContaining({ code: "invalid_response" }))
  })
})
