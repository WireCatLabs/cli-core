import * as v from "valibot"
import { SYSTEM_EVENT_CATEGORIES, SYSTEM_EVENT_LEVELS } from "../system-events/types.js"
import { count, text, time } from "./fields.js"

export const systemEvent = v.strictObject({
  seq: count,
  type: text,
  category: v.picklist(SYSTEM_EVENT_CATEGORIES),
  level: v.picklist(SYSTEM_EVENT_LEVELS),
  tool: text,
  profile: v.nullable(text),
  account_id: v.nullable(count),
  subject: v.nullable(text),
  run: v.nullable(text),
  data: v.record(v.string(), v.union([v.string(), v.number()])),
  count,
  at: time,
  last_at: time,
})
