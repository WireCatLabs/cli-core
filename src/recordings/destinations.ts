import { existsSync, linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { timezoneOf } from "@wirecat/cli-base/query"
import { errorLineOf } from "../background/deliver.js"
import { findProgram } from "../background/schedules.js"
import { type ServerSystem, TIMED_OUT } from "../background/system.js"
import { wallClock } from "../cli/local-times.js"
import type { RecordingOutcome, StoredRecording } from "../store/sqlite/recording-outcomes.js"
import type { MessageStore } from "../store/store.js"
import { recordingRef } from "./failures.js"
import type { Subject } from "./recording-view.js"
import { destinationName, type RuleBody, type RuleDestination } from "./rule.js"
import type { StepOutput } from "./steps.js"

/**
 * One write to one place, as plain data: the run log keeps it, so the owner reads what is sent before it goes.
 * `edited`: the owner changed the proposed text before confirming it.
 */
export type Write = { what: string; text: string; edited?: true } & (
  | {
      to: "crm"
      tool: string
      profile: string
      kind: "comment" | "task"
      subject: string
      title?: string
      due?: string
    }
  | { to: "notion"; profile: string; place: ["--parent" | "--into", string]; title: string }
  | { to: "folder"; folder: string; name: string; replaces?: string }
)

export interface Skip {
  why: string
  fix: string
}

/** What a write ended in. `unknown`: it may have happened, so it is never repeated by itself. */
export type Written =
  | { status: "done"; ref: string | null }
  | { status: "failed" | "outcome_unknown"; why: string; fix: string }

const bullets = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n")

/** An output as Markdown, which every place shows readably. */
export const textOf = (output: StepOutput): string => {
  if (output.shape === "text") return output.text
  if (output.shape === "tasks")
    return bullets(output.tasks.map(({ title, due, assignee }) => [title, assignee, due].filter(Boolean).join(" · ")))
  return [output.overview, bullets(output.next_steps)].filter(Boolean).join("\n\n")
}

const stepsOf = (destination: { steps?: string[] | undefined }, body: RuleBody) =>
  destination.steps ?? body.steps.map((step) => step.id)

const pageOf = (destination: { steps?: string[] | undefined }, body: RuleBody, outputs: Record<string, StepOutput>) => {
  const picked = stepsOf(destination, body).filter((id) => outputs[id])
  return picked
    .map((id) => `${picked.length > 1 ? `## ${id}\n\n` : ""}${textOf(outputs[id] as StepOutput)}`)
    .join("\n\n")
}

const dayOf = ({ recording }: Subject) =>
  wallClock(timezoneOf()).date(new Date(recording.startedAt ?? recording.createdAt).toISOString())

const titleOf = (subject: Subject) =>
  `${dayOf(subject)} ${subject.client?.name ?? subject.recording.title ?? subject.client?.phone ?? subject.source.tool}`

/** The CRM records a recording goes on: its client's one contact there, and that contact's one open deal. */
const subjectsOf = async (
  store: MessageStore,
  destination: Extract<RuleDestination, { to: "crm" }>,
  { client }: Subject,
): Promise<string[] | Skip> => {
  const { tool, profile } = destination
  const account = (await store.accounts.profiles())[tool]?.[profile]
  if (!account)
    return { why: `${tool} has no profile "${profile}" in WireCat any more`, fix: `${tool} ${profile} session start` }
  const people = `${tool} ${profile} people list`
  if (!client) return { why: "WireCat does not know who the client is", fix: people }
  if (client.personId === null) return { why: `the client is not linked to a person in ${tool}`, fix: people }
  const person = `person:${client.personId}`
  const contacts = await store.crm.externalIdsOf(account, person)
  const [contact] = contacts
  if (!contact || contacts.length > 1)
    return {
      why: contact
        ? `the client has ${contacts.length} contacts in ${tool} ${profile}`
        : `the client has no contact in ${tool} ${profile}`,
      fix: contact ? people : `${tool} ${profile} sync`,
    }
  const found = [`person:crm:${contact}`]
  if (destination.on === "contact+deal") {
    const { items } = await store.deals.list({ account, person, status: "open", limit: 2 })
    if (items.length === 1 && items[0]) found.push(items[0].ref)
  }
  return found
}

/** Every write one destination needs, or why it gets none. Writes nothing itself. */
export const planned = async (
  store: MessageStore,
  rule: { name: string; body: RuleBody },
  destination: RuleDestination,
  subject: Subject,
  outputs: Record<string, StepOutput>,
): Promise<Write[] | Skip> => {
  const name = destinationName(destination)
  if (destination.to === "wirecat") return []
  if (destination.to === "notion") {
    const place: ["--parent" | "--into", string] = destination.parent
      ? ["--parent", destination.parent]
      : ["--into", destination.into ?? ""]
    const text = pageOf(destination, rule.body, outputs)
    return [{ to: "notion", what: name, profile: destination.profile, place, title: titleOf(subject), text }]
  }
  if (destination.to === "folder")
    return [
      {
        to: "folder",
        what: name,
        folder: destination.path,
        name: fileName(titleOf(subject)),
        text: fileText(destination, rule, subject, outputs),
      },
    ]
  const { tool, profile } = destination
  const subjects = await subjectsOf(store, destination, subject)
  if (!Array.isArray(subjects)) return subjects
  const comment = destination.comment === undefined ? undefined : outputs[destination.comment]
  const tasks = destination.tasks === undefined ? undefined : outputs[destination.tasks]
  const on = subjects.at(-1) as string
  return [
    // One write for each record: amoCRM and Attio take a single subject.
    ...(comment
      ? subjects.map((one, index) => ({
          to: "crm" as const,
          what: `${name}:comment:${index === 0 ? "contact" : "deal"}`,
          tool,
          profile,
          kind: "comment" as const,
          subject: one,
          text: `${textOf(comment)}\n\nWireCat, ${rule.name}`,
        }))
      : []),
    ...(tasks?.shape === "tasks"
      ? tasks.tasks.map((task, index) => ({
          to: "crm" as const,
          what: `${name}:task:${index + 1}`,
          tool,
          profile,
          kind: "task" as const,
          subject: on,
          title: task.title,
          text: "",
          ...(task.due && /^\d{4}-\d{2}-\d{2}$/.test(task.due) ? { due: task.due } : {}),
        }))
      : []),
  ]
}

/** A name every file system takes: no separators or control characters, and never hidden. */
const fileName = (title: string) =>
  title
    .normalize("NFC")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it takes out
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 100) || "recording"

const fileText = (
  destination: Extract<RuleDestination, { to: "folder" }>,
  rule: { name: string; body: RuleBody },
  subject: Subject,
  outputs: Record<string, StepOutput>,
) => {
  const { recording, source, client, deal, details } = subject
  const people = details.participants.map((one) => one.person?.name ?? one.displayName ?? one.email).filter(Boolean)
  const linked = (name: string) => (destination.format === "obsidian" ? `[[${fileName(name)}]]` : name)
  const front = {
    date: new Date(recording.startedAt ?? recording.createdAt).toISOString(),
    source: `${source.tool} ${source.profile}`,
    recording: `meeting:${recording.accountId}/${recording.meetingId}`,
    rule: rule.name,
    people: people.map((name) => linked(name as string)),
    ...(client?.name ? { client: linked(client.name) } : {}),
    ...(deal ? { deal: deal.title } : {}),
  }
  // A JSON value is a YAML value, so names other people chose cannot add a field.
  const lines = Object.entries(front).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
  return `---\n${lines.join("\n")}\n---\n\n${pageOf(destination, rule.body, outputs)}\n`
}

const PREFIX: Record<string, string> = { hubspot: "HUBSPOT", attio: "ATTIO", b24: "B24", amo: "AMO", notion: "NOTION" }
const TIMEOUT_MS = 120_000

const argvOf = (write: Exclude<Write, { to: "folder" }>): string[] => {
  if (write.to === "notion")
    return [
      "notion",
      write.profile,
      "documents",
      "create",
      ...write.place,
      "--title",
      write.title,
      "--file",
      "-",
      "--json",
    ]
  // The text goes on stdin: a command line is seen by every program on the computer and has a length limit.
  return [
    write.tool,
    write.profile,
    "activities",
    "create",
    write.kind,
    `--subject=${write.subject}`,
    ...(write.title ? [`--title=${write.title}`] : []),
    ...(write.text ? ["--text-file", "-"] : []),
    ...(write.due ? [`--due=${write.due}`] : []),
    "--json",
  ]
}

const PROBE_TIMEOUT_MS = 20_000

/** What the installed CLI's `activities create` takes: `comment`, `task` or both, and the text on stdin. */
export interface ActivityCreate {
  kinds: readonly string[]
  textFile: boolean
}

/**
 * What the installed CLI's `activities create` takes, from its own command contract. `undefined` when it is not
 * installed or does not answer, so the send says why later instead of a guess now.
 */
export const activityCreateOf = async (
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  tool: string,
): Promise<ActivityCreate | undefined> => {
  const program = findProgram(tool, env, system.platform)
  if (!program) return undefined
  const { [`${PREFIX[tool]}_PROFILE`]: _, ...childEnv } = env
  try {
    const ran = await system.run([program, "commands", "info", "activities", "create", "--json"], childEnv, {
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    // An older CLI without the command creates neither.
    if (ran.code !== 0)
      return errorLineOf(ran.stderr)?.message.startsWith("unknown command path")
        ? { kinds: [], textFile: false }
        : undefined
    const contract = JSON.parse(ran.stdout) as {
      inputSchema?: {
        properties?: {
          arguments?: { properties?: { kind?: { enum?: unknown } } }
          options?: { properties?: Record<string, unknown> }
        }
      }
    }
    const kinds = contract.inputSchema?.properties?.arguments?.properties?.kind?.enum
    if (!Array.isArray(kinds)) return undefined
    return {
      kinds: kinds.filter((one): one is string => typeof one === "string"),
      textFile: contract.inputSchema?.properties?.options?.properties?.["text-file"] !== undefined,
    }
  } catch {
    return undefined
  }
}

const refIn = (stdout: string): string | null => {
  try {
    const { item } = JSON.parse(stdout) as {
      item?: { activity?: { external_id?: string }; page?: { id?: string; url?: string }; url?: string; id?: string }
    }
    return item?.activity?.external_id ?? item?.page?.url ?? item?.page?.id ?? item?.url ?? item?.id ?? null
  } catch {
    return null
  }
}

/** Sends one write. `earlier` is the file it made before, which it replaces. */
export const send = async (system: ServerSystem, env: NodeJS.ProcessEnv, write: Write): Promise<Written> => {
  if (write.to === "folder") return writeFile(write)
  const [tool, ...args] = argvOf(write) as [string, ...string[]]
  const program = findProgram(tool, env, system.platform)
  if (!program)
    return {
      status: "failed",
      why: `${tool} is not installed, or not on PATH`,
      fix: `install ${tool}, then run the command under Next`,
    }
  const { [`${PREFIX[tool]}_PROFILE`]: _, ...childEnv } = env
  const ran = await system.run([program, ...args], childEnv, {
    timeoutMs: TIMEOUT_MS,
    ...(write.text ? { input: write.text } : {}),
  })
  if (ran.code === 0) return { status: "done", ref: refIn(ran.stdout) }
  const error = errorLineOf(ran.stderr)
  if (error?.message.includes("unknown option '--text-file'"))
    return {
      status: "failed",
      why: `the installed ${tool} is too old to read the text from stdin, and WireCat does not put it on the command line, where other programs see it`,
      fix: `${tool} upgrade`,
    }
  const look = `look in ${tool} ${write.profile} whether it is there`
  if (ran.code === TIMED_OUT)
    return { status: "outcome_unknown", why: `${tool} did not answer in 2 minutes`, fix: look }
  // No error from the CLI itself: it was stopped from outside, perhaps after the write arrived.
  if (!error)
    return { status: "outcome_unknown", why: `${tool} ended with code ${ran.code} and said why not`, fix: look }
  const why = error.message || `${tool} ended with code ${ran.code}`
  if (error.code === "outcome_unknown") return { status: "outcome_unknown", why, fix: look }
  const asks = /^(\S+) asks before it acts/.exec(error.message)?.[1]
  return {
    status: "failed",
    why: asks ? `${tool} ${write.profile} asks before ${asks}, and nobody can answer in the background` : why,
    fix: asks
      ? `${tool} ${write.profile} config set permissions.${asks} allow, or set ask_first in the rule`
      : `${tool} ${write.profile} session status --check`,
  }
}

/**
 * Sends the write a ledger row holds. The row says `outcome_unknown` while the CLI works, so a run killed then never
 * sends it twice by itself.
 */
export const sendRow = async (
  store: MessageStore,
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  row: RecordingOutcome,
  write: Write,
): Promise<{ row: RecordingOutcome; written: Written }> => {
  const outcomes = store.recordingOutcomes
  outcomes.change(row.id, { status: "outcome_unknown", output: write, error: null })
  const written = await send(system, env, write)
  if (written.status === "done")
    return { row: outcomes.change(row.id, { status: "done", ref: written.ref, error: null }), written }
  const error = { message: `${write.what} did not take the outputs`, why: written.why, fix: written.fix }
  return { row: outcomes.change(row.id, { status: written.status, error }), written }
}

/** A write that did not end done, as the run reports it: what to check, and the command that sends it again. */
export const deliveryFailure = ({
  command,
  recording,
  what,
  written,
}: {
  command: string
  recording: StoredRecording
  what: string
  written: Extract<Written, { why: string }>
}) => {
  const retry = `${command} recordings retry ${recordingRef(recording)} ${what}`
  return {
    reason: "recordings.delivery-failed",
    message: `${what} did not take the outputs`,
    why: written.why,
    fix: written.fix,
    next:
      written.status === "failed"
        ? `then send it again: ${retry}; the other places got theirs`
        : `it is not sent again by itself, as it may be there: if it is not, ${retry}`,
  }
}

const writeFile = (write: Extract<Write, { to: "folder" }>): Written => {
  const part = join(write.folder, `.${process.pid}.wirecat-part`)
  try {
    mkdirSync(write.folder, { recursive: true })
    writeFileSync(part, write.text)
    if (write.replaces && existsSync(write.replaces)) {
      renameSync(part, write.replaces)
      return { status: "done", ref: write.replaces }
    }
    return { status: "done", ref: linkFree(part, write.folder, write.name) }
  } catch (error) {
    rmSync(part, { force: true })
    // Not the message: it holds the file's name, which may hold the meeting's title.
    const { code } = error as NodeJS.ErrnoException
    return {
      status: "failed",
      why:
        code === "EACCES" || code === "EPERM"
          ? `WireCat may not write to ${write.folder}`
          : `the file could not be written in ${write.folder} (${code ?? "unknown error"})`,
      fix: `make ${write.folder} a folder you can write to, or change the rule's path`,
    }
  }
}

/** Gives the written file a name no file has, so two calls with one client on one day get two files. */
const linkFree = (part: string, folder: string, name: string): string => {
  for (let copy = 1; ; copy += 1) {
    const path = join(folder, `${name}${copy === 1 ? "" : ` ${copy}`}.md`)
    try {
      linkSync(part, path)
      rmSync(part)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
}
