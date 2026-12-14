import { defaultThreads, isTextModelInstalled, textModelsDirectory, warmModels } from "../embeddings/embed.js"
import { modelRetry } from "../embeddings/engine.js"
import { DEFAULT_RERANK_MODEL, rerankModel } from "../embeddings/models.js"
import type { ServiceDeps } from "./deps.js"
import type { RerankLane } from "./messages-discovery.js"
import { meaningLane } from "./messages-meaning.js"
import { plainWords } from "./pictures.js"

/**
 * `search all`'s lanes from the service's deps; `null` when the settings turned the reranker off. The MCP server's
 * deps hold the models between searches and close them after 10 idle minutes.
 */
export const modelLanes = (deps: ServiceDeps) => [meaningLane(deps), rerankLane(deps, { apart: true }) ?? null] as const

/**
 * Discovery's last step: the reranker reads the question with each of the first hits. It runs only when the model
 * is on disk — never a download, never a remote model — and any failure leaves discovery's order alone. `apart`
 * opens it in a process of its own also outside the MCP server, as `search all` does to load and score it while
 * its other lanes search; discovery has nothing to hide that behind, and the process start would only add to it.
 */
export const rerankLane = (
  deps: Pick<ServiceDeps, "reranker" | "env" | "embedders"> & { messenger: { app: { command?: string } } },
  { apart = false }: { apart?: boolean } = {},
): RerankLane | undefined => {
  const choice = deps.reranker ?? DEFAULT_RERANK_MODEL
  if (choice === "off") return undefined
  const ready = () => isTextModelInstalled(rerankModel(choice), textModelsDirectory(deps.env))
  const lane: RerankLane = async () => {
    const model = rerankModel(choice)
    const directory = textModelsDirectory(deps.env)
    if (!isTextModelInstalled(model, directory))
      return { skipped: { reason: `${model.id} is not downloaded`, step: "models.download", model: model.id } }
    try {
      const warm = deps.embedders ?? warmModels()
      const engine = { ...(deps.env ? { env: deps.env } : {}), retry: modelRetry(model.id, deps.messenger.app.command) }
      const open = async () =>
        (await import("../embeddings/process.js")).openRerankerProcess(model, directory, {
          threads: defaultThreads(),
          engine,
        })
      const inProcess = !warm && !apart
      const reranker = warm
        ? await warm.reranker(`rerank:${model.id}`, open)
        : inProcess
          ? await (await import("../embeddings/rerank.js")).openReranker(model, directory, { engine })
          : await open()
      return {
        model: model.id,
        score: (question, passages) => reranker.score(plainWords(question), passages),
        queues: !inProcess,
        done: async () => {
          if (!warm) await reranker.close()
        },
      }
    } catch (error) {
      return {
        skipped: {
          reason: `${model.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          model: model.id,
        },
      }
    }
  }
  lane.ready = ready
  return lane
}
