import { readFileSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { environmentOf } from "../cli/context.js"
import { LOCAL_WRITE, proposesOnly } from "../cli/effects.js"
import { itemOf } from "../cli/envelope.js"
import type { AppIdentity } from "../ports/app.js"
import { agentOf, currentCaller } from "../runs/run-context.js"
import type { MessageStore } from "../store/store.js"
import { type RecordingsOptions, ruleOf, withStore } from "./command-support.js"
import type { RuleBody } from "./rule.js"
import { outputSource } from "./runner.js"
import { agentMayWrite, parseOutput, storedOutput } from "./steps.js"

/**
 * `recordings update`: the owner's agent writes a step the rule left to it. A store-only write that fills one pending
 * step, so it is let through the read-only lock as a proposal is, and changes no rule or prompt.
 */
export const addAgentCommands = (
  recordings: Command,
  app: AppIdentity,
  options: RecordingsOptions,
  recordingFor: (store: MessageStore, ref: string) => { key: string; meetingId: number },
): void => {
  proposesOnly(
    annotate(recordings.command("update"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} recordings update meeting:1/42 "sales calls" summary --file answer.json`],
    }),
  )
    .summary("write the answer of a step a rule leaves to your agent")
    .description(
      'write the answer of a step left to your agent (model "agent", or "default" while no AI model is set), while it waits: recordings show prints its prompt and the shape it takes (text, or the note or tasks JSON). The next run goes on with the later steps and the places. It changes no rule or prompt',
    )
    .argument("<ref>", "the recording's meeting ref, as recordings list prints it")
    .argument("<rule>", "the rule's name or id")
    .argument("<step>", "the step's id")
    .requiredOption("--file <file>", "the answer: a file, or - for standard input")
    .action(async function (this: Command, ref: string, ruleRef: string, stepId: string, given: { file: string }) {
      const env = options.env()
      // Over MCP the process environment is the server's; the call's own caller names the agent.
      const runCaller = environmentOf(this).agent?.caller ?? currentCaller()
      const caller = runCaller ? runCaller.agent?.kind : agentOf(env)?.kind
      const answer = readAnswer(given.file)
      const item = await withStore(env, (store) => {
        const recording = recordingFor(store, ref)
        const rule = ruleOf(store, ruleRef, app)
        const step = (rule.body as RuleBody).steps.find((one) => one.id === stepId)
        const row = store.recordingOutcomes
          .latest(rule.id, recording.key)
          .find((one) => one.kind === "step" && one.what === stepId)
        if (!agentMayWrite(step) || row?.status !== "pending")
          throw new CliError(
            "conflict",
            `step ${stepId} of rule ${rule.name} does not wait for an agent on ${ref}; ${app.command} recordings show ${ref} lists the steps that do`,
            { reason: "recordings.step-not-pending", rule: rule.name, step: stepId },
          )
        // A guard against the wrong agent's answer, not a security boundary: any session of that harness passes.
        if (step.agent !== undefined && caller !== step.agent)
          throw new CliError(
            "permission_error",
            `step ${step.id} of rule ${rule.name} is written by ${step.agent}, and this is ${caller ?? "not an agent"}; nothing was saved. Run it from a ${step.agent} session, or have the owner remove "agent" from the step with ${app.command} recordings rules update ${JSON.stringify(rule.name)}`,
            { reason: "recordings.agent-other", rule: rule.name, step: step.id },
          )
        const output = parseOutput(step.output, answer)
        if ("problem" in output)
          throw new CliError(
            "validation_error",
            `the answer is not a ${step.output}: ${output.problem}; nothing was saved`,
            { reason: "recordings.agent-answer-invalid", rule: rule.name, step: step.id, param: "--file" },
          )
        const agent = caller ?? "agent"
        store.recordingOutcomes.saveOutput(
          recording.meetingId,
          outputSource(rule.id, step.id),
          storedOutput(output, { rule: rule.name, step: step.id, prompt: step.prompt, model: agent }),
        )
        const done = store.recordingOutcomes.change(row.id, { status: "done", output, model: agent, error: null })
        return { ref, rule: rule.name, step: step.id, status: done.status, model: agent }
      })
      options.output(itemOf(item), this)
    })
}

const readAnswer = (path: string): string => {
  try {
    return readFileSync(path === "-" ? 0 : path, "utf8")
  } catch (error) {
    throw new CliError("validation_error", `${path} cannot be read: ${(error as NodeJS.ErrnoException).code}`, {
      reason: "recordings.file-unreadable",
      param: "--file",
    })
  }
}
