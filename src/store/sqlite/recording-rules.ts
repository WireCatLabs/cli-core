import type { StoreContext } from "./open.js"
import { write } from "./transaction.js"

type Row = Record<string, unknown>

/** A recording rule as the store keeps it; `body` is checked by the caller (`src/recordings/rule.ts`), not here. */
export interface StoredRecordingRule {
  id: number
  name: string
  body: Record<string, unknown>
  enabled: boolean
  createdAt: number
  updatedAt: number
  updatedBy: string
}

export interface RecordingRuleChange {
  name?: string
  body?: Record<string, unknown>
  enabled?: boolean
}

export interface RecordingRulesStore {
  /** Oldest first. */
  list(): StoredRecordingRule[]
  /** By id, or by name exactly as saved. */
  get(ref: number | string): StoredRecordingRule | undefined
  create(rule: { name: string; body: Record<string, unknown>; enabled: boolean }, by: string): StoredRecordingRule
  update(id: number, change: RecordingRuleChange, by: string): StoredRecordingRule | undefined
  /** Removes the rule and its ledger rows. Answers false when there is no such rule. */
  remove(id: number): boolean
}

const ruleOf = (row: Row): StoredRecordingRule => ({
  id: Number(row.id),
  name: String(row.name),
  body: JSON.parse(String(row.body)) as Record<string, unknown>,
  enabled: Number(row.enabled) === 1,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  updatedBy: String(row.updated_by),
})

export const recordingRulesOver = ({ database, now }: StoreContext): RecordingRulesStore => {
  const get = (ref: number | string) => {
    const row =
      typeof ref === "number"
        ? database.prepare("SELECT * FROM recording_rules WHERE id = ?").get(ref)
        : database.prepare("SELECT * FROM recording_rules WHERE name = ?").get(ref)
    return row ? ruleOf(row as Row) : undefined
  }
  return {
    list: () => database.prepare("SELECT * FROM recording_rules ORDER BY id").all().map(ruleOf),
    get,
    create: (rule, by) => {
      const at = now()
      return ruleOf(
        database
          .prepare(
            `INSERT INTO recording_rules (name, body, enabled, created_at, updated_at, updated_by)
               VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(rule.name, JSON.stringify(rule.body), rule.enabled ? 1 : 0, at, at, by) as Row,
      )
    },
    update: (id, change, by) =>
      write(database, () => {
        const old = get(id)
        if (!old) return undefined
        const row = database
          .prepare(
            `UPDATE recording_rules SET name = ?, body = ?, enabled = ?, updated_at = ?, updated_by = ?
               WHERE id = ? RETURNING *`,
          )
          .get(
            change.name ?? old.name,
            JSON.stringify(change.body ?? old.body),
            (change.enabled ?? old.enabled) ? 1 : 0,
            now(),
            by,
            id,
          )
        return ruleOf(row as Row)
      }),
    remove: (id) =>
      write(database, () => {
        database.prepare("DELETE FROM recording_outcomes WHERE rule_id = ?").run(id)
        return database.prepare("DELETE FROM recording_rules WHERE id = ?").run(id).changes > 0
      }),
  }
}
