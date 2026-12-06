import type { Command } from "commander"
import { environmentOf } from "../../cli/context.js"
import { embedAfterSync } from "../../cli/sync-meaning.js"
import { embedEvents } from "../../services/notes-search.js"
import type { MessageStore } from "../../store/store.js"

/**
 * What a calendar sync embeds after it saved the events, until its deadline: the events' vectors, or the issue a
 * missing model makes. A run its budget stopped has no time left for the model; the run that finishes the round embeds.
 */
export const syncEmbeddings = async (
  command: Command,
  messages: MessageStore | undefined,
  { stopped, app, env }: { stopped: boolean; app: string; env?: NodeJS.ProcessEnv | undefined },
) => {
  if (stopped || !messages) return { issues: [], missing: [], next: [] }
  const { signal, deadline } = environmentOf(command)
  const ends = deadline?.()
  return embedAfterSync(
    () =>
      embedEvents(messages, {
        ...(ends ? { deadline: ends } : {}),
        ...(signal ? { signal } : {}),
        ...(env ? { env } : {}),
        command: app,
      }),
    { source: "calendar:embeddings", signal },
  )
}
