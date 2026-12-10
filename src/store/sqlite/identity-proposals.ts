import { CliError } from "@wirecat/cli-base"
import { isEmailAddress, isNoReplyAddress } from "../../domain/addresses.js"
import { FREE_MAIL } from "../../mail/score.js"
import { assertMayDecide, deciderAuthor } from "../decisions.js"
import {
  IDENTITY_LINK_KIND,
  type IdentityLinkDecision,
  type IdentityLinkFilter,
  type IdentityLinkInput,
  type IdentityLinkPayload,
  type IdentityLinkRow,
  type IdentityLinkSignal,
  type SharedMailbox,
} from "../identity-links.js"
import type { IdentityRef, LinkOptions } from "../types.js"
import { holdAddress, organizationOfAddress } from "./address-organization.js"
import { ensurePerson } from "./identities.js"
import {
  evidenceKeyOf,
  type LinkIndex,
  type LinkRow,
  linkIndex,
  linkRows,
  settleLinks,
  sidesOf,
} from "./identity-link-rows.js"
import type { Author } from "./memories.js"
import { currentPerson } from "./merged-persons.js"
import type { StoreContext } from "./open.js"
import {
  isOwner,
  linkIdentityToPerson,
  mergePerson,
  move,
  recordOf,
  required,
  survivorOf,
  unlinkIdentity,
} from "./person-links.js"
import { resolvePersonLinks } from "./person-resolution.js"
import { identitySeparated, separated } from "./person-separation.js"
import { type ProposedAction, proposalOperationsOver, proposerOfAction } from "./proposed-actions.js"
import { write } from "./transaction.js"

/** The method an owner's confirmed proposal links by. */
const CONFIRMED = "proposal"

export interface Opening {
  identity: number
  /** An identity of the person it would join, when that person has one. */
  with: number | null
  from: number
  to: number
  joins: IdentityLinkPayload["joins"]
  signal: IdentityLinkSignal
  by: Author
  reason?: string | undefined
  score?: number | undefined
  evidence?: string[] | undefined
  candidates?: number[] | undefined
  shared?: SharedMailbox | undefined
  mailbox?: string | undefined
  strength?: IdentityLinkPayload["strength"]
  run?: string | undefined
}

export type Opened =
  | { outcome: "proposed" | "open"; action: ProposedAction }
  | { outcome: "skipped"; reason: "identity.same" | "identity.separated" | "identity.rejected" }

const refOf = ({ database }: StoreContext, pk: number): string => {
  const row = database.prepare("SELECT provider, external_id FROM identities WHERE id = ?").get(pk)
  return `${String(row?.provider)}:${String(row?.external_id)}`
}

/** `provider:id`; the provider never holds a colon, an id may. */
export const parseIdentityRef = (ref: string): IdentityRef => {
  const at = ref.indexOf(":")
  if (at < 1 || at === ref.length - 1)
    throw new CliError("validation_error", `${ref} is not an identity; it looks like telegram:12 or email:a@b.example`)
  return { provider: ref.slice(0, at), id: ref.slice(at + 1) }
}

const personOfIdentity = ({ database }: StoreContext, pk: number): number | undefined => {
  const row = database.prepare("SELECT person_id FROM identity_links WHERE identity_id = ?").get(pk)
  return row ? Number(row.person_id) : undefined
}

/**
 * Opens an `identity_link` proposal for two people, unless the owner separated them, one is already open for them, or
 * the owner rejected a proposal on this same evidence: then it says which. At most one proposal is open per pair.
 */
export const openIdentityLink = (context: StoreContext, opening: Opening, index?: LinkIndex): Opened =>
  write(context.database, () => {
    const { from, to } = opening
    if (from === to) return { outcome: "skipped", reason: "identity.same" }
    const apart =
      opening.joins === "identity" ? identitySeparated(context, opening.identity, to) : separated(context, from, to)
    if (apart) return { outcome: "skipped", reason: "identity.separated" }
    const operations = proposalOperationsOver(context)
    const links = index ?? linkIndex(context.database)
    const open = links.open(from, to)
    if (open) {
      // NEED-2529: a rule's proposal from before scores were recorded takes its score when the scan meets it again.
      if (open.payload.score === null && opening.score !== undefined && open.payload.signal === opening.signal) {
        context.database
          .prepare(
            "UPDATE proposed_actions SET payload = json_set(payload, '$.score', ?), updated_at = ? " +
              "WHERE id = ? AND status = 'proposed'",
          )
          .run(opening.score, context.now(), Number(open.id))
        open.payload.score = opening.score
      }
      return { outcome: "open", action: operations.get(open.id) }
    }
    const identity = refOf(context, opening.identity)
    const other = opening.with === null ? null : refOf(context, opening.with)
    if (links.rejected(from, to)?.has(evidenceKeyOf({ signal: opening.signal, identity, with: other })))
      return { outcome: "skipped", reason: "identity.rejected" }
    const payload: IdentityLinkPayload = {
      identity,
      with: other,
      persons: [String(from), String(to)],
      sides: sidesOf(context.database, from, to),
      joins: opening.joins,
      signal: opening.signal,
      score: opening.score ?? null,
      ...(opening.candidates && opening.candidates.length > 2 ? { candidates: opening.candidates.map(String) } : {}),
      evidence: opening.evidence ?? [],
      ...(opening.shared === undefined ? {} : { shared: opening.shared }),
      ...(opening.mailbox === undefined ? {} : { mailbox: opening.mailbox }),
      ...(opening.strength === undefined ? {} : { strength: opening.strength }),
      ...(opening.run === undefined ? {} : { run: opening.run }),
    }
    const action = operations.propose({
      kind: IDENTITY_LINK_KIND,
      by: opening.by,
      payload,
      ...(opening.reason?.trim() ? { reason: opening.reason.trim() } : {}),
    })
    index?.add({ id: action.id, status: "proposed", payload, pair: [from, to] })
    return { outcome: "proposed", action }
  })

const refusalOf = (reason: "identity.same" | "identity.separated" | "identity.rejected"): CliError =>
  reason === "identity.same"
    ? new CliError("validation_error", "those identities are one person already", { reason })
    : reason === "identity.separated"
      ? new CliError("conflict", "the owner separated these people; only the owner links them again", { reason })
      : new CliError(
          "conflict",
          "the owner rejected linking these people on this evidence; only new evidence proposes them again",
          { reason },
        )

export const firstIdentityOf = ({ database }: StoreContext, person: number): number | null => {
  const row = database
    .prepare("SELECT identity_id FROM identity_links WHERE person_id = ? ORDER BY identity_id LIMIT 1")
    .get(person)
  return row ? Number(row.identity_id) : null
}

/** Proposes that `with`'s person and `identity`'s person are one; the owner links directly instead. */
export const proposeIdentityLink = (context: StoreContext, input: IdentityLinkInput): ProposedAction => {
  const identity = required(context, input.identity)
  const other = required(context, input.with)
  const opened = openIdentityLink(context, {
    identity: identity.pk,
    with: other.pk,
    from: identity.personPk,
    to: other.personPk,
    joins: "person",
    signal: input.signal,
    by: input.by,
    reason: input.reason,
    score: input.score,
    evidence: input.evidence,
  })
  if (opened.outcome === "skipped") throw refusalOf(opened.reason)
  return opened.action
}

/**
 * Moves the identity to the person when the owner says so; anyone else's move waits as an `identity_link` proposal,
 * so an agent's mention or meeting association never replaces a link. Refused over the owner's separation, as
 * `linkIdentityToPerson` refuses. Gives the proposal's id when it opened or met one.
 */
export const linkOrPropose = (
  context: StoreContext,
  identity: number,
  target: number,
  options: LinkOptions,
): string | undefined => {
  if (options.by === "owner") {
    linkIdentityToPerson(context, identity, target, options)
    return undefined
  }
  const held = personOfIdentity(context, identity)
  if (held === target) return undefined
  if (identitySeparated(context, identity, target)) throw refusalOf("identity.separated")
  return write(context.database, () => {
    if (held === undefined) {
      const named = context.database.prepare("SELECT name FROM identities WHERE id = ?").get(identity)
      ensurePerson(context.orm, identity, named?.name == null ? null : String(named.name), context.now())
    }
    const opened = openIdentityLink(context, {
      identity,
      with: firstIdentityOf(context, target),
      from: personOfIdentity(context, identity) as number,
      to: target,
      joins: "identity",
      signal: "agent",
      by: { bot: options.by },
    })
    if (opened.outcome === "skipped") throw refusalOf(opened.reason)
    return opened.action.id
  })
}

/** The mentions an agent's proposal left `proposed` take the owner's answer: linked, or undecided again. */
const settleMentions = ({ database, now }: StoreContext, payload: IdentityLinkPayload, to: "linked" | "found") => {
  const { provider, id } = parseIdentityRef(payload.identity)
  const identity = database
    .prepare("SELECT id FROM identities WHERE provider = ? AND external_id = ?")
    .get(provider, id)
  if (!identity) return
  const cleared = to === "found" ? ", target_type = NULL, target_id = NULL" : ""
  database
    .prepare(
      `UPDATE mentions SET status = ?${cleared}, updated_at = ? WHERE status = 'proposed' AND target_type = 'identity' ` +
        "AND target_id = ?",
    )
    .run(to, now(), Number(identity.id))
}

const organizationExists = ({ database }: StoreContext, id: number): boolean =>
  Number.isSafeInteger(id) &&
  database.prepare("SELECT 1 FROM organizations WHERE id = ? AND deleted_at IS NULL").get(id) !== undefined

/** The addresses the match's two people hold now, a free mailbox's and a no-reply one left out. */
const addressesOfPair = ({ database }: StoreContext, payload: IdentityLinkPayload): string[] => {
  const persons = payload.persons.map((uid) => currentPerson(database, Number(uid)))
  const rows = database
    .prepare(
      "SELECT DISTINCT lower(trim(coalesce(i.email, CASE WHEN i.provider = 'email' THEN i.external_id END))) AS address " +
        "FROM identity_links l JOIN identities i ON i.id = l.identity_id WHERE l.person_id IN (?, ?) ORDER BY 1",
    )
    .all(...persons)
  return rows
    .map(({ address }) => (typeof address === "string" ? address : ""))
    .filter((address) => isEmailAddress(address) && !isNoReplyAddress(address))
    .filter((address) => !FREE_MAIL.has(address.split("@")[1] ?? ""))
}

/**
 * A match found another way, by name say, says nothing of which address is the company's, or whether any is: only an
 * address the owner names, one the two people hold at a company's domain, is taken.
 */
const companyAddressOf = (
  context: StoreContext,
  id: string,
  payload: IdentityLinkPayload,
  asked: string | undefined,
): string => {
  const held = addressesOfPair(context, payload)
  if (asked !== undefined && held.includes(asked)) return asked
  const choices = held.length > 0 ? `: ${held.join(", ")}` : "; neither holds an address at a company's domain"
  throw new CliError(
    "validation_error",
    asked === undefined
      ? `${id} is not about a shared mailbox; name which of the two people's addresses is the company's${choices}`
      : `${asked} is not an address of these two people at a company's domain${choices}`,
    { reason: "identity.not-shared", candidates: held },
  )
}

/**
 * NEED-2528: the shared mailbox is a company's, not one of the two people. The address goes to the organization and
 * the proposal is turned down, so the pair is not proposed again on it (the rejected evidence), and nobody is joined.
 */
const toCompany = (
  context: StoreContext,
  proposal: ProposedAction,
  company: NonNullable<IdentityLinkDecision["company"]>,
  author: Author,
  noted: { reason?: string },
): ProposedAction => {
  const payload = proposal.payload as IdentityLinkPayload
  if (proposal.status !== "proposed")
    throw new CliError("validation_error", `${proposal.id} is already ${proposal.status}`, {
      reason: "proposal.wrong-state",
    })
  const asked = company.mailbox
    ?.trim()
    .toLowerCase()
    .replace(/^email:/u, "")
  if (payload.mailbox !== undefined && asked !== undefined && asked !== payload.mailbox)
    throw new CliError(
      "validation_error",
      `${proposal.id} is about the shared mailbox ${payload.mailbox}, not ${asked}`,
      {
        reason: "identity.not-shared",
      },
    )
  const address = payload.mailbox ?? companyAddressOf(context, proposal.id, payload, asked)
  const name = company.name?.trim() || undefined
  const domain = address.split("@")[1] ?? ""
  let organization: number
  if (company.organization !== undefined) {
    if (!organizationExists(context, company.organization))
      throw new CliError("not_found", `no organization:${company.organization}`, { reason: "organization.not-found" })
    organization = company.organization
    holdAddress(context, organization, address, { method: CONFIRMED, author: "owner" })
  } else {
    if (name === undefined && FREE_MAIL.has(domain))
      throw new CliError("validation_error", `${address} is a free mailbox; name the company or its organization`, {
        reason: "organization.unnamed",
      })
    organization = organizationOfAddress(context, {
      name: name ?? domain,
      email: address,
      method: CONFIRMED,
      author: "owner",
      reason: "organization.ambiguous",
    })
  }
  const operations = proposalOperationsOver(context)
  const others = company.all
    ? context.database
        .prepare(
          "SELECT id FROM proposed_actions WHERE kind = ? AND status = 'proposed' AND id <> ? " +
            "AND json_extract(payload, '$.mailbox') = ? ORDER BY id",
        )
        .all(IDENTITY_LINK_KIND, Number(proposal.id), address)
        .map((row) => String(row.id))
    : []
  const result = { dismissed: true, organization: `organization:${organization}`, mailbox: address, ...noted }
  for (const other of others) {
    const closed = operations.reject(other, author, { ...result, with: proposal.id })
    settleMentions(context, closed.payload as IdentityLinkPayload, "found")
  }
  const rejected = operations.reject(proposal.id, author, { ...result, closed: [proposal.id, ...others] })
  settleMentions(context, payload, "found")
  return rejected
}

interface MatchIdentity {
  pk: number
  provider: string
  id: string
  person: number
  address: string | null
}

/** The match's own identities as they are now, each with the address it is (`email`) or carries. */
const identitiesOfMatch = ({ database }: StoreContext, payload: IdentityLinkPayload): MatchIdentity[] =>
  [payload.identity, payload.with].flatMap((ref) => {
    if (ref === null) return []
    const { provider, id } = parseIdentityRef(ref)
    const row = database
      .prepare(
        "SELECT i.id, l.person_id, lower(trim(coalesce(CASE WHEN i.provider = 'email' THEN i.external_id END, i.email))) " +
          "AS address FROM identities i JOIN identity_links l ON l.identity_id = i.id " +
          "WHERE i.provider = ? AND i.external_id = ?",
      )
      .get(provider, id)
    if (row === undefined) return []
    const address = typeof row.address === "string" && isEmailAddress(row.address) ? row.address : null
    return [{ pk: Number(row.id), provider, id, person: Number(row.person_id), address }]
  })

/** The one organization that already holds any of the addresses, else none; two are refused. */
const holderOf = ({ database }: StoreContext, addresses: string[]): number | undefined => {
  const found = [
    ...new Set(
      database
        .prepare(
          "SELECT DISTINCT o.id FROM organizations o JOIN organization_identities oi ON oi.organization_id = o.id " +
            "JOIN identities i ON i.id = oi.identity_id WHERE o.deleted_at IS NULL AND i.provider = 'email' " +
            "AND lower(i.external_id) IN (SELECT value FROM json_each(?)) ORDER BY o.id",
        )
        .all(JSON.stringify(addresses))
        .map(({ id }) => Number(id)),
    ),
  ]
  if (found.length > 1)
    throw new CliError(
      "validation_error",
      `${found.length} organizations hold these addresses (${found.map((id) => `organization:${id}`).join(", ")}); ` +
        "name the one meant as a reference",
      { reason: "organization.ambiguous" },
    )
  return found[0]
}

/**
 * NEED-2573 A: the two "people" are the company's mailboxes. Every address of the match's identities goes to one
 * organization. A person who is nothing but those addresses becomes the company's (an organization holds all their
 * identities, so they are listed as an organization, not a person); one who also holds something else keeps it and
 * stays a person, their address identity moved off them. Nobody is joined and the match is turned down.
 */
const toOrganization = (
  context: StoreContext,
  proposal: ProposedAction,
  asked: NonNullable<IdentityLinkDecision["organization"]>,
  author: Author,
  noted: { reason?: string },
): ProposedAction => {
  const payload = proposal.payload as IdentityLinkPayload
  if (proposal.status !== "proposed")
    throw new CliError("validation_error", `${proposal.id} is already ${proposal.status}`, {
      reason: "proposal.wrong-state",
    })
  const matched = identitiesOfMatch(context, payload)
  const addresses = [
    ...new Set([...matched.flatMap(({ address }) => address ?? []), ...(payload.mailbox ? [payload.mailbox] : [])]),
  ].sort()
  if (addresses.length === 0)
    throw new CliError("validation_error", `${proposal.id} names no mail address to give to an organization`, {
      reason: "identity.not-shared",
    })
  const persons = [...new Set(matched.map(({ person }) => person))]
  if (persons.some((person) => isOwner(context, person)))
    throw new CliError("validation_error", `${proposal.id} names the owner; the owner's address is no company's`, {
      reason: "identity.owner",
    })
  const name = asked.name?.trim() || undefined
  const company = addresses.find((address) => !FREE_MAIL.has(address.split("@")[1] ?? ""))
  const how = { method: CONFIRMED, author: "owner" }
  let organization: number
  if (asked.organization !== undefined) {
    if (!organizationExists(context, asked.organization))
      throw new CliError("not_found", `no organization:${asked.organization}`, { reason: "organization.not-found" })
    organization = asked.organization
  } else {
    if (name === undefined && company === undefined)
      throw new CliError(
        "validation_error",
        `${addresses.join(", ")} ${addresses.length > 1 ? "are free mailboxes" : "is a free mailbox"}; ` +
          "name the company or its organization",
        { reason: "organization.unnamed" },
      )
    const shared =
      payload.signal === "name"
        ? context.database
            .prepare(
              "SELECT coalesce(p.name, i.name) AS name FROM identities i JOIN identity_links l ON l.identity_id = i.id " +
                "JOIN persons p ON p.id = l.person_id WHERE i.id = ?",
            )
            .get(matched[0]?.pk ?? 0)?.name
        : undefined
    organization =
      holderOf(context, addresses) ??
      organizationOfAddress(context, {
        name:
          name ?? (typeof shared === "string" && shared.trim() ? shared.trim() : ((company ?? "").split("@")[1] ?? "")),
        ...(company === undefined ? {} : { email: company }),
        ...how,
        reason: "organization.ambiguous",
      })
  }
  for (const address of addresses) holdAddress(context, organization, address, how)
  const held = context.database.prepare(
    "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (identity_id, organization_id) DO NOTHING",
  )
  const people: string[] = []
  for (const person of persons) {
    const theirs = matched.filter((one) => one.person === person && one.address !== null)
    const all = context.database
      .prepare(
        "SELECT lower(trim(coalesce(CASE WHEN i.provider = 'email' THEN i.external_id END, i.email, ''))) AS address " +
          "FROM identity_links l JOIN identities i ON i.id = l.identity_id WHERE l.person_id = ?",
      )
      .all(person)
      .map(({ address }) => String(address))
    if (all.every((address) => addresses.includes(address))) {
      const at = context.now()
      for (const one of theirs) held.run(one.pk, organization, how.method, how.author, at, at)
      people.push(`person:${person}`)
    } else
      for (const one of theirs)
        if (one.provider === "email")
          unlinkIdentity(context, { provider: one.provider, id: one.id }, { method: "unlink", by: "owner" })
  }
  const operations = proposalOperationsOver(context)
  const refs = addresses.map((address) => `email:${address}`)
  const others = asked.all
    ? context.database
        .prepare(
          "SELECT id FROM proposed_actions WHERE kind = ? AND status = 'proposed' AND id <> ? AND (" +
            "json_extract(payload, '$.mailbox') IN (SELECT value FROM json_each(?)) " +
            "OR json_extract(payload, '$.identity') IN (SELECT value FROM json_each(?)) " +
            "OR json_extract(payload, '$.with') IN (SELECT value FROM json_each(?))) ORDER BY id",
        )
        .all(
          IDENTITY_LINK_KIND,
          Number(proposal.id),
          JSON.stringify(addresses),
          JSON.stringify(refs),
          JSON.stringify(refs),
        )
        .map((row) => String(row.id))
    : []
  const result = { dismissed: true, organization: `organization:${organization}`, mailboxes: addresses, ...noted }
  for (const other of others) {
    const closed = operations.reject(other, author, { ...result, with: proposal.id })
    settleMentions(context, closed.payload as IdentityLinkPayload, "found")
  }
  const rejected = operations.reject(proposal.id, author, { ...result, people, closed: [proposal.id, ...others] })
  settleMentions(context, payload, "found")
  return rejected
}

/**
 * Decides an `identity_link`, the owner's alone. Confirm links the two people as the owner's link, refused with
 * `identity.stale` when either person changed since it was proposed; reject keeps them apart, and only new evidence
 * proposes the pair again.
 */
export const decideIdentityLink = (context: StoreContext, id: string, decision: IdentityLinkDecision): ProposedAction =>
  write(context.database, () => {
    const operations = proposalOperationsOver(context)
    const proposal = operations.get(id)
    if (proposal.kind !== IDENTITY_LINK_KIND)
      throw new CliError("validation_error", `${id} is a ${proposal.kind} proposal, not an identity link`)
    assertMayDecide(
      { id, kind: IDENTITY_LINK_KIND, ownerOnly: true, proposedBy: proposerOfAction(proposal) },
      decision.by,
      context.decisions,
    )
    const author = deciderAuthor(decision.by)
    const reason = decision.reason?.trim() || undefined
    const noted = reason === undefined ? {} : { reason }
    if (decision.organization !== undefined) {
      if (decision.confirm || decision.company !== undefined)
        throw new CliError("validation_error", "the company's mailboxes keep the two apart; it is not a confirm")
      return toOrganization(context, proposal, decision.organization, author, noted)
    }
    if (decision.company !== undefined) {
      if (decision.confirm)
        throw new CliError("validation_error", "a company's mailbox keeps the two people apart; it is not a confirm")
      return toCompany(context, proposal, decision.company, author, noted)
    }
    if (!decision.confirm) {
      const rejected = operations.reject(id, author, { dismissed: true, ...noted })
      settleMentions(context, proposal.payload as IdentityLinkPayload, "found")
      return rejected
    }
    if (proposal.status !== "proposed")
      throw new CliError("validation_error", `${id} is already ${proposal.status}`, { reason: "proposal.wrong-state" })
    const payload = proposal.payload as IdentityLinkPayload
    const identity = required(context, parseIdentityRef(payload.identity))
    const from = identity.personPk
    const to =
      payload.with === null
        ? currentPerson(context.database, Number(payload.persons[1]))
        : required(context, parseIdentityRef(payload.with)).personPk
    const [wasFrom, wasTo] = payload.persons
    if (
      String(from) !== wasFrom ||
      String(to) !== wasTo ||
      sidesOf(context.database, from, to).join("|") !== payload.sides.join("|")
    )
      throw new CliError("conflict", `the people ${id} names changed since it was proposed; propose it again`, {
        reason: "identity.stale",
      })
    const options = { method: CONFIRMED, by: "owner" }
    const kept = payload.joins === "person" ? survivorOf(context, from, to) : to
    // Approved first: the merge settles the proposals naming these people, and this one is decided, not moot.
    const approved = operations.approve(id, { person: String(kept), ...noted }, author)
    if (payload.joins === "person") mergePerson(context, from, to, options)
    else {
      move(context, identity.pk, from, to, options)
      settleLinks(context.database, [from, to])
    }
    resolvePersonLinks(
      context.database,
      recordOf(context, kept).identities.flatMap(({ name, username }) => [name, username]),
    )
    settleMentions(context, payload, "linked")
    return approved
  })

const SHOWN: Record<string, IdentityLinkRow["status"]> = {
  proposed: "proposed",
  rejected: "rejected",
  approved: "confirmed",
  executed: "confirmed",
  failed: "confirmed",
}

/** Newest first in, highest score first out, proposals without a score last; a stable sort keeps the dates' order. */
const byOrder = (rows: LinkRow[], order: IdentityLinkFilter["order"]): LinkRow[] =>
  order !== "score" ? rows : rows.sort((a, b) => (b.payload.score ?? -1) - (a.payload.score ?? -1))

/** The `identity_link` proposals, newest first or by score, each naming its people as they are now; a page and whether more follow. */
export const identityLinkRows = (
  context: StoreContext,
  { person, status = "proposed", order = "newest", limit, offset }: IdentityLinkFilter,
): { items: IdentityLinkRow[]; hasMore: boolean } => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new CliError("validation_error", "a list of link proposals takes 1–500 items")
  const asked = person === undefined ? undefined : currentPerson(context.database, Number(person))
  const operations = proposalOperationsOver(context)
  const statuses = Object.keys(SHOWN).filter((one) => status === "all" || SHOWN[one] === status)
  // Whose a proposal is now depends on merges since, so only a list for one person reads every proposal.
  const rows =
    asked === undefined
      ? linkRows(context.database, statuses, { limit: limit + 1, offset, order })
      : byOrder(
          linkRows(context.database, statuses)
            .filter((row) => row.pair?.includes(asked) ?? false)
            .reverse(),
          order,
        ).slice(offset, offset + limit + 1)
  const items = rows.slice(0, limit).map((row): IdentityLinkRow => {
    const action = operations.get(row.id)
    const payload = row.payload
    const [from, to] = row.pair ?? payload.persons.map(Number)
    return {
      id: row.id,
      status: SHOWN[row.status] ?? "proposed",
      persons: [`person:${from}`, `person:${to}`],
      identity: payload.identity,
      with: payload.with,
      joins: payload.joins,
      signal: payload.signal,
      score: payload.score,
      shared: payload.shared ?? null,
      mailbox: payload.mailbox ?? null,
      candidates: (payload.candidates ?? []).map((uid) => `person:${uid}`),
      reason: action.reason,
      evidence: payload.evidence,
      proposedBy: proposerOfAction(action),
      createdAt: action.createdAt,
    }
  })
  return { items, hasMore: rows.length > limit }
}
