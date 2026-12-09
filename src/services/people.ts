import { CliError } from "@wirecat/cli-base"
import { type Predicate, queryError } from "@wirecat/cli-base/query"
import { displayName } from "../domain/display-names.js"
import type { Chat, Contact, Id, Member, Page, PersonCard, PersonProfile, PhoneBookEntry } from "../domain/models.js"
import { CONTACT_KINDS, type ContactKind } from "../domain/person-kinds.js"
import { isCliFailure } from "../errors/failures.js"
import { capability } from "../ports/messenger.js"
import { pickPerson } from "../resolve.js"
import { guardedWrite, type Operated } from "../sends/guarded.js"
import { newOperationId } from "../sends/send-id.js"
import type { AccountKey, IdentityRef, MessageStore, PersonRecord } from "../store/store.js"
import type { PageWindow } from "./chats.js"
import { fromStore, type ServiceDeps, storeIfOpen } from "./deps.js"

import { storedChatId } from "./message-resolution.js"
import {
  CHAT_MESSAGES,
  type ContextOptions,
  type Detail,
  identityIn,
  type PersonContext,
  type PersonMessages,
  personContext,
  personMessages,
} from "./person-context.js"
import { type PersonPreparation, personPreparation } from "./person-preparation.js"
import { personProfile } from "./person-profile.js"
import { type PersonTimeline, personTimeline, type TimelineOptions } from "./person-timeline.js"
import { withOwner } from "./stored-project-gathering.js"

export interface ContactSync {
  added: number
  changed: number
  known: number
}

/**
 * A contact is somebody this account has a one-to-one chat with — a query over the chat list, never
 * a flag somebody maintains. Online: the messenger's dialogs with the stored aliases; a `name:`, `notes:`, `email:`
 * or `phone:` query asks the store. Offline: the stored contacts, else the stored dialogs.
 */
export interface ContactQuery {
  order: "recent" | "name"
  name?: Predicate
  notes?: Predicate
  email?: Predicate
  phone?: Predicate
  kind?: Predicate
  notKinds?: Predicate[]
}

const contactKindOf = (term: Predicate): ContactKind => {
  const kind = term.value.toLowerCase()
  if ((CONTACT_KINDS as readonly string[]).includes(kind)) return kind as ContactKind
  return queryError(
    "query.unknown-value",
    term.span,
    `kind: is one of ${CONTACT_KINDS.join(", ")}, got "${term.value}"`,
    { command: "contacts list" },
    { supported: [...CONTACT_KINDS] },
  )
}

export interface PeopleService {
  /**
   * `name` matches the name, the local alias or the @username, as the store searches them; `notes` the owner's
   * private notes; `kind` what the contact is, `notKinds` what it is not. All are answered only from the contacts the
   * store keeps: never filtered in memory.
   */
  list(options: ContactQuery & PageWindow): Promise<Page<Contact>>
  show(person: string, options?: { notes?: boolean }): Promise<PersonCard>
  /**
   * What the messenger says about them, and their stored activity in each shared chat. `known`: their card, already
   * read, which stands in for a messenger that has no profile to give.
   */
  profile(person: string, known?: PersonCard): Promise<PersonProfile>
  /** `phone` as digits, parsed by the caller (`phoneOf`). */
  lookup(phone: string): Promise<Member>
  /** The whole contact list from the messenger into the store: what was new, what changed. */
  sync(): Promise<ContactSync>
  add(person: string): Promise<Operated<{ person: Member }>>
  remove(person: string): Promise<Operated<{ personId: Id }>>
  block(person: string): Promise<Operated<{ personId: Id }>>
  unblock(person: string): Promise<Operated<{ personId: Id }>>
  rename(person: string, firstName: string, lastName?: string): Promise<Operated<{ person: Member }>>
  /** What the store holds about them, across every messenger linked to them; never connects. */
  context(person: string, options?: ContextOptions): Promise<PersonContext>
  /** `context` and what to know before talking to them: chats waiting on you, tasks, facts, notes, meetings. */
  prepare(person: string, options?: ContextOptions & { notes?: boolean }): Promise<PersonPreparation>
  /** Everything they took part in, from the store's involvement index; never connects. */
  timeline(person: string, options?: TimelineOptions): Promise<PersonTimeline>
  /**
   * Their newest messages in each chat named, from the store; `fetch` reads them from the messenger
   * first — by sender where it can search so, the newest page of the chat where it cannot.
   */
  messagesIn(
    person: string,
    options: { chats: string[]; limit?: number; detail?: Detail; fetch?: boolean },
  ): Promise<PersonMessages>
  /** `other` may name another messenger of the store: `max:Ana`. */
  link(person: string, other: string, options: LinkPeopleOptions): Promise<LinkedPeople>
  /**
   * The owner's alone: an unlink separates two people, and nothing links them again on its own. `from` names the person
   * the identity leaves, `person:<uid>` or `person:me`; it is refused when the identity sits on someone else.
   */
  unlink(person: string, options: { by: string; from: string }): Promise<PersonRecord>
  /**
   * Only counts and the people recognised: never a number. `IMPORT_CHUNK` numbers a request, each request
   * through the guard, each number counted toward the hourly limit.
   */
  import(entries: PhoneBookEntry[]): Promise<Operated<{ sent: number; recognised: Member[] }>>
}

type ContactAction = "contact-add" | "contact-remove" | "contact-block" | "contact-unblock" | "contact-rename"

export const peopleService = (deps: ServiceDeps): PeopleService => {
  const localCard = async (card: PersonCard, includeNotes = false): Promise<PersonCard> => {
    const held = await storeIfOpen(deps)
    if (
      !held ||
      !(await held.store.people.people(held.account.provider, { account: held.account.account })).get(card.id)
    )
      return card
    const local = await held.store.people.privateContact(held.account, card.id)
    return {
      ...card,
      ...(local.alias === null ? {} : { alias: local.alias, displayName: local.alias }),
      ...(!includeNotes || local.notes.length === 0 ? {} : { notes: local.notes }),
    }
  }
  const referenceOf = async (reference: string) => {
    const held = await storeIfOpen(deps)
    if (!held) return reference
    const lookup = await held.store.people.people(held.account.provider, { account: held.account.account })
    const wanted = reference.trim().toLowerCase()
    return lookup.all().some((person) => person.alias?.toLowerCase().includes(wanted))
      ? pickPerson(reference, lookup).id
      : reference
  }
  const online = async (command: string) => {
    if (deps.offline)
      throw new CliError("validation_error", `\`${command}\` changes the address book; not with --offline`)
    return deps.connection()
  }
  const change = async <T>(
    action: ContactAction,
    person: string,
    act: (connection: Awaited<ReturnType<ServiceDeps["connection"]>>, personId: Id) => Promise<T>,
  ): Promise<{ operationId: string; personId: Id; done: T }> => {
    const connection = await online(`contacts ${action.slice("contact-".length)}`)
    const [personId] = await capability(connection, "people", "find people")([await referenceOf(person)])
    const operationId = newOperationId()
    const done = await guardedWrite(deps.guard, { operationId, chatId: null, kind: "account", action }, () =>
      act(connection, personId as Id),
    )
    return { operationId, personId: personId as Id, done }
  }

  return {
    list: async (options) => {
      // The chats first: a messenger whose login brings its people writes them before the store is asked.
      const stored = fromStore(deps)
      const chats = stored
        ? undefined
        : (await capability(await deps.connection(), "chats", "list chats")({ offset: 0 })).items
      const held = stored ? { store: await deps.store(), account: await deps.account() } : await storeIfOpen(deps)
      const terms = [
        options.name,
        options.notes,
        options.email,
        options.phone,
        options.kind,
        ...(options.notKinds ?? []),
      ].filter((term) => term !== undefined)
      // Online the store answers only a query: it may hold just the chats read so far, not the messenger's whole list.
      if (held && (stored || terms.length > 0) && (await held.store.people.countContacts(held.account)) > 0)
        return storedContacts(held.store, held.account, options)
      for (const term of terms)
        queryError(
          "query.unsupported-field",
          term.span,
          `${term.field}: reads the contacts kept in the local store, and it keeps none yet; \`contacts sync\` fills it`,
          { command: "contacts list" },
          { supported: [] },
        )
      return contactsIn(
        chats ?? (await (await deps.store()).chats.chats(await deps.account(), {})).items,
        options,
        deps.messenger.partnerOf,
        held && (await held.store.people.contactAliases(held.account)),
      )
    },

    show: async (person, { notes = false } = {}) => {
      if (fromStore(deps)) {
        const store = await deps.store()
        const account = await deps.account()
        const found = pickPerson(person, await store.people.people(account.provider, { account: account.account }))
        return localCard({ ...found, chats: await sharedChats(store, account, found.id) }, notes)
      }
      const card = await capability(await deps.connection(), "contact", "show a person")(await referenceOf(person))
      if (card.chats.length > 0) return localCard(card, notes)
      const held = await storeIfOpen(deps)
      return localCard(held ? { ...card, chats: await sharedChats(held.store, held.account, card.id) } : card, notes)
    },

    profile: (person, known) => personProfile(deps, person, known),

    context: async (person, options) => personContext(await deps.store(), await deps.account(), person, options),

    prepare: async (person, options) => personPreparation(await deps.store(), await deps.account(), person, options),

    timeline: async (person, options) => personTimeline(await deps.store(), await deps.account(), person, options),

    messagesIn: async (person, { chats, limit, detail, fetch = false }) => {
      const store = await deps.store()
      const account = await deps.account()
      if (!fetch) {
        const ids = await Promise.all(
          chats.map((chat) => storedChatId(deps.messenger, chat, store, account, { includeLeft: true })),
        )
        return personMessages(store, account, person, {
          chats: ids,
          ...(limit ? { limit } : {}),
          ...(detail ? { detail } : {}),
        })
      }
      if (deps.offline) throw new CliError("validation_error", "--fetch asks the messenger; not with --offline")
      const connection = await deps.connection()
      const sender = pickPerson(person, await store.people.people(account.provider, { account: account.account })).id
      const ids: Id[] = []
      for (const chat of chats) {
        const { id } = await connection.resolve(chat)
        ids.push(id)
        const page = connection.historyFrom
          ? await connection.historyFrom(id, sender, { limit: limit ?? CHAT_MESSAGES })
          : await capability(connection, "history", "read a chat's history")(id, { limit: 100 })
        if (page.items.length > 0) await store.messages.saveMessages(account, id, page.items, { via: "history" })
      }
      return personMessages(store, account, person, {
        chats: ids,
        ...(limit ? { limit } : {}),
        ...(detail ? { detail } : {}),
      })
    },

    link: async (person, other, options) =>
      linkPeople(await deps.store(), await deps.account(), person, other, options),

    unlink: async (person, { by, from }) => {
      if (by !== "owner")
        throw new CliError("permission_error", "only the owner unlinks an identity; the owner runs this", {
          reason: "identity.owner-only",
        })
      const store = await deps.store()
      const identity = await identityIn(store, await deps.account(), person)
      if (from.trim() === "") {
        const holder = await store.people.personOf(identity)
        if (holder !== undefined && holder.identities.length > 1) throw fromRequired(identity, holder)
        return store.people.unlinkIdentity(identity, { method: "manual", by: "owner" })
      }
      const uid = await withOwner(store, from)
      return store.people.unlinkIdentity(identity, { method: "manual", by: "owner", from: uid })
    },

    lookup: async (phone) => capability(await deps.connection(), "lookup", "find a person by phone")(phone),

    sync: async () => {
      if (deps.offline) {
        throw new CliError("validation_error", "`contacts sync` takes the list from the messenger; not with --offline")
      }
      const people = await capability(await deps.connection(), "addressBook", "list its contacts")()
      const store = await deps.store()
      const account = await deps.account()
      const before = await store.people.people(account.provider, { account: account.account })
      let added = 0
      let changed = 0
      for (const person of people) {
        const known = before.get(person.id)
        if (!known) added += 1
        else if (known.name !== person.name || known.username !== person.username) changed += 1
      }
      await store.people.saveAddressBook(account, people)
      return {
        added,
        changed,
        known: (await store.people.people(account.provider, { account: account.account })).all().length,
      }
    },

    add: async (person) => {
      const { operationId, done } = await change("contact-add", person, (connection, id) =>
        capability(connection, "addContact", "add a contact")(id),
      )
      return { operationId, person: done }
    },

    remove: async (person) => {
      const { operationId, personId } = await change("contact-remove", person, (connection, id) =>
        capability(connection, "removeContact", "remove a contact")(id),
      )
      return { operationId, personId }
    },

    block: async (person) => {
      const { operationId, personId } = await change("contact-block", person, (connection, id) =>
        capability(connection, "block", "block a person")(id),
      )
      return { operationId, personId }
    },

    unblock: async (person) => {
      const { operationId, personId } = await change("contact-unblock", person, (connection, id) =>
        capability(connection, "unblock", "unblock a person")(id),
      )
      return { operationId, personId }
    },

    rename: async (person, firstName, lastName) => {
      if (firstName.trim() === "") throw new CliError("validation_error", "a name cannot be empty")
      const { operationId, done } = await change("contact-rename", person, (connection, id) =>
        capability(connection, "renameContact", "rename a contact")(id, firstName.trim(), lastName?.trim()),
      )
      return { operationId, person: done }
    },

    import: async (entries) => {
      if (entries.length === 0) throw new CliError("validation_error", "the file names nobody")
      const connection = await online("contacts import")
      const importing = capability(connection, "importContacts", "import contacts")
      const operationId = newOperationId()
      const recognised: Member[] = []
      for (let sent = 0; sent < entries.length; sent += IMPORT_CHUNK) {
        const chunk = entries.slice(sent, sent + IMPORT_CHUNK)
        try {
          recognised.push(
            ...(await guardedWrite(
              deps.guard,
              { operationId, chatId: null, kind: "account", action: "contact-import", count: chunk.length },
              () => importing(chunk),
            )),
          )
        } catch (error) {
          if (sent === 0 || !isCliFailure(error)) throw error
          throw new CliError(
            error.code,
            `${error.message} — ${sent} of ${entries.length} numbers were sent before this; importing again is safe`,
            { ...error.details, operation_id: operationId, sent_count: sent },
          )
        }
      }
      return { operationId, sent: entries.length, recognised }
    },
  }
}

/** Numbers per request: one big list in one request is what a contact-scraping account sends. */
const IMPORT_CHUNK = 10

export interface LinkPeopleOptions {
  /** `"owner"`, or the agent the run is attributed to (`actorOf`): only the owner's link is made at once. */
  by: string
  /** Why an agent thinks they are one person; it is required of an agent and kept on the proposal. */
  reason?: string | undefined
  method?: string
}

/** Never guessed from the identity: a guess takes it off whoever holds it, who may not be the person meant. */
const fromRequired = (identity: IdentityRef, holder: PersonRecord): CliError => {
  const name = displayName(holder.name, { name: holder.identities.find((one) => one.name)?.name ?? null })
  return new CliError(
    "validation_error",
    `say whom it leaves with --from: ${identity.provider}:${identity.id} sits on ${name ?? "a person with no name"} ` +
      `(person:${holder.uid}); run it again with --from person:${holder.uid}, or --from person:me for you`,
    { reason: "person.from-required", param: "from", reference: `person:${holder.uid}` },
  )
}

/** The person as linked, or, for an agent, as still unlinked with the `identity_link` proposal waiting for the owner. */
export type LinkedPeople = PersonRecord & { proposal?: string }

/**
 * Links two people, each read in the account's messenger unless prefixed (`max:Ana`, `email:ana@x.com`, `person:12`);
 * `me` links the first to the owner. The owner's link is made at once; an agent's opens an `identity_link` proposal
 * only the owner confirms, and an agent never says who the owner is. A tool without a messenger (a calendar CLI) calls
 * it directly.
 */
export const linkPeople = async (
  store: MessageStore,
  account: AccountKey,
  person: string,
  other: string,
  { by, reason, method = "manual" }: LinkPeopleOptions,
): Promise<LinkedPeople> => {
  const one = await identityIn(store, account, person)
  const owner = by === "owner"
  if (other === "me") {
    if (!owner)
      throw new CliError("permission_error", "only the owner links an identity to themselves; the owner runs this", {
        reason: "identity.owner-only",
      })
    return store.people.linkToOwner(one)
  }
  const two = await identityIn(store, account, other)
  if (one.provider === two.provider && one.id === two.id)
    throw new CliError("validation_error", "that is the same person twice")
  if (owner) return store.people.linkIdentities(one, two, { method, by })
  const why = reason?.trim()
  if (!why)
    throw new CliError("validation_error", "an agent proposing a link gives a reason: --reason <why they are one>", {
      reason: "proposal.reason-required",
    })
  const record = (await store.people.personOf(one)) as PersonRecord
  if (record.identities.some(({ provider, id }) => provider === two.provider && id === two.id)) return record
  // `linkIdentities` merges `other`'s person into `person`'s; a confirmed proposal merges `identity`'s into `with`'s.
  const proposed = await store.people.proposeLink({
    identity: two,
    with: one,
    signal: "agent",
    by: { bot: by },
    reason: why,
  })
  return { ...record, proposal: proposed.id }
}

/** Digits, with the `+` and the spaces, dashes and brackets people type dropped. */
export const phoneOf = (typed: string): string => {
  const digits = typed.replace(/[\s()+-]/g, "")
  if (!/^\d{6,15}$/.test(digits)) {
    throw new CliError("validation_error", "that is not a phone number — digits, with a country code")
  }
  return digits
}

const storedContacts = async (
  store: MessageStore,
  account: AccountKey,
  { order, name, notes, email, phone, kind, notKinds, limit, offset }: ContactQuery & PageWindow,
): Promise<Page<Contact>> => {
  // Chats saved since the last refresh may have moved someone up; the order is worked out again here.
  if (order === "recent") await store.people.refreshRecency(account)
  const query = name?.value.replace(/^\*+|\*+$/g, "").trim() || undefined
  const filter = {
    ...(query === undefined ? {} : { query }),
    ...(notes ? { notes: notes.value.replace(/^\*+|\*+$/g, "") } : {}),
    ...(email ? { email: email.value.replace(/^\*+|\*+$/g, "") } : {}),
    ...(phone ? { phone: phone.value.replace(/^\*+|\*+$/g, "") } : {}),
    ...(kind ? { kind: contactKindOf(kind) } : {}),
    ...(notKinds?.length ? { notKinds: notKinds.map(contactKindOf) } : {}),
  }
  return store.people.contacts(account, {
    order,
    ...filter,
    limit: limit ?? (await store.people.countContacts(account, filter)),
    offset,
  })
}

const sharedChats = async (store: MessageStore, account: AccountKey, personId: string) =>
  (await store.chats.chatsWith(account, personId)).map(({ id, title, kind, lastMessageAt }) => ({
    id,
    title,
    kind,
    lastMessageAt,
  }))

/**
 * A dialog's id is its person's only where the messenger says so: without `partnerOf` it is (Telegram);
 * with it, a dialog whose person the messenger cannot name is left out rather than listed under the
 * chat's id (MAX, where a dialog's id is not the partner's).
 */
const contactsIn = (
  chats: readonly Chat[],
  { order, limit, offset }: { order: "recent" | "name" } & PageWindow,
  partnerOf?: (chat: Chat) => Id | undefined,
  aliases?: ReadonlyMap<Id, string>,
): Page<Contact> => {
  const people = chats
    .filter((chat) => chat.kind === "dialog")
    .flatMap((chat) => {
      const id = partnerOf ? partnerOf(chat) : chat.id
      if (id === undefined) return []
      const alias = aliases?.get(id)
      return [{ ...toContact(chat), id, ...(alias ? { alias, displayName: alias } : {}) }]
    })
    .sort(order === "name" ? byName : byRecency)
  const end = limit === undefined ? people.length : offset + limit
  return { items: people.slice(offset, end), hasMore: people.length > end }
}

const toContact = (chat: Chat): Contact => ({
  id: chat.id,
  name: chat.title,
  username: typeof chat.providerMetadata?.username === "string" ? chat.providerMetadata.username : null,
  description: null,
  lastMessagedAt: chat.lastMessageAt,
})

const byRecency = (a: Contact, b: Contact) => (b.lastMessagedAt ?? "").localeCompare(a.lastMessagedAt ?? "")
const byName = (a: Contact, b: Contact) => (a.displayName ?? a.name ?? "").localeCompare(b.displayName ?? b.name ?? "")

/** `--hide-phone`: the answer without the number, for output that will be pasted somewhere. @experimental */
export const withoutPhone = <T extends { phone?: string | null }>(answer: T): T => {
  const { phone: _phone, ...rest } = answer
  return rest as T
}
