import { CliError } from "@wirecat/cli-base"
import { parseLucene } from "@wirecat/cli-base/query"
import { isImportedProvider } from "../domain/providers.js"
import type { Embedder } from "../embeddings/embed.js"
import { meaningWords } from "../search/lucene/meaning-parts.js"
import { validateFields } from "../search/lucene/registry.js"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import { questionLookup, questionText } from "../search/question-plan.js"
import type { AccountKey } from "../store/store.js"
import type { ServiceDeps } from "./deps.js"
import { embeddingTarget, type ModelDeps, withEmbedder } from "./embeddings-maintenance.js"
import { meaningModel } from "./meaning-model.js"
import { MEANING_DEPTH, type MeaningLane, type MeaningRanked, type MeaningSkipped } from "./messages-discovery.js"
import { plainWords } from "./pictures.js"

// The text notes embed: `search all` compares cosines across sources, so all must embed one text (IDEA-249).
const meaningText = (question: string): string => {
  try {
    const text = questionLookup(question) === undefined ? question : questionText(question)
    const root = validateFields(parseLucene(text, { ...SEARCH_QUERY, defaultField: "text" })).root
    // `content:invoice` or `budg*` leave notes nothing to embed; mail keeps its words then.
    return meaningWords(root) || plainWords(question)
  } catch (error) {
    if (error instanceof CliError) return plainWords(question)
    throw error
  }
}

/**
 * Discovery's meaning half: the default local model over each message's own vector. It runs only when the model is
 * on disk and vectors exist — never a download, never a remote model — and any failure leaves the words alone.
 */
export const meaningLane =
  (deps: ModelDeps & Pick<ServiceDeps, "store">): MeaningLane =>
  async (question, accounts, shared, within) => {
    const store = await deps.store()
    const target = embeddingTarget(deps, await meaningModel(store, deps.env))
    const skipped = (reason: string, step?: MeaningSkipped["step"]) => ({
      skipped: { reason, model: target.id, ...(step ? { step } : {}) },
    })
    const embedStep = (of: readonly AccountKey[]): MeaningSkipped["step"] =>
      of.length > 0 && of.every(({ provider }) => isImportedProvider(provider)) ? "wcat.sync" : "conversations.rebuild"
    if (!target.installed)
      return embedStep(accounts) === "wcat.sync"
        ? { skipped: { ...skipped(`${target.id} is not downloaded`, "models.download").skipped, imported: true } }
        : skipped(`${target.id} is not downloaded`, "models.download")
    const ready: AccountKey[] = []
    const without: AccountKey[] = []
    // Mail keeps its vectors by thread, not by message: its accounts are read through the mail store.
    const mail = new Map<AccountKey, number>()
    const stored = await store.accounts.storedAccounts()
    for (const one of accounts) {
      const id =
        one.provider === "email"
          ? stored.find(({ provider, account }) => provider === one.provider && account === one.account)?.id
          : undefined
      if (id !== undefined) mail.set(one, Number(id))
      else ((await store.vectors.hasMessageVectors(one, target.key)) ? ready : without).push(one)
    }
    if (ready.length === 0 && mail.size === 0) return skipped("no message has a vector yet", embedStep(without))
    const words = meaningText(question)
    try {
      const ranked: MeaningRanked = []
      if (words) {
        const pks = await within?.()
        const lookUp = async (embedder: Embedder) => {
          const [query] = await embedder.embed([words], "query")
          for (const one of ready) {
            const near = pks
              ? await store.vectors.scoreMessages(one, {
                  model: target.key,
                  query: query as Float32Array,
                  pks,
                  limit: MEANING_DEPTH,
                })
              : await store.vectors.nearestMessages(one, {
                  model: target.key,
                  limit: MEANING_DEPTH,
                  query: query as Float32Array,
                })
            for (const { chatId, messageId, score } of near) ranked.push({ ...one, chatId, id: messageId, score })
          }
          for (const [one, accountId] of mail) {
            const near = await store.mail.nearest(target.key, query as Float32Array, {
              accountId,
              limit: MEANING_DEPTH,
            })
            if (near.length === 0) without.push(one)
            for (const { threadExternalId, externalId, score } of near)
              ranked.push({ ...one, chatId: threadExternalId, id: externalId, score })
          }
        }
        if (shared && !deps.embedders) await lookUp(await shared.get(target.key, () => target.open()))
        else await withEmbedder(deps, target, target.id, {}, lookUp)
      }
      if (ranked.length === 0 && without.length === accounts.length)
        return skipped("no message has a vector yet", embedStep(without))
      return {
        model: target.id,
        ranked: ranked.sort((a, b) => b.score - a.score).slice(0, MEANING_DEPTH),
        ...(without.length
          ? {
              partly: skipped(
                `${without.map(({ provider, account }) => `${provider}:${account}`).join(", ")} has no message vectors yet`,
                embedStep(without),
              ).skipped,
            }
          : {}),
      }
    } catch (error) {
      return skipped(`${target.id} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
