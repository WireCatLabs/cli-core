import { CliError } from "@wirecat/cli-base"
import type { WarmEmbedders } from "../embeddings/embed.js"
import { meaningFloor } from "../embeddings/models.js"
import type { ChunkedRecordKind, MessageStore, NearestRecord } from "../store/store.js"
import { meaningModel } from "./meaning-model.js"
import { localModel, type NotesEmbedded, type NotesEmbedOptions, stopsAt, withLocal } from "./notes-search.js"

/** Records one local batch embeds: one short transaction writes each. */
const PER_BATCH = 8

/**
 * Embeds payments, bank statement lines and tasks, one chunk each cut from the record's own fields, as notes are
 * embedded: same model and key. Nothing else embeds them, so without this they are found by words only.
 */
export const embedBusinessRecords = async (
  store: Pick<MessageStore, "business">,
  {
    model: choice,
    maxChunks = Number.POSITIVE_INFINITY,
    env,
    threads,
    command,
    deadline,
    signal,
  }: NotesEmbedOptions & { command?: string } = {},
): Promise<NotesEmbedded> => {
  const { model, directory, key, engine } = localModel(choice, env, command)
  const { items, total } = await store.business.recordsToEmbed(key, Math.min(maxChunks, Number.MAX_SAFE_INTEGER))
  if (items.length === 0) return { model: model.id, embedded: 0, left: total > 0 }
  const until = stopsAt(deadline)
  let stopped: "deadline" | "cancelled" | undefined
  const embedded = await withLocal(
    model,
    directory,
    threads,
    async (embedder) => {
      let done = 0
      let slowest = 0
      for (let at = 0; at < items.length; at += PER_BATCH) {
        if (signal?.aborted) stopped = "cancelled"
        else if (Date.now() + slowest >= until) stopped = "deadline"
        if (stopped) break
        const started = Date.now()
        const batch = items.slice(at, at + PER_BATCH)
        const vectors = await embedder.embed(
          batch.map(({ text }) => text),
          "passage",
        )
        await store.business.saveRecordVectors(
          key,
          model.dims,
          batch.map(({ text, ...one }, index) => ({
            ...one,
            length: text.length,
            vector: vectors[index] as Float32Array,
          })),
        )
        done += batch.length
        slowest = Math.max(slowest, Date.now() - started)
      }
      return done
    },
    undefined,
    engine,
  )
  return {
    model: model.id,
    embedded,
    left: embedded < total,
    ...(stopped ? { stopped, remaining: total - embedded } : {}),
  }
}

/**
 * The records of these kinds nearer in meaning to `words` than the model's floor, best first. No vector yet is
 * `not_found`, which a lane reports as meaning skipped.
 */
export const nearestBusinessRecords = async (
  store: Pick<MessageStore, "business" | "vectors">,
  words: string,
  {
    kinds,
    limit,
    env,
    command,
    embedders,
  }: {
    kinds: readonly ChunkedRecordKind[]
    limit: number
    env?: NodeJS.ProcessEnv
    command?: string
    embedders?: Pick<WarmEmbedders, "get">
  },
): Promise<NearestRecord[]> => {
  const { model, directory, key, engine } = localModel(await meaningModel(store, env), env, command)
  if (!(await store.business.hasRecordVectors(key, kinds)))
    throw new CliError(
      "not_found",
      `no ${kinds.join(" or ")} has vectors of ${model.id} yet, so only words were matched`,
    )
  const [vector] = await withLocal(
    model,
    directory,
    undefined,
    (embedder) => embedder.embed([words], "query"),
    embedders,
    engine,
  )
  const floor = meaningFloor(key)
  return (await store.business.nearestRecords(key, vector as Float32Array, { kinds, limit })).filter(
    ({ score }) => score > floor,
  )
}
