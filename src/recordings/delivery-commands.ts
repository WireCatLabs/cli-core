import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import type { ServerSystem } from "../background/system.js"
import { environmentOf } from "../cli/context.js"
import { FETCH, grantsAuthority, LOCAL_WRITE, reachesOtherService, refuseUnderReadOnly } from "../cli/effects.js"
import { itemOf, listOf } from "../cli/envelope.js"
import { readAll } from "../cli/messenger/stdin.js"
import type { AppIdentity } from "../ports/app.js"
import type { RecordingOutcome } from "../store/sqlite/recording-outcomes.js"
import type { MessageStore } from "../store/store.js"
import {
  fromAppOption,
  type RecordingsOptions,
  readGiven,
  refuseAgent,
  withRunLock,
  withStore,
} from "./command-support.js"
import { deliveryFailure, sendRow, type Write, type Written } from "./destinations.js"
import { failureError, failureText, type RecordingFailure, recordingName, recordingRef } from "./failures.js"

const DAY = 86_400_000
/** How long the text of a rejected proposal is kept: long enough to change one's mind, then only that it was. */
export const REJECTED_KEPT_MS = 30 * DAY

const deliveryItem = (store: MessageStore, row: RecordingOutcome) => {
  const recording = store.recordingOutcomes.recording({ key: row.recordingKey })
  const error = row.error as { message?: string; why?: string; fix?: string } | null
  return {
    id: row.id,
    ref: recording ? recordingRef(recording) : row.recordingKey,
    rule: store.recordingRules.get(row.ruleId)?.name ?? String(row.ruleId),
    to: row.what,
    attempt: row.attempt,
    status: row.status as "done" | "failed" | "outcome_unknown" | "proposed" | "rejected",
    result: row.ref,
    edited: (row.output as Write | null)?.edited === true,
    problem: error ? [error.message, error.why].filter(Boolean).join(": ") : null,
    fix: error?.fix ?? null,
  }
}

/** The newest attempt of each write, per rule, of one recording. */
const deliveriesOf = (store: MessageStore, key: string): RecordingOutcome[] => {
  const newest = new Map<string, RecordingOutcome>()
  for (const row of store.recordingOutcomes.history(key))
    if (row.kind === "delivery") newest.set(`${row.ruleId} ${row.what}`, row)
  return [...newest.values()]
}

/** `recordings retry`, `confirm` and `reject`: the writes to places other than WireCat, by the owner. */
export const addDeliveryCommands = (
  recordings: Command,
  app: AppIdentity,
  options: RecordingsOptions,
  systemOf: (command: Command) => ServerSystem,
  recordingFor: (store: MessageStore, ref: string) => { key: string },
): void => {
  const notFound = (message: string) => new CliError("not_found", message, { reason: "recordings.outcome-not-found" })

  const failureOf = (store: MessageStore, row: RecordingOutcome, written: Written): RecordingFailure | undefined => {
    const recording = store.recordingOutcomes.recording({ key: row.recordingKey })
    const rule = store.recordingRules.get(row.ruleId)?.name ?? String(row.ruleId)
    if (written.status === "done" || !recording) return undefined
    return {
      ...deliveryFailure({ command: app.command, recording, what: row.what, written }),
      rule,
      recording: recordingName(recording),
      step: null,
      desktop: `Recordings → ${recordingRef(recording)}`,
    }
  }

  const proposalOf = (store: MessageStore, id: string): RecordingOutcome & { output: Write } => {
    const row = /^\d+$/.test(id) ? store.recordingOutcomes.outcome(Number(id)) : undefined
    if (row?.kind === "delivery" && row.status === "proposed" && row.output)
      return row as RecordingOutcome & { output: Write }
    throw notFound(
      row?.kind === "delivery"
        ? `delivery ${id} is ${row.status}, not waiting for you; only a proposal is confirmed or rejected`
        : `there is no proposal ${id}; ${app.command} recordings show <meeting ref> lists each one with its id`,
    )
  }

  grantsAuthority(
    reachesOtherService(
      annotate(recordings.command("retry"), {
        effects: FETCH,
        partial: true,
        examples: [
          `${app.command} recordings retry meeting:1/42`,
          `${app.command} recordings retry meeting:1/42 hubspot/work:comment:contact`,
        ],
      }),
    ),
  )
    .summary("send a recording's outputs again where sending failed; owner only")
    .description(
      "send again, as a new attempt, each write of a recording that failed. One that may have arrived (outcome_unknown) is sent again only when [place] names it: look in that place first. Owner only",
    )
    .argument("<ref>", "the recording's meeting ref, as recordings list prints it")
    .argument("[place]", "only this place, as recordings show names it; an outcome_unknown write too")
    .addOption(fromAppOption())
    .action(async function (this: Command, ref: string, place: string | undefined) {
      const env = options.env()
      refuseAgent(this, env, "sends a recording's outputs again")
      refuseUnderReadOnly(this, "send recording outputs")
      const { items, failures } = await withRunLock(env, () =>
        withStore(env, async (store) => {
          const { key } = recordingFor(store, ref)
          const prefixed = (what: string) => place === undefined || what === place || what.startsWith(`${place}:`)
          // One that may be there already goes again only when the owner named it, after looking.
          const again = (row: RecordingOutcome) =>
            (row.status === "failed" && prefixed(row.what)) || (row.status === "outcome_unknown" && row.what === place)
          const picked = deliveriesOf(store, key).filter((row) => again(row) && row.output)
          if (picked.length === 0)
            throw notFound(
              `${ref} has no failed write${place ? ` to ${place}` : ""} to send again; ${app.command} recordings show ${ref} lists them`,
            )
          const sent: RecordingOutcome[] = []
          const failed: RecordingFailure[] = []
          for (const row of picked) {
            const write = row.output as Write
            const next = store.recordingOutcomes.add({
              ruleId: row.ruleId,
              recordingKey: row.recordingKey,
              meetingId: row.meetingId,
              kind: "delivery",
              what: row.what,
              status: "outcome_unknown",
              output: write,
            })
            const result = await sendRow(store, systemOf(this), env, next, write)
            sent.push(result.row)
            const failure = failureOf(store, result.row, result.written)
            if (failure) failed.push(failure)
          }
          return { items: sent.map((row) => deliveryItem(store, row)), failures: failed }
        }),
      )
      const [first] = failures
      if (first && failures.length === items.length) {
        for (const one of failures.slice(1)) options.diagnostic(failureText(one))
        throw failureError(first)
      }
      for (const one of failures) options.diagnostic(failureText(one))
      options.output(
        listOf("recordings retry", {
          items,
          limit: Math.max(1, items.length),
          has_more: false,
          ...(items.some((item) => item.status !== "done") ? { meta: { complete: false } } : {}),
        }),
        this,
      )
    })

  grantsAuthority(
    reachesOtherService(
      annotate(recordings.command("confirm"), {
        effects: FETCH,
        examples: [
          `${app.command} recordings confirm 7`,
          `${app.command} recordings confirm 7 --file edited.md`,
          `${app.command} recordings confirm 7 --file -`,
        ],
      }),
    ),
  )
    .summary("send a proposal of a rule that asks first, as proposed or edited; owner only")
    .description(
      "send what a rule with ask_first proposed for one place, as it is or with the text of --file (- reads stdin); an edited text is marked edited. recordings show lists the proposals with their ids. Owner only",
    )
    .argument("<id>", "the proposal's id, as recordings show prints it")
    .option("--file <file>", "send this text instead of the proposed one; - reads stdin")
    .addOption(fromAppOption())
    .action(async function (this: Command, id: string, given: { file?: string }) {
      const env = options.env()
      refuseAgent(this, env, "confirms a recording's proposal")
      refuseUnderReadOnly(this, "confirm a recording proposal")
      const changed = given.file === undefined ? undefined : await editedText(this, given.file)
      const { item, failure } = await withRunLock(env, () =>
        withStore(env, async (store) => {
          const row = proposalOf(store, id)
          const write: Write =
            changed === undefined || changed === row.output.text
              ? row.output
              : { ...row.output, text: changed, edited: true }
          const result = await sendRow(store, systemOf(this), env, row, write)
          return { item: deliveryItem(store, result.row), failure: failureOf(store, result.row, result.written) }
        }),
      )
      if (failure) throw failureError(failure)
      options.output(itemOf(item), this)
    })

  annotate(recordings.command("reject"), {
    effects: LOCAL_WRITE,
    examples: [`${app.command} recordings reject 7`],
  })
    .summary("drop a proposal of a rule that asks first; owner only")
    .description(
      "drop what a rule with ask_first proposed for one place: it is not sent, and not proposed again. Its text is kept 30 days. Owner only",
    )
    .argument("<id>", "the proposal's id, as recordings show prints it")
    .addOption(fromAppOption())
    .action(async function (this: Command, id: string) {
      const env = options.env()
      refuseAgent(this, env, "rejects a recording's proposal")
      refuseUnderReadOnly(this, "reject a recording proposal")
      const item = await withRunLock(env, () =>
        withStore(env, async (store) => {
          const row = proposalOf(store, id)
          return deliveryItem(store, store.recordingOutcomes.change(row.id, { status: "rejected" }))
        }),
      )
      options.output(itemOf(item), this)
    })
}

/** The owner's text for a proposal; an empty one would post an empty comment or note, so it is refused. */
const editedText = async (command: Command, file: string): Promise<string> => {
  const { stdin } = environmentOf(command)
  const text = file === "-" && stdin ? await readAll(stdin) : readGiven(file)
  if (text.trim() === "")
    throw new CliError(
      "validation_error",
      `${file === "-" ? "stdin" : file} holds no text; nothing was sent. Give the text to send, or confirm without --file`,
      { reason: "recordings.text-empty", param: "--file" },
    )
  return text
}
