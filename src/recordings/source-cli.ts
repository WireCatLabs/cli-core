import { errorLineOf } from "../background/deliver.js"
import { findProgram } from "../background/schedules.js"
import { type ServerSystem, TIMED_OUT } from "../background/system.js"

/** The sources whose own CLI can turn a stored recording into text, with the prefix of their variables. */
const TRANSCRIBERS: Record<string, string> = { beeline: "BEELINE", pbx: "PBX", b24: "B24" }

export const canTranscribe = (tool: string) => tool in TRANSCRIBERS

const TRANSCRIBE_TIMEOUT_MS = 30 * 60_000

const failedCall = (stdout: string) => {
  try {
    const answer = JSON.parse(stdout) as { item?: { failed?: { message?: string; fix?: string | null }[] } }
    return answer.item?.failed?.[0]
  } catch {
    return undefined
  }
}

const queryFor = (providerId: string) => `provider_id:"${providerId.replace(/["\\]/g, "\\$&")}"`

/** The same request as a command the owner can paste. */
export const transcribeCommand = (tool: string, profile: string, providerId: string) =>
  `${tool} ${profile} meetings transcribe '${queryFor(providerId).replaceAll("'", `'\\''`)}'`

/** Asks the source's own CLI, with its own engine setting, to transcribe one recording; why not, when it did not. */
export const transcribeAtSource = async (
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  source: { tool: string; profile: string },
  providerId: string,
): Promise<{ why: string; fix?: string } | undefined> => {
  const program = findProgram(source.tool, env, system.platform)
  if (!program) return { why: `${source.tool} is not installed, or not on PATH` }
  // The profile in the command must win over one the environment names.
  const { [`${TRANSCRIBERS[source.tool]}_PROFILE`]: _, ...childEnv } = env
  const argv = [program, source.profile, "meetings", "transcribe", queryFor(providerId), "--json"]
  const ran = await system.run(argv, childEnv, { timeoutMs: TRANSCRIBE_TIMEOUT_MS })
  if (ran.code === TIMED_OUT) return { why: `${source.tool} did not finish in 30 minutes` }
  if (ran.code !== 0) return { why: errorLineOf(ran.stderr)?.message || `${source.tool} ended with code ${ran.code}` }
  const failed = failedCall(ran.stdout)
  return failed ? { why: failed.message ?? "no reason given", ...(failed.fix ? { fix: failed.fix } : {}) } : undefined
}
