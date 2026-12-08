import { isTextModelInstalled, textModelsDirectory } from "../embeddings/embed.js"
import {
  chosenTextModel,
  DEFAULT_TEXT_MODEL,
  PREVIOUS_DEFAULT_TEXT_MODELS,
  type TextModel,
  textModels,
  vectorModelKey,
} from "../embeddings/models.js"
import type { MessageStore } from "../store/store.js"

/** A store moving from an earlier default model's vectors to the default's. */
export interface MeaningMove {
  from: string
  to: string
  /** Texts with a vector of the earlier model, and how many of them have the default's too. */
  done: number
  total: number
}

type Vectors = Pick<MessageStore, "vectors">

/**
 * The two models of a move, if one can be under way: the default is downloaded and chosen by no one, and the store
 * holds vectors of an installed earlier default (the one with the most, if several).
 */
const moving = async (store: Vectors, env: NodeJS.ProcessEnv) => {
  const chosen = chosenTextModel(env)
  if (chosen.from === "chosen" || chosen.id !== DEFAULT_TEXT_MODEL) return undefined
  const models = textModels(env)
  const to = models.find(({ id }) => id === DEFAULT_TEXT_MODEL)
  const directory = textModelsDirectory(env)
  const earlier = models.filter(
    (model) =>
      (PREVIOUS_DEFAULT_TEXT_MODELS as readonly string[]).includes(model.id) && isTextModelInstalled(model, directory),
  )
  if (!to || earlier.length === 0) return undefined
  const counts = await store.vectors.vectorCounts(earlier.map(vectorModelKey))
  const [from] = earlier
    .map((model) => ({ model, count: counts.get(vectorModelKey(model)) ?? 0 }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count)
  return from ? { from: from.model, to } : undefined
}

const left = (store: Vectors, from: TextModel, to: TextModel, first = false) =>
  store.vectors.vectorsToMove(vectorModelKey(from), vectorModelKey(to), { first })

/**
 * The move under way in this store, if any. The syncs embed the store with the default a part at a time, as they
 * embed anything new; nothing else runs. For `status` and `doctor`.
 */
export const meaningMove = async (
  store: Vectors,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MeaningMove | undefined> => {
  const pair = await moving(store, env)
  if (!pair) return undefined
  const { total, left: lacking } = await left(store, pair.from, pair.to)
  return { from: pair.from.id, to: pair.to.id, done: total - lacking, total }
}

/**
 * The model a search by meaning reads. A model the owner chose, always. With none chosen, the default, unless this
 * store still holds texts with a vector of an earlier default and none of the default's: search keeps reading the
 * earlier model's vectors while the syncs embed the store again, and moves at once when every text has the default's.
 * Across the two EmbeddingGemma files a question with one finds as many records among the other's vectors (cli-testing
 * performance/search/embedding-speed), but the move still waits, so a store is never read half in one space.
 */
export const meaningModel = async (store: Vectors, env: NodeJS.ProcessEnv = process.env): Promise<string> => {
  const pair = await moving(store, env)
  if (!pair) return chosenTextModel(env).id
  return (await left(store, pair.from, pair.to, true)).left > 0 ? pair.from.id : pair.to.id
}

/**
 * Once every text has the default's vector, the earlier model's vectors are dropped in one transaction: search already
 * reads the default's, and they take about as much room again. How many were dropped.
 */
export const retireMovedVectors = async (store: Vectors, env: NodeJS.ProcessEnv = process.env): Promise<number> => {
  const pair = await moving(store, env)
  if (!pair || (await left(store, pair.from, pair.to, true)).left > 0) return 0
  return store.vectors.dropModel(vectorModelKey(pair.from))
}
