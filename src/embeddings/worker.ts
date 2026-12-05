import { openLocalEmbedder } from "./embed.js"
import { serveEmbedWorker, type WorkerPlace, type WorkerSetup } from "./embed-worker.js"

const { setup, place } = JSON.parse(process.argv[2] ?? "{}") as { setup: WorkerSetup; place: WorkerPlace }
const worker = await serveEmbedWorker(setup, place, { open: openLocalEmbedder }).catch(() => undefined)
if (worker) {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => void worker.stop())
  await worker.stopped
}
process.exit(0)
