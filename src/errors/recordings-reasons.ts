import { NOTIFICATIONS, NOTIFICATIONS_DETAILS } from "./notifications-reasons.js"
import { type Entry, validation } from "./sftp-reasons.js"

/** The owner's rules: recording rules and their prompts, and notification rules (`notifications rules`). */
export const RECORDINGS: Entry[] = [
  ...NOTIFICATIONS,
  validation("template.channel-required", "a message template needs --channel; only prompts have none"),
  validation("template.prompt-channel", "a prompt is kept on channel ai; leave out --channel"),
  validation("template.own-prompt", "an own prompt has no shipped text to go back to; delete removes it"),
  ["template.not-found", "not_found", "there is no prompt by that name, or not in that language"],
  validation("recordings.file-unreadable", "the file given cannot be read; check the path"),
  validation("recordings.file-exists", "the file is there already; an export never replaces a file"),
  validation("template.prompt-name", "a prompt is prompt/<name>: lower-case letters, digits and dashes"),
  ["template.exists", "conflict", "that prompt exists already in that language; edit changes it"],
  validation("template.built-in", "a built-in prompt cannot be removed; reset puts back its shipped text"),
  validation("template.in-use", "a recording rule uses the prompt; change the rule's steps first"),
  validation("recordings.rule-invalid", "the recording rule has a wrong or missing field; nothing was saved"),
  validation("recordings.no-sources", "the recording rule names no source, so it would never run"),
  validation("recordings.source-unknown", "a source or profile the rule names is not known to WireCat"),
  validation("recordings.prompt-unknown", "a step of the rule names a prompt that does not exist"),
  validation("recordings.destination-unsupported", "the rule sends to a place WireCat cannot write to yet"),
  ["recordings.rule-exists", "conflict", "a recording rule by that name exists already"],
  ["recordings.rule-not-found", "not_found", "there is no recording rule by that name or id"],
  ["recordings.owner-only", "permission_error", "only the owner changes recording rules, not an agent"],
  ["recordings.prompt-conflict", "conflict", "an imported prompt has other text than the one saved here"],
  ["recordings.recording-not-found", "not_found", "there is no stored call or meeting with that ref"],
  ["recordings.busy", "conflict", "another run is processing recordings now"],
  ["recordings.limit-reached", "rate_limited", "a limit of the rule, per run or per day, stopped it"],
  ["recordings.model-not-set", "configuration_error", "a step uses the shared AI model, and none is chosen"],
  ["recordings.model-not-allowed", "permission_error", "local only or chat sending stops the step's model"],
  ["recordings.model-failed", "invalid_response", "the step's model gave no answer"],
  ["recordings.answer-invalid", "invalid_response", "the model's answer does not fit the step's output"],
  ["recordings.prompt-failed", "invalid_response", "a step's prompt could not be filled in for the recording"],
  ["recordings.source-unavailable", "configuration_error", "WireCat no longer knows a source's profile"],
  ["recordings.no-transcript", "not_found", "the recording has no transcript"],
  ["recordings.no-summary", "not_found", "the step needs the provider's own summary, and there is none"],
  ["recordings.transcription-failed", "invalid_response", "the source's own CLI could not transcribe the recording"],
  ["recordings.agent-pending", "conflict", "a step waits for the owner's agent to write it"],
  ["recordings.delivery-failed", "provider_error", "a place the rule sends to did not take the outputs"],
  ["recordings.outcome-not-found", "not_found", "there is no proposal or delivery with that id"],
  validation("recordings.text-empty", "the edited text of a proposal is empty; nothing was sent"),
  ["recordings.step-not-pending", "conflict", "the step does not wait for an agent on that recording"],
  ["recordings.agent-other", "permission_error", "the step is written by another agent than the one calling"],
  validation("recordings.agent-answer-invalid", "the agent's answer does not fit the step's output; nothing was saved"),
]

const PROBLEMS = ["rule", "problems", "fix"]
/** Every field of a `RecordingFailure` but its message. */
const FAILURE = ["rule", "recording", "step", "why", "fix", "next", "desktop", "limit"]

export const RECORDINGS_DETAILS: Record<string, readonly string[]> = {
  ...NOTIFICATIONS_DETAILS,
  "recordings.rule-invalid": PROBLEMS,
  "recordings.no-sources": PROBLEMS,
  "recordings.source-unknown": PROBLEMS,
  "recordings.prompt-unknown": PROBLEMS,
  "recordings.destination-unsupported": PROBLEMS,
  "recordings.rule-exists": ["rule"],
  "recordings.prompt-conflict": ["rule", "prompts"],
  "recordings.step-not-pending": ["rule", "step"],
  "recordings.agent-other": ["rule", "step"],
  "recordings.agent-answer-invalid": ["rule", "step", "param"],
  ...Object.fromEntries(
    [
      "limit-reached",
      "model-not-set",
      "model-not-allowed",
      "model-failed",
      "answer-invalid",
      "prompt-failed",
      "source-unavailable",
      "no-transcript",
      "no-summary",
      "transcription-failed",
      "agent-pending",
      "delivery-failed",
    ].map((reason) => [`recordings.${reason}`, FAILURE]),
  ),
}
