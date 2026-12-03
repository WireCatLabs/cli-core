/**
 * `local` keeps the audio on this computer; `openai` sends it to an OpenAI-compatible service: the profile's
 * `transcribe_url`, else the shared AI model's address, else OpenAI's.
 */
export const TRANSCRIBE_ENGINES = ["local", "openai"] as const
export type TranscribeEngineName = (typeof TRANSCRIBE_ENGINES)[number]

/**
 * The addresses a profile's `transcribe_url` may name, for a host's schema: https anywhere, plain http only on this
 * computer. The engine checks it again before any recording is read, since the file can be edited by hand.
 */
export { modelAddressAllowed as transcribeUrlAllowed } from "../models/endpoint.js"

/** Where a profile's recordings go and what it pays for is the owner's choice: an agent changes none of these. */
export const TRANSCRIBE_SETTINGS = ["transcribe_engine", "transcribe_model", "transcribe_url"] as const
