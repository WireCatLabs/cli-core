import { isTextModelInstalled, textModelsDirectory } from "../embeddings/embed.js"
import {
  chosenTextModel,
  DEFAULT_TEXT_MODEL,
  PREVIOUS_DEFAULT_TEXT_MODELS,
  textModels,
  vectorModelKey,
} from "../embeddings/models.js"
import type { MessageStore } from "../store/store.js"

/** A store moving from an earlier default model's vectors to the default's: chunks the new one has of the old's. */
export interface MeaningMove {
  from: string
  to: string
  /** Vectors of the default so far, and of the earlier model, which search reads until `done` reaches it. */
  done: number
  total: number
}

/**
 * The move under way in this store, if any: the default is downloaded and chosen by no one, and the store still holds
 * vectors of an earlier default. The syncs embed the store with the default a part at a time, as they embed anything
 * new; nothing else runs.
 */
export const meaningMove = async (
  store: Pick<MessageStore, "vectors">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MeaningMove | undefined> => {
  const chosen = chosenTextModel(env)
  if (chosen.from === "chosen" || chosen.id !== DEFAULT_TEXT_MODEL) return undefined
  const models = textModels(env)
  const current = models.find(({ id }) => id === DEFAULT_TEXT_MODEL)
  const directory = textModelsDirectory(env)
  const earlier = models.filter(
    (model) =>
      (PREVIOUS_DEFAULT_TEXT_MODELS as readonly string[]).includes(model.id) && isTextModelInstalled(model, directory),
  )
  if (!current || earlier.length === 0) return undefined
  const keys = [current, ...earlier].map(vectorModelKey)
  const counts = await store.vectors.vectorCounts(keys)
  const [previous] = earlier
    .map((model) => ({ model, total: counts.get(vectorModelKey(model)) ?? 0 }))
    .filter(({ total }) => total > 0)
    .sort((a, b) => b.total - a.total)
  if (!previous) return undefined
  return {
    from: previous.model.id,
    to: current.id,
    done: counts.get(vectorModelKey(current)) ?? 0,
    total: previous.total,
  }
}

/**
 * The model a search by meaning reads. A model the owner chose, always. With none chosen, the default, unless this
 * store still holds vectors of an earlier default that the default has not caught up with: search keeps reading the
 * earlier model's vectors while the syncs embed the store again, and moves at once when the default has as many.
 * Across the two EmbeddingGemma files a question with one finds as many records among the other's vectors (cli-testing
 * performance/search/embedding-speed), but the move still waits, so a store is never read half in one space.
 */
export const meaningModel = async (
  store: Pick<MessageStore, "vectors">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const move = await meaningMove(store, env)
  if (!move) return chosenTextModel(env).id
  return move.done >= move.total ? move.to : move.from
}

/**
 * Once the default has caught up, the earlier model's vectors are dropped in one statement: search already reads the
 * default's, and they are about as large again as the store's text. How many were dropped.
 */
export const retireMovedVectors = async (
  store: Pick<MessageStore, "vectors">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> => {
  const move = await meaningMove(store, env)
  if (!move || move.done < move.total) return 0
  const from = textModels(env).find(({ id }) => id === move.from)
  return from ? store.vectors.dropModel(vectorModelKey(from)) : 0
}
