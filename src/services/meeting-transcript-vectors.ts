import type { MessageStore } from "../store/store.js"
import { localModel, type NotesEmbedded, type NotesEmbedOptions, stopsAt, withLocal } from "./notes-search.js"

/** Passages one local batch embeds: one short transaction saves each, so a stop keeps every batch before it. */
const PER_BATCH = 8

/**
 * Splits the meeting transcripts no run has split yet and embeds their passages, in every account of the store: a
 * Zoom import and a phone recorder's transcripts alike. Only `meetings embeddings` embedded them before, one account
 * and one batch per run, so a sync left them found by words only.
 */
export const embedMeetingTranscripts = async (
  store: Pick<MessageStore, "accounts" | "meetingVectors">,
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
  const pending: { accountId: number }[] = []
  let tooLong = 0
  for (const { id: accountId } of await store.accounts.storedAccounts()) {
    let afterTranscriptId: number | undefined
    for (;;) {
      signal?.throwIfAborted()
      const page = await store.meetingVectors.rebuild({
        accountId,
        unsplitOnly: true,
        ...(afterTranscriptId === undefined ? {} : { afterTranscriptId }),
      })
      tooLong += page.skipped ?? 0
      if (!page.hasMore || page.nextTranscriptId === undefined) break
      afterTranscriptId = page.nextTranscriptId
    }
    const { chunks, embedded } = await store.meetingVectors.status({ accountId, model: key })
    if (chunks > embedded) pending.push({ accountId })
  }
  const skipped = tooLong ? { tooLong } : {}
  if (pending.length === 0) return { model: model.id, embedded: 0, left: false, ...skipped }
  const until = stopsAt(deadline)
  let stopped: "deadline" | "cancelled" | undefined
  const embedded = await withLocal(
    model,
    directory,
    threads,
    async (embedder) => {
      let done = 0
      let slowest = 0
      for (const { accountId } of pending) {
        let afterHash: string | undefined
        for (;;) {
          if (signal?.aborted) stopped = "cancelled"
          else if (Date.now() + slowest >= until) stopped = "deadline"
          const room = Math.min(PER_BATCH, maxChunks - done)
          if (stopped || room <= 0) return done
          const started = Date.now()
          const page = await store.meetingVectors.chunksToEmbed(key, {
            accountId,
            limit: room,
            ...(afterHash === undefined ? {} : { afterHash }),
          })
          const { items } = page
          afterHash = page.nextHash
          if (items.length === 0) {
            if (page.hasMore) continue
            break
          }
          const vectors = await embedder.embed(
            items.map(({ text }) => text),
            "passage",
          )
          const { saved } = await store.meetingVectors.saveCurrent(
            key,
            model.dims,
            items.map(({ hash }, index) => ({ hash, vector: vectors[index] as Float32Array })),
            { accountId },
          )
          done += saved
          slowest = Math.max(slowest, Date.now() - started)
          if (!page.hasMore) break
        }
      }
      return done
    },
    undefined,
    engine,
  )
  let remaining = 0
  for (const { accountId } of pending) {
    const { chunks, embedded: done } = await store.meetingVectors.status({ accountId, model: key })
    remaining += chunks - done
  }
  return {
    model: model.id,
    embedded,
    left: remaining > 0,
    ...(stopped ? { stopped, remaining } : {}),
    ...skipped,
  }
}
