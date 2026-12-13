import * as v from "valibot"
import { attachment } from "./attachment.js"
import { about, count, id, providerMetadata, reference, text, time } from "./fields.js"

const quoted = v.strictObject({
  id,
  sender_id: v.nullable(id),
  sender_name: v.nullable(text),
  timestamp: v.nullable(time),
  text,
  attachments: v.array(attachment),
  outgoing: v.nullable(v.boolean()),
})

const mailPerson = v.strictObject({ name: v.nullable(text), address: text, ref: v.nullable(reference) })

export const message = v.strictObject({
  ref: about(reference, "The message's locator."),
  id,
  provider: v.optional(text),
  account: v.optional(text),
  chat_id: id,
  chat_title: v.optional(v.nullable(text)),
  sender_id: v.nullable(id),
  sender_name: v.nullable(text),
  sender_username: v.optional(text),
  sender_is_chat: v.optional(v.boolean()),
  sender_is_me: about(v.boolean(), "The owner sent it: `outgoing`, or the sender is the owner's own id."),
  sender_is_bot: about(
    v.optional(v.literal(true)),
    "A bot sent it: the store's flag, or a name or username ending in bot. A bot's text that names a person is not " +
      "that person's message.",
  ),
  mentions: v.optional(v.array(id)),
  timestamp: about(time, "When it was sent."),
  edited_at: v.nullable(time),
  text,
  transcript: about(v.optional(text), "What a voice message says, once heard."),
  anchor: about(v.optional(v.boolean()), "In a window of messages around one, the one asked for."),
  excerpt: about(
    v.optional(text),
    "A stretch of the text, transcript, file name or file text around what a search matched.",
  ),
  matched_in: about(
    v.optional(v.picklist(["text", "transcript", "filename", "file", "context", "picture"])),
    "`picture`: the picture search lane found it by what the picture shows; it follows the text hits.",
  ),
  score: v.optional(v.number()),
  match: about(
    v.optional(v.picklist(["words", "beginnings", "corrected"])),
    "`corrected`: a query word matched only a spelling speech recognition garbled in a voice note's transcript, listed in `corrections`. `words` and `beginnings`: what a discovery search matched.",
  ),
  corrections: v.optional(v.array(v.strictObject({ from: text, to: v.array(text) }))),
  found_in: about(
    v.optional(v.picklist(["archive", "server", "both"])),
    "Where a search found it: the local archive, the messenger's server, or both. `server`: shown from the " +
      "server's answer and not stored; `sync --query` stores it.",
  ),
  discovery: about(
    v.optional(
      v.strictObject({
        coverage: v.number(),
        matched_terms: v.array(text),
        missing_terms: v.array(text),
        parent: v.optional(reference),
        found_by: about(
          v.optional(v.array(v.picklist(["words", "meaning"]))),
          "Present when meaning was searched too: which of the two lists found it.",
        ),
        reranker_score: about(
          v.optional(v.number()),
          "Present when the reranker read it: its own score, higher is better. It ordered the first hits with `score`.",
        ),
      }),
    ),
    "A discovery search's partial match: how much of the question it covers, and which words it lacks.",
  ),
  context: about(
    v.optional(v.array(v.strictObject({ ref: reference, timestamp: time, sender_name: v.nullable(text), text }))),
    "The messages around a search hit, or its thread, oldest first; the hit itself is among them.",
  ),
  follow_ups: about(
    v.optional(
      v.array(
        v.strictObject({
          ref: reference,
          chat_title: v.nullable(text),
          timestamp: time,
          sender_name: v.nullable(text),
          excerpt: text,
        }),
      ),
    ),
    "A discovery hit's later messages, from any chat the search reads, that share a rare word with it, latest first: one may change or cancel what the hit says. An excerpt, as the hit's own: `messages context <ref>` has the whole text.",
  ),
  outgoing: about(
    v.nullable(v.boolean()),
    "This account wrote it, as the messenger says; `null` when it is not known who the account is.",
  ),
  attachments: v.array(attachment),
  reply_to: v.nullable(quoted),
  reply_to_id: about(v.optional(id), "The id a reply answers, also when the provider sent no copy of that message."),
  forwarded_from: v.nullable(quoted),
  thread_id: v.optional(id),
  thread_root_id: v.optional(id),
  reactions: v.optional(
    v.nullable(
      v.strictObject({
        counts: v.array(v.strictObject({ reaction: text, count })),
        mine: v.nullable(text),
        total: count,
      }),
    ),
  ),
  scheduled_for: v.optional(time),
  starred: about(
    v.optional(v.literal(true)),
    "The owner starred it; only where the messenger has stars, and only when set.",
  ),
  delivery: about(
    v.optional(v.picklist(["delivered", "read"])),
    "The owner's own message in a one-to-one chat: `delivered`, or `read` once opened; absent when no receipt came.",
  ),
  email: v.optional(
    v.strictObject({
      subject: v.nullable(text),
      from: v.nullable(mailPerson),
      to: v.array(mailPerson),
      cc: v.array(mailPerson),
      bcc: v.array(mailPerson),
      reply_addresses: about(
        v.array(mailPerson),
        "The mail header Reply-To; `reply_to` is the quoted message a chat reply answers.",
      ),
      labels: v.array(text),
      thread: about(reference, "The thread as a `chat:` reference."),
      read: v.nullable(v.boolean()),
      flagged: v.nullable(v.boolean()),
      /** @experimental */
      mail_type: about(v.optional(text), "What the email is, apart from its sender: one of the mail types."),
      /** @experimental */
      reach: about(v.optional(text), "How it reached the owner: direct, group or broadcast."),
      sender_score: about(
        v.optional(v.strictObject({ score: v.number(), signals: v.array(text), demoted: v.optional(v.literal(true)) })),
        "How much the sender's mail looks like spam, a scam or a robot (wcat's score), and why; absent when unscored.",
      ),
      bulk: about(v.optional(v.boolean()), "Mail `review`: filed in the mailbox of mail sent to many."),
      list_id: about(v.optional(v.nullable(text)), "Mail `review`: its List-Id, `null` when it has none."),
      rule_id: about(
        v.optional(v.nullable(v.number())),
        "Mail `review`: the mail rule that decided how it is stored, by its id in `rules list`; `null` when none.",
      ),
      fingerprint: about(
        v.optional(v.pipe(text, v.regex(/^[a-f0-9]{64}$/))),
        "Mail `review`: the evidence fingerprint a finding cites this email by.",
      ),
      new_sender: about(
        v.optional(v.boolean()),
        "Mail `review`: no earlier stored email, in any account, came from this address.",
      ),
      sender_identities: about(
        v.optional(v.number()),
        "Mail `review`: how many identities the sender's person has; 1 is this address alone.",
      ),
      inbox: about(
        v.optional(v.strictObject({ bucket: v.picklist(["answer", "read", "later"]), reason: text })),
        "Mail `review`: how `inbox` sorted the thread, by the AI model; the reason is untrusted.",
      ),
    }),
  ),
  provider_metadata: providerMetadata,
})
