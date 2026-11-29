import * as v from "valibot"
import { chat } from "./chat.js"
import { profileFields } from "./contact-read.js"
import { about, count, id, reference, text, time } from "./fields.js"

/** Somebody in a messenger's contact list. */
export const contact = v.strictObject({
  ref: reference,
  id,
  name: v.nullable(text),
  username: v.nullable(text),
  alias: v.optional(v.nullable(text)),
  display_name: v.optional(v.nullable(text)),
  description: about(v.nullable(text), "Whatever they wrote about themselves."),
  last_messaged_at: about(v.nullable(time), "The newest message in a one-to-one chat with them."),
  email: about(v.optional(v.nullable(text)), "For a source that knows it, such as a Zoom contact."),
  phones: v.optional(v.array(v.strictObject({ number: text, label: v.nullable(text) }))),
  chats: about(
    v.optional(
      v.array(
        v.strictObject({
          ...v.pick(chat, ["ref", "id", "title", "kind", "last_message_at"]).entries,
          their_messages: about(v.optional(count), "Their messages stored; a floor unless `complete`."),
          first_at: v.optional(v.nullable(time)),
          last_at: v.optional(v.nullable(time)),
          complete: about(v.optional(v.boolean()), "The store holds the whole chat, so the count is the real one."),
        }),
      ),
    ),
    "`contacts show`: the chats shared with them, and what the store holds of their messages in each.",
  ),
  /** `contacts show`: what the messenger says about them, or with `--offline` what the store saw of them. */
  ...v.partial(v.strictObject(profileFields)).entries,
  notes: about(
    v.optional(v.array(v.strictObject({ id, text, revision: count, created_at: time, updated_at: time }))),
    "`contacts show --with-notes`: the owner's private notes about them.",
  ),
})
