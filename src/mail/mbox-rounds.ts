import type { BudgetStop } from "../background/budget.js"
import type { MailSyncOptions, MailSyncResult } from "./sync-types.js"

/**
 * An mbox file is read `max` messages a round, each round saved, and the rounds go on until the file is read, a round
 * leaves as much as the one before it, or the run's budget or cancel stops it: one import of a large mailbox used to
 * stop at 200. A round whose mail the rules all skipped still moves on, so progress is what is left, not what is saved.
 */
export const mboxRounds = async (
  round: () => Promise<MailSyncResult>,
  { budget, signal }: Pick<MailSyncOptions, "budget" | "signal">,
): Promise<MailSyncResult> => {
  const rounds: MailSyncResult[] = []
  let stopped: BudgetStop | null = null
  for (;;) {
    const one = await round()
    const before = rounds.at(-1)?.remaining
    rounds.push(one)
    if (!one.remaining || (before !== undefined && one.remaining >= before) || signal?.aborted) break
    stopped = budget?.take() ?? null
    if (stopped !== null) break
  }
  const last = rounds.at(-1) as MailSyncResult
  if (rounds.length === 1) return last
  const sum = (pick: (one: MailSyncResult) => number) => rounds.reduce((total, one) => total + pick(one), 0)
  const unreadable = rounds.flatMap((one) => one.unreadable ?? [])
  const attachments = rounds.flatMap((one) => one.attachments ?? [])
  return {
    ...last,
    saved: sum((one) => one.saved),
    // Skipped mail is never stored, so every round lists and skips it again: the most one round skipped is the count.
    skipped: rounds.reduce((most, one) => Math.max(most, one.skipped), 0),
    envelopes: sum((one) => one.envelopes),
    deleted: sum((one) => one.deleted),
    ...(unreadable.length ? { unreadable } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(stopped === null ? {} : { stopped, state: "partial" as const, complete: false }),
  }
}
