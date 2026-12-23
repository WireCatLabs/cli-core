import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { profileFiles } from "../cli/profile-files.js"
import type { AppIdentity } from "../ports/app.js"
import { transcriptionRun } from "./engine-lazy.js"
import { transcriptionRunPath } from "./transcription-run.js"

const app = { appName: "example-cli", envPrefix: "EXAMPLE", command: "example" } as AppIdentity

const profile = () => ({ app, profile: "office", env: { EXAMPLE_STATE_DIR: mkdtempSync(join(tmpdir(), "run-")) } })

const calls = ["new", "middle", "old"].map((externalId) => ({ externalId }))
const ids = (list: readonly { externalId: string }[]) => list.map(({ externalId }) => externalId)

it("a call that fails each time does not hold the queue: the next run hears the others first", async () => {
  const at = profile()
  const heard: string[] = []
  for (const now of [1, 2, 3, 4]) {
    const run = await transcriptionRun(at, () => now)
    const [next] = ids(run.queue(calls)) as [string]
    heard.push(next)
    run.failed(next)
    await run.end()
  }
  expect(heard).toEqual(["new", "middle", "old", "new"])
  const run = await transcriptionRun(at)
  run.transcribed("old")
  expect(ids(run.queue(calls))).toEqual(["old", "middle", "new"])
  await run.end()
})

it("a second run of the profile is refused until the first ends", async () => {
  const at = profile()
  const first = await transcriptionRun(at)
  await expect(transcriptionRun(at)).rejects.toMatchObject({
    message: expect.stringContaining("another transcription of profile office is running"),
    details: { reason: "file.locked" },
  })
  await (await transcriptionRun({ ...at, profile: "other" })).end()
  await first.end()
  await (await transcriptionRun(at)).end()
})

it("account remove takes the profile's list of failed calls with it", () => {
  const { app, profile: name, env } = profile()
  expect(profileFiles(app, name, env, [])).toContain(transcriptionRunPath(app, name, env))
})
