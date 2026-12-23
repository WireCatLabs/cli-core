import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brokenKeyring } from "@wirecat/cli-base"
import { memoryKeyring } from "@wirecat/cli-base/testing"
import { expect, it } from "vitest"
import { embeddingKeys } from "./keys.js"

const app = { command: "app", appName: "app-cli", envPrefix: "APP", description: "synthetic", version: "1.0.0" }

it("removes a key, and fails rather than say there was none when the keyring does not answer", () => {
  const env = {
    HOME: mkdtempSync(join(tmpdir(), "embedding-keys-")),
    OPENAI_API_KEY: "ambient",
    APP_OPENAI_API_KEY: "own",
  }
  const keyring = memoryKeyring()
  const keys = embeddingKeys(app, env, keyring)
  keys.write("openai", "synthetic-key")
  expect(keys.remove("openai")).toEqual(["keyring"])
  expect(keys.remove("openai")).toEqual([])
  expect(() => embeddingKeys(app, env, brokenKeyring()).remove("openai")).toThrow(
    expect.objectContaining({ details: expect.objectContaining({ reason: "credentials.unreachable" }) }),
  )
})
