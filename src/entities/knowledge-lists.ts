import * as v from "valibot"
import { SECTORS } from "../domain/organization-sectors.js"
import { id, reference, text, time } from "./fields.js"

/** @experimental */
export const organization = v.strictObject({
  id,
  ref: reference,
  kind: v.picklist(["company", "team", "family", "community"]),
  name: text,
  scope: v.picklist(["personal", "work"]),
  sector: v.nullable(v.picklist(SECTORS)),
  own: v.boolean(),
  own_by: v.nullable(v.picklist(["owner", "crm"])),
  created_at: time,
})
/** @experimental */
export const project = v.strictObject({
  id,
  ref: reference,
  key: text,
  name: text,
  kind: v.picklist(["project", "inbox"]),
  type: v.picklist(["work", "client", "personal", "oss", "other"]),
  organization_id: v.nullable(id),
  scope: v.picklist(["personal", "work"]),
  created_at: time,
})
/** @experimental */
export const reminder = v.strictObject({
  id,
  task: text,
  due_at: time,
  timezone: text,
  state: v.picklist(["pending", "leased", "delivered", "cancelled"]),
  revision: v.number(),
  receipt: v.nullable(text),
})
