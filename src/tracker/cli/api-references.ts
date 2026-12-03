import { isCliError } from "@wirecat/cli-base"
import type { Command } from "commander"
import { apiJson, apiPlainJson, parseApiJson } from "../../cli/bot/api-input.js"
import type { PreviewPlan } from "../../cli/preview-plan.js"
import type { ServiceApiReferences } from "../../cli/service-api.js"
import type { ServiceApiManifest } from "../../cli/service-api-manifest.js"
import { crmValues } from "../../crm/index.js"
import { at } from "../../crm/manifest/map.js"
import type { TrackerKind, TrackerRecords } from "../../domain/tracker.js"
import type { PermissionKey } from "../../sends/permissions.js"
import { parseTrackerManifest, type TrackerManifestWrite } from "../manifest/manifest.js"
import { mapTrackerRecord } from "../manifest/map.js"
import { TRACKER_ASSIGN_OTHERS_KEY } from "../writer.js"
import { assignKeys, referenceOf, type TrackerNamed, trackerIssueOf } from "../writes.js"
import type { TrackerRun } from "./index.js"

const KINDS: Readonly<Record<string, TrackerNamed | "issue" | "parent">> = {
  team: "team",
  state: "state",
  assignee: "user",
  labels: "label",
  addLabels: "label",
  removeLabels: "label",
  project: "project",
  milestone: "milestone",
  parent: "parent",
  issue: "issue",
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const ANYWHERE = new Set<string>(["team", "user", "project", "milestone", "issue"])

const objectsIn = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.flatMap(objectsIn)
    : crmValues.isRaw(value)
      ? [value as Record<string, unknown>, ...Object.values(value).flatMap(objectsIn)]
      : []

/**
 * The raw `api` writes over the tracker's copy: the fields the manifest's `writes` send as ids (`assigneeId`,
 * `projectId`) take a name too, whatever operation holds them, an assignee checks `issues.assign-others` as
 * `issues update` does, and a written issue, comment or milestone is stored.
 */
export const trackerApiReferences = (
  input: unknown,
  options: {
    api: ServiceApiManifest
    open: (command: Command, access: { readOnly: boolean }) => Promise<TrackerRun>
  },
): ServiceApiReferences => {
  const manifest = parseTrackerManifest(input, options.api)
  const writes = Object.entries(manifest.writes ?? {}) as [TrackerKind & keyof TrackerRecords, TrackerManifestWrite][]
  const kinds = new Map(
    writes.flatMap(([, one]) =>
      Object.entries(one.fields).flatMap(([field, { to }]) => {
        const kind = KINDS[field]
        return kind ? [[to, kind] as const] : []
      }),
    ),
  )
  const assigneeField = manifest.writes?.issue?.fields.assignee?.to
  const updates = manifest.writes?.issue?.update?.operation
  const inputOf = (id: string | undefined) => {
    const binding = options.api.operations.find((one) => one.id === id)?.binding
    return binding?.kind === "graphql" ? binding.variables.input : undefined
  }
  const issueInputs = new Set([manifest.writes?.issue?.create?.operation, updates].flatMap((id) => inputOf(id) ?? []))

  return {
    async resolve(command, operation, body, { preview }) {
      const copy = parseApiJson(apiJson(body)) as Record<string, unknown>
      // `labelIds` of a project are project labels: a field means the same on every input only for these kinds.
      const ofIssue = issueInputs.has(inputOf(operation.id) ?? "")
      const kindOf = (field: string) => {
        const kind = kinds.get(field)
        return kind && (ofIssue || ANYWHERE.has(kind)) ? kind : undefined
      }
      // A batch write holds an issue's fields inside a list, where an assignee must not go unchecked.
      const bags = objectsIn(copy).filter((bag) =>
        Object.keys(bag).some((field) => kindOf(field) && bag[field] != null),
      )
      const issue = operation.id === updates && typeof copy.id === "string" ? copy.id : undefined
      const fieldsOf = () => Object.entries(crmValues.isRaw(copy.input) ? copy.input : copy)
      const plain = { changes: fieldsOf().map(([field, to]) => ({ field, to: apiPlainJson(to) })) }
      if (!bags.length && issue === undefined) return { body: copy, keys: [], plan: plain }

      let run: TrackerRun
      try {
        run = await options.open(command, { readOnly: preview })
      } catch (error) {
        // A token from the environment has no copy: ids go out as typed, and whose the assignee is stays unknown.
        if (
          !isCliError(error) ||
          (error.code !== "authentication_error" && error.details?.reason !== "profile.unknown")
        )
          throw error
        const assigned = assigneeField !== undefined && bags.some((bag) => bag[assigneeField] != null)
        return { body: copy, keys: assigned ? [TRACKER_ASSIGN_OTHERS_KEY] : [], plan: undefined }
      }
      try {
        const context = { store: run.store, account: run.account, source: run.source, preview }
        const resolve = async (kind: TrackerNamed | "issue", value: unknown, field: string, within?: string) => {
          const text = String(value)
          // An id made since the last sync is the tracker's to judge; a preview has only the copy to judge by.
          if (UUID.test(text) && !preview) return text
          if (kind === "issue") return (await trackerIssueOf(context, text, field)).record.externalId
          return referenceOf(context, kind, text, field, within)
        }
        const target =
          issue === undefined
            ? undefined
            : await trackerIssueOf(context, issue).catch((error: unknown) => {
                if (preview) throw error
                return undefined
              })
        const record = target?.record
        if (record) copy.id = record.externalId
        const keys = new Set<PermissionKey>()
        for (const bag of bags) {
          let team = record?.team ?? undefined
          let project = record?.project ?? undefined
          // Teams and projects first: a state, a label and a milestone are looked for inside them.
          const first = (field: string) => (["team", "project"].includes(kindOf(field) ?? "") ? 0 : 1)
          const named = Object.keys(bag).filter((field) => kindOf(field) && bag[field] != null)
          for (const field of named.sort((a, b) => first(a) - first(b))) {
            const kind = (kindOf(field) === "parent" ? "issue" : kindOf(field)) as TrackerNamed | "issue"
            const given = bag[field]
            const ids: string[] = []
            for (const one of Array.isArray(given) ? given : [given])
              ids.push(await resolve(kind, one, field, kind === "milestone" ? project : team))
            bag[field] = Array.isArray(given) ? ids : ids[0]
            if (kind === "team") team = ids[0]
            if (kind === "project") project = ids[0]
          }
          const assignee = assigneeField ? bag[assigneeField] : undefined
          if (typeof assignee === "string") for (const key of await assignKeys(context, { assignee })) keys.add(key)
        }
        const own = new Map(Object.entries(manifest.writes?.issue?.fields ?? {}).map(([field, { to }]) => [to, field]))
        const plan: PreviewPlan = {
          ...(record ? { target: { id: record.externalId, key: record.key, title: record.title } } : {}),
          changes: fieldsOf().map(([field, to]) => {
            const ours = record && own.get(field)
            return {
              field,
              ...(ours ? { from: (record as unknown as Record<string, unknown>)[ours] ?? null } : {}),
              to: apiPlainJson(to),
            }
          }),
        }
        return { body: copy, keys: [...keys], plan }
      } finally {
        await run.close?.()
      }
    },
    async written(command, operation, answer) {
      for (const [kind, one] of writes)
        for (const call of [one.create, one.update]) {
          if (call?.operation !== operation.id) continue
          const raw = call.items === undefined ? answer : at(answer, call.items)
          const map = manifest.entities[kind]?.map
          // An answer without the row's fields would store empty ones over the copy's.
          if (!map || !crmValues.isRaw(raw) || Object.keys(raw).length < 4) return
          const record = mapTrackerRecord(kind, map, raw)
          if (!record) return
          const run = await options.open(command, { readOnly: false })
          try {
            await run.store.tracker.save(run.account, kind, [record], Date.now())
          } finally {
            await run.close?.()
          }
          return
        }
    },
  }
}
