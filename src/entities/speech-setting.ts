import * as v from "valibot"
import { text } from "./fields.js"

const keySource = v.nullable(v.picklist(["environment", "keyring", "file"]))

/** What every tool transcribes with when a profile sets none of its own transcription settings (`models speech`). */
export const speechSetting = v.strictObject({
  engine: v.picklist(["local", "openai"]),
  /** Whether the owner chose it; `false` is the default, local. */
  chosen: v.boolean(),
  /** The service's speech model; `null` for local. */
  model: v.nullable(text),
  base_url: v.nullable(text),
  /** `speech`: the setting names it; `ai-model`: the shared AI model's address; `openai`: OpenAI's own. */
  address_from: v.nullable(v.picklist(["speech", "ai-model", "openai"])),
  origin: v.nullable(text),
  /** Whether recordings leave this computer for the service. */
  leaves_computer: v.boolean(),
  /** `stored: null` when the keyring did not answer. */
  key: v.strictObject({ stored: v.nullable(v.boolean()), source: keySource }),
})

export const changedSpeechSetting = v.strictObject({ ...speechSetting.entries, changed: v.boolean() })

/** A key stored for an address (`models ai keys set`). */
export const storedAiKey = v.strictObject({ origin: text, stored: v.literal(true), source: keySource })

/**
 * A key removed for an address: `removed_from` where it was, `still_found` a place that still answers for it. With
 * `keyring_answered: false` the OS keyring could not be asked, so a key kept there may remain.
 */
export const removedAiKey = v.strictObject({
  origin: text,
  removed: v.boolean(),
  removed_from: v.array(v.picklist(["keyring", "file"])),
  still_found: keySource,
  keyring_answered: v.boolean(),
})
