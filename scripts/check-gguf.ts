/**
 * embeddinggemma-gpu from an empty data folder through the built cli-core, as a person's first use runs it: the model
 * and llama.cpp download with progress, then a few synthetic texts embed. Writes the vectors and what was downloaded to
 * `<out>/gguf-<platform>-<arch>.json`, so the GGUF workflow can compare the systems' vectors.
 *
 *   node scripts/check-gguf.ts <out folder> [dist]
 */
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { scratch } from "./scratch.ts"

export const TEXTS = [
  "The boiler engineer is booked for Friday morning between eight and ten.",
  "Can you send me the invoice for the September workshop before the end of the week?",
  "Встреча с бухгалтером перенесена на вторник, в 15:00.",
  "La reunión del equipo de ventas se mueve al jueves por la tarde.",
  "Reminder: renew the car insurance, the policy ends on the 30th.",
  "We agreed to split the deposit for the cabin three ways.",
]

const bytesUnder = (folder: string): number =>
  readdirSync(folder, { withFileTypes: true }).reduce((sum, entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return sum + bytesUnder(path)
    return entry.isFile() ? sum + statSync(path).size : sum
  }, 0)

export const checkGguf = async (out: string, dist: string): Promise<void> => {
  const load = (path: string) => import(pathToFileURL(join(dist, path)).href)
  const { downloadTextModel } = await load("services/model-downloads.js")
  const { openEmbedder } = await load("embeddings/embed.js")
  const state = scratch("core-gguf-")
  const env = { ...process.env, WIRECAT_STATE_DIR: state }
  const lines: string[] = []
  const progress = (line: string) => {
    lines.push(line)
    console.error(line)
  }
  const started = Date.now()
  const { model, directory } = await downloadTextModel("embeddinggemma-gpu", { env, progress })
  const downloadSeconds = (Date.now() - started) / 1000
  const embedder = await openEmbedder(model, directory, { threads: 2, engine: { env, progress } })
  let vectors: Float32Array[]
  const at = Date.now()
  try {
    vectors = await embedder.embed(TEXTS, "passage")
  } finally {
    await embedder.close()
  }
  const { ENGINE_PINS } = await load("engines/pins.js")
  const { packagesFor } = await load("engines/install.js")
  const result = {
    platform: `${process.platform}-${process.arch}${typeof (globalThis as { Bun?: unknown }).Bun === "undefined" ? "" : "-bun"}`,
    engineDownloadBytes: packagesFor(ENGINE_PINS["node-llama-cpp"]).reduce(
      (sum: number, pkg: { bytes: number }) => sum + pkg.bytes,
      0,
    ),
    runtime: typeof (globalThis as { Bun?: unknown }).Bun === "undefined" ? `node ${process.version}` : "bun",
    engineBytes: bytesUnder(join(state, "engines", "node-llama-cpp")),
    modelBytes: bytesUnder(join(directory, model.id)),
    downloadSeconds,
    embedSeconds: (Date.now() - at) / 1000,
    progressLines: lines.length,
    progress: lines,
    vectors: vectors.map((vector) => Array.from(vector)),
  }
  mkdirSync(out, { recursive: true })
  const file = join(out, `gguf-${result.platform}.json`)
  writeFileSync(file, JSON.stringify(result))
  console.log(
    `gguf (${result.platform}): engine ${result.engineBytes} bytes, model ${result.modelBytes} bytes, ` +
      `${vectors.length} vectors of ${vectors[0]?.length} in ${result.embedSeconds.toFixed(1)} s, ${lines.length} progress lines`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await checkGguf(process.argv[2] ?? "gguf-out", process.argv[3] ?? join(import.meta.dirname, "../dist"))
