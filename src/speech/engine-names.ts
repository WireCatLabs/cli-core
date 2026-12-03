/** `local` keeps the audio on this computer; `openai` sends it to OpenAI or the compatible address of the AI model. */
export const TRANSCRIBE_ENGINES = ["local", "openai"] as const
export type TranscribeEngineName = (typeof TRANSCRIBE_ENGINES)[number]

/** Where a profile's recordings go and what it pays for is the owner's choice: an agent changes neither. */
export const TRANSCRIBE_SETTINGS = ["transcribe_engine", "transcribe_model"] as const
