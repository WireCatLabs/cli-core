import { type Entry, validation } from "./sftp-reasons.js"

/** Recording rules and their prompts (`recordings rules`, `templates … prompt/<name>`). */
export const RECORDINGS: Entry[] = [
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
]

const PROBLEMS = ["rule", "problems", "fix"]

export const RECORDINGS_DETAILS: Record<string, readonly string[]> = {
  "recordings.rule-invalid": PROBLEMS,
  "recordings.no-sources": PROBLEMS,
  "recordings.source-unknown": PROBLEMS,
  "recordings.prompt-unknown": PROBLEMS,
  "recordings.destination-unsupported": PROBLEMS,
  "recordings.rule-exists": ["rule"],
  "recordings.prompt-conflict": ["rule", "prompts"],
}
