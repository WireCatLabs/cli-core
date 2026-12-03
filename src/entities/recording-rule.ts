import * as v from "valibot"
import { count, text, time } from "./fields.js"

export const recordingRule = v.strictObject({
  id: count,
  name: text,
  enabled: v.boolean(),
  sources: v.array(text),
  steps: v.array(text),
  deliver: v.array(text),
  limits: v.record(v.string(), v.unknown()),
  created_at: time,
  updated_at: time,
  updated_by: text,
})
