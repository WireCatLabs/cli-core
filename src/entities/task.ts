import * as v from "valibot"
import { TASK_TYPES } from "../domain/knowledge.js"
import { PRIORITY_LABELS, TASK_ORIGINS, TASK_STATES } from "../tasks/index.js"
import { about, id, reference, text, time } from "./fields.js"

export const closeSuggestion = v.strictObject({
  as: v.picklist(["done", "dismissed"]),
  by: about(text, "The agent's name."),
  certainty: about(v.number(), "0–1, as the agent rated it."),
  reason: v.nullable(text),
  at: time,
})

export const task = v.strictObject({
  ref: reference,
  id,
  key: about(
    v.optional(v.nullable(text)),
    "The readable key: `Q-15` for a task found in a message from now on, `IN1A2B3C4D-17` before, `HRB-12` in a project.",
  ),
  title: v.nullable(text),
  description: v.optional(v.nullable(text)),
  kind: v.picklist(TASK_TYPES),
  state: v.picklist(TASK_STATES),
  origin: v.optional(v.picklist(TASK_ORIGINS)),
  project: v.optional(v.nullable(text)),
  project_key: about(v.optional(v.nullable(text)), "The project's key and name, as `tasks counts` names it."),
  project_name: v.optional(v.nullable(text)),
  created_by: about(
    v.optional(
      v.nullable(
        v.strictObject({ type: v.picklist(["person", "agent"]), id, name: v.nullable(text), owner: v.boolean() }),
      ),
    ),
    "Who added it: the owner, or an agent by its bot name.",
  ),
  account: v.optional(text),
  chat: about(v.optional(v.nullable(reference)), "The chat it came from, as a `chat:` reference."),
  source_message: about(v.optional(v.nullable(reference)), "The message it came from."),
  external_id: about(
    v.optional(v.nullable(text)),
    "`<service>:<id>`, its id in an outside service, such as `avito:4512345678`.",
  ),
  source_url: about(v.optional(v.nullable(text)), "The http or https page it is about, such as an Avito ad."),
  priority: about(
    v.optional(v.nullable(v.number())),
    "0 to 1, higher first; `priority_label` reads it as low, medium, high or critical.",
  ),
  priority_label: v.optional(v.nullable(v.picklist(PRIORITY_LABELS))),
  agent: about(v.optional(v.nullable(text)), "The agent working on it, apart from its assignees and its claim."),
  revision: about(v.optional(v.number()), "Give it back with `--revision` to refuse a write made on a stale copy."),
  assignments: v.optional(
    v.array(v.strictObject({ to: reference, role: v.picklist(["assignee", "reviewer", "watcher"]) })),
  ),
  ready: about(v.optional(v.boolean()), "Open work whose blocked-by tasks are all done."),
  blocked_by: about(
    v.optional(v.array(v.strictObject({ task: reference, state: v.picklist(["open", "dismissed", "unavailable"]) }))),
    "The blocked-by tasks not done yet: open (any open state), dismissed, or unavailable.",
  ),
  parent: v.optional(v.nullable(reference)),
  due_at: v.optional(v.nullable(time)),
  closed_at: v.optional(v.nullable(time)),
  reason: v.optional(v.nullable(text)),
  category: about(v.optional(v.nullable(text)), "One name from the category list (`tasks categories`)."),
  claimed_by: about(v.optional(v.nullable(text)), "Who works on it now, and until when; null when nobody does."),
  claimed_until: v.optional(v.nullable(time)),
  close_suggestion: about(
    v.optional(v.nullable(closeSuggestion)),
    "The close an agent would make, waiting on the owner: `tasks close` confirms it, `tasks reject` refuses it.",
  ),
  created_at: time,
  updated_at: v.optional(time),
})
