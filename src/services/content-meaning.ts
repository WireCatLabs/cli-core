import { CliError } from "@wirecat/cli-base"
import { meaningFloor } from "../embeddings/models.js"
import type { AccountKey, ContentNearest, MessageStore } from "../store/store.js"
import { meaningModel } from "./meaning-model.js"
import {
  embedChunks,
  localModel,
  type NearestOptions,
  type NotesEmbedOptions,
  stopsAt,
  withLocal,
} from "./notes-search.js"

/**
 * Embeds the chunks of every content account's posts and pages as notes' are embedded: same model and key. Posts gone
 * since lose theirs first, and posts saved before posts were searched by meaning get theirs.
 */
export const embedContent = async (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) => {
  // A missing model fails before anything is written; the refresh stops where the embedding would.
  localModel(options.model, options.env, options.command)
  const until = stopsAt(options.deadline)
  await store.content.refreshChunks({ until: () => options.signal?.aborted === true || Date.now() >= until })
  return embedChunks(store, store.content, options)
}

/**
 * Posts and pages of these accounts (absent: every content account's) nearer in meaning to plain words than the
 * model's floor, best first; only posts already embedded are found.
 */
export const nearestContent = async (
  store: MessageStore,
  words: string,
  {
    limit,
    accounts,
    env,
    command,
    embedders,
  }: Pick<NearestOptions, "env" | "command" | "embedders"> & { limit: number; accounts?: readonly AccountKey[] },
): Promise<ContentNearest[]> => {
  const { model, directory, key, engine } = localModel(await meaningModel(store, env), env, command)
  if (!(await store.content.embedded(key, accounts)))
    throw new CliError("not_found", `no post has vectors of ${model.id} yet, so only words were matched`, {
      reason: "content.no-vectors",
      model: model.id,
    })
  const [vector] = await withLocal(
    model,
    directory,
    undefined,
    (embedder) => embedder.embed([words], "query"),
    embedders,
    engine,
  )
  const floor = meaningFloor(key)
  return (
    await store.content.nearest(key, vector as Float32Array, { limit, ...(accounts === undefined ? {} : { accounts }) })
  ).filter(({ score }) => score > floor)
}
