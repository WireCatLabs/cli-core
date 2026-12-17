import { CliError, indent, type Renderer, type RenderFormat, type Streams } from "@wirecat/cli-base"
import {
  type HermesInstall,
  installHermesSkill,
  installSkill,
  type RunProgram,
  type SkillApp,
  type SkillTarget,
} from "@wirecat/cli-base/skill"
import { readSecret, type SecretInput } from "../terminal/prompt.js"
import { inputPolicy } from "./input-policy.js"

/** The answers a CLI offers until it installs through `installAgentSkill`; a hand-made mapping sends hermes astray. */
export const AGENTS = ["none", "codex", "cursor", "claude", "gemini", "all"] as const
/** Every answer, for a CLI whose setup installs through `installAgentSkill`: pass it to `agentFor` and `--agent`. */
export const SETUP_AGENTS = ["none", "codex", "cursor", "claude", "gemini", "hermes", "all"] as const
export type Agent = (typeof AGENTS)[number]
export type SetupAgent = (typeof SETUP_AGENTS)[number]

/**
 * What the agent question means, said before it: the answer picks a folder, not one program, so one answer covers
 * every agent that reads that folder. `all` leaves Hermes out, as `skill install --for all` does: it changes Hermes's
 * own settings.
 */
export const agentHint = (command: string, agents: readonly SetupAgent[] = SETUP_AGENTS): readonly string[] => [
  `A skill is the instructions your AI agent reads to use ${command}. codex, cursor and gemini share ~/.agents/skills,`,
  agents.includes("hermes")
    ? "claude reads ~/.claude/skills, all writes both. hermes also adds ~/.agents/skills to Hermes's settings (all does not)."
    : "claude reads ~/.claude/skills, and all writes both.",
]

export interface AgentSkill {
  written: string[]
  /** How Hermes reads the skill, for `hermes`. */
  hermes?: HermesInstall
  /** Why nothing was written for `hermes`: Hermes is not installed here. Setup goes on; `skill install` adds it later. */
  skipped?: string
}

/**
 * Installs the skill where `agent` reads it — the one mapping from a setup answer to folders, so every CLI's setup
 * writes the same places. `hermes` goes through Hermes's own settings, and is skipped with a reason, not failed, when
 * Hermes is not installed: setup runs it after the sign-in, which must not look failed.
 */
export const installAgentSkill = (
  app: SkillApp,
  skill: URL,
  agent: SetupAgent,
  { env, run }: { env: Readonly<Record<string, string | undefined>>; run?: RunProgram },
): AgentSkill => {
  if (agent === "none") return { written: [] }
  if (agent === "hermes") {
    try {
      return installHermesSkill(app, skill, run ? { env, run } : { env })
    } catch (error) {
      if (error instanceof CliError && error.code === "not_found") return { written: [], skipped: error.message }
      throw error
    }
  }
  const targets: readonly SkillTarget[] =
    agent === "all" ? ["claude", "agents"] : [agent === "claude" ? "claude" : "agents"]
  return { written: installSkill(app, skill, { targets, env }) }
}

const DETAIL = 6

/**
 * A person sees each step as a heading with its details indented under it. `--quiet` hides both, as it
 * hides notes; a machine mode keeps the plain notes it always had, since stderr there is a log.
 */
export const screenFor = (
  context: { format: RenderFormat; streams: Pick<Streams, "diagnostic">; renderer: Pick<Renderer, "note"> },
  quiet: boolean,
  steps: number,
) => {
  const person = context.format === "pretty"
  const say = (text: string) => {
    if (!quiet) context.streams.diagnostic(text)
  }
  return {
    step: (index: number, title: string) =>
      person ? say(`\n[${index}/${steps}] ${title}`) : context.renderer.note(`${index}/${steps} — ${title}`),
    detail: (text: string) => (person ? say(indent(text, DETAIL)) : context.renderer.note(text)),
    title: (text: string) => (person ? say(text) : context.renderer.note(text)),
    indent: person ? DETAIL : 0,
  }
}

/** Asks only a person at a terminal; every other run gets "none", so no agent is ever installed unasked. */
export const agentFor = async (
  context: { format: RenderFormat; stdin: NodeJS.ReadableStream & { isTTY?: boolean } },
  given: Agent | undefined,
  pad: number,
  prompt: Pick<SecretInput, "input" | "output" | "signal"> = {},
): Promise<Agent> => askSetupAgent(context, given, pad, prompt)

/**
 * `agentFor` with the CLI's `command` in the hint, and `agents` to offer: `SETUP_AGENTS` adds `hermes`, for a CLI
 * that installs through `installAgentSkill`. Answers only one of those offered.
 */
export const askSetupAgent = async <A extends SetupAgent = Agent>(
  context: { format: RenderFormat; stdin: NodeJS.ReadableStream & { isTTY?: boolean } },
  given: A | undefined,
  pad: number,
  prompt: Pick<SecretInput, "input" | "output" | "signal"> & { command?: string; agents?: readonly A[] } = {},
): Promise<A> => {
  if (given) return given
  const none = "none" as A
  if (context.format !== "pretty" || !context.stdin.isTTY || inputPolicy(context.stdin).noInput) return none
  const { command = "this tool", agents = AGENTS as readonly SetupAgent[] as readonly A[], ...input } = prompt
  const margin = " ".repeat(pad)
  const choices = [...agents.filter((agent) => agent !== "none"), "none"].join("/")
  ;(input.output ?? process.stderr).write(
    agentHint(command, agents)
      .map((line) => `${margin}${line}\n`)
      .join(""),
  )
  const answer =
    (
      await readSecret(`${margin}Agent [${choices}] (none): `, {
        ...input,
        echo: true,
      })
    )
      .trim()
      .toLowerCase() || "none"
  const agent = agents.find((known) => known === answer)
  if (agent === undefined)
    throw new CliError("validation_error", `unknown agent — choose ${agents.join(", ")} with --agent`)
  return agent
}
