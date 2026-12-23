import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import type { Messenger } from "../cli/messenger/context.js"
import { serveCommand } from "../cli/messenger/serve-command.js"
import { run } from "../cli/program.js"
import { settingsFor } from "../cli/settings.js"
import type { MessageEvent } from "../domain/models.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import { fakeAdapter, type ServeEventOptions, serveEventCases } from "./index.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }

const sharedServe =
  (received: (event: MessageEvent) => MessageEvent | undefined = (event) => event): ServeEventOptions["start"] =>
  async ({ env, seed }) => {
    const ended = new AbortController()
    let push: ((event: MessageEvent) => void) | undefined
    let ready = () => {}
    const listening = new Promise<void>((resolve) => {
      ready = resolve
    })
    const watch: MessengerAdapter["watch"] = async (onEvent, signal, onReady) => {
      push = onEvent
      onReady?.()
      ready()
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
    }
    const messenger: Messenger = {
      app,
      provider: "chat",
      resolveSettings: settingsFor(app).resolveSettings,
      connect: async () => ({ ...fakeAdapter(seed), watch }),
      chatArgument: "a chat",
    }
    const running = run(
      ["serve", "--json"],
      { app, commands: () => [serveCommand(messenger)] },
      {
        streams: captureStreams(),
        tty: false,
        env: { ...env, CHAT_PROFILE: "default", CHAT_STATE_DIR: mkdtempSync(join(tmpdir(), "serve-events-state-")) },
        signal: ended.signal,
      },
    )
    await Promise.race([
      listening,
      running.then((code) => {
        throw new Error(`serve ended with ${code} before it listened`)
      }),
    ])
    return {
      account: { provider: "chat", account: String(seed.account?.id) },
      deliver: (event) => {
        const kept = received(event)
        if (kept) push?.(kept)
      },
      stop: async () => {
        ended.abort()
        await running
      },
    }
  }

describe("the shared serve keeps what it receives", () => {
  for (const { name, run: check } of serveEventCases({ start: sharedServe() })) it(name, check)
})

describe("the cases catch a serve that loses events", () => {
  const cases = (start: ServeEventOptions["start"]) => serveEventCases({ start, waitMs: 50 })

  it("one that saves nothing fails every case", async () => {
    for (const { name, run: check } of cases(sharedServe(() => undefined)))
      await expect(check(), name).rejects.toThrow()
  })

  it.each(["edit", "delete"])("one that loses each %s fails", async (lost) => {
    const failed: string[] = []
    for (const { name, run: check } of cases(sharedServe((event) => (event.event === lost ? undefined : event))))
      await check().catch(() => failed.push(name))
    expect(failed.length).toBeGreaterThan(0)
  })
})
