/**
 * The GGUF workflow's last step: every system's vectors from `check-gguf.ts` against Linux x64's, the same texts in
 * the same order. Fails below cosine 0.999, and prints what each system downloaded.
 *
 *   node scripts/compare-gguf.ts <folder of gguf-*.json>
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

interface Result {
  platform: string
  engineBytes: number
  engineDownloadBytes: number
  modelBytes: number
  downloadSeconds: number
  progressLines: number
  vectors: number[][]
}

const folder = process.argv[2] ?? "gguf-out"
const results: Result[] = readdirSync(folder, { recursive: true })
  .map(String)
  .filter((name) => /gguf-.*\.json$/.test(name))
  .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as Result)
const base = results.find(({ platform }) => platform === "linux-x64")
if (!base) throw new Error(`no linux-x64 result in ${folder}`)
const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`
let failed = false
for (const result of results) {
  const lowest = Math.min(
    ...result.vectors.map((vector, row) =>
      vector.reduce((sum, value, index) => sum + value * (base.vectors[row]?.[index] ?? 0), 0),
    ),
  )
  const ok = lowest >= 0.999 && result.progressLines > 0
  failed ||= !ok
  console.log(
    `${ok ? "ok  " : "FAIL"} ${result.platform}: lowest cosine to linux-x64 ${lowest.toFixed(6)}, llama.cpp ` +
      `${megabytes(result.engineDownloadBytes)} download (${megabytes(result.engineBytes)} unpacked), model ${megabytes(result.modelBytes)}, ${result.progressLines} progress lines, ` +
      `download ${result.downloadSeconds.toFixed(0)} s`,
  )
}
if (failed) process.exit(1)
