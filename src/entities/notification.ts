import * as v from "valibot"
import { DELIVERY_STATUSES } from "../store/sqlite/notifications.js"
import { SYSTEM_EVENT_LEVELS } from "../system-events/types.js"
import { count, text, time } from "./fields.js"

const delivery = v.strictObject({
  route: text,
  status: v.picklist(DELIVERY_STATUSES),
  attempts: count,
  error_code: v.nullable(text),
  sent_at: v.nullable(time),
  next_at: v.nullable(time),
})

export const notification = v.strictObject({
  id: count,
  rule: v.nullable(text),
  event_seq: v.nullable(count),
  key: text,
  level: v.picklist(SYSTEM_EVENT_LEVELS),
  tool: text,
  profile: v.nullable(text),
  subject: v.nullable(text),
  title: v.nullable(text),
  body: v.nullable(text),
  read: v.boolean(),
  deliveries: v.array(delivery),
  created_at: time,
  read_at: v.nullable(time),
})

export const notificationRule = v.strictObject({
  name: text,
  enabled: v.boolean(),
  shipped: v.boolean(),
  changed: v.boolean(),
  match: text,
  to: v.array(text),
  quiet_hours: v.nullable(text),
  bypass_quiet: v.boolean(),
  dedupe: text,
})
