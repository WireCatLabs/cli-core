import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { openCache } from "./open.js"
import { LOG_RETENTION, pruneLogs } from "./sqlite/log-pruning.js"
import { watchWrites } from "./sqlite/transaction.js"
import { openStore } from "./store.js"

const DAY = 86_400_000
const START = 1_000 * DAY
const account = { provider: "synthetic", account: "bot-1" }
const call = (startedAt: number) => ({
  actor: { bot: "test-mcp" },
  tool: "messages_list",
  tier: "read" as const,
  status: "ok" as const,
  startedAt,
  finishedAt: startedAt + 1,
})

describe("log pruning", () => {
  it("drops agent calls after 90 days and handled bot update payloads after 30, at most once a day", async () => {
    let now = START
    const path = join(mkdtempSync(join(tmpdir(), "pruning-")), "store.db")
    const store = await openStore({ path, now: () => now })
    try {
      await store.agentActions.record(call(now))
      store.botUpdates.save(account, { externalId: "handled", kind: "message", payload: { text: "Synthetic" } })
      store.botUpdates.handled(account, "handled")
      store.botUpdates.save(account, { externalId: "waiting", kind: "message", payload: { text: "Synthetic" } })

      now = START + LOG_RETENTION.botUpdatePayloadsMs + DAY
      await store.agentActions.record(call(now))
      const payloads = Object.fromEntries(store.botUpdates.recent(account).map((u) => [u.externalId, u.payload]))
      expect(payloads).toEqual({ handled: null, waiting: { text: "Synthetic" } })
      expect((await store.agentActions.list()).items).toHaveLength(2)

      now = START + LOG_RETENTION.agentActionsMs + DAY
      await store.agentActions.record(call(now))
      expect((await store.agentActions.list()).items.map((a) => Date.parse(a.startedAt))).not.toContain(START)

      await store.agentActions.record(call(START))
      now += DAY - 1
      await store.agentActions.record(call(now))
      expect((await store.agentActions.list()).items.map((a) => Date.parse(a.startedAt))).toContain(START)
    } finally {
      await store.close()
    }
  })

  it("prunes months of rows in writes of a bounded size", async () => {
    const now = START + LOG_RETENTION.agentActionsMs + DAY
    const path = join(mkdtempSync(join(tmpdir(), "pruning-")), "store.db")
    const store = await openStore({ path, now: () => START })
    const database = await openCache(path)
    try {
      await store.agentActions.record(call(START))
      store.botUpdates.save(account, { externalId: "handled", kind: "message", payload: { text: "Synthetic" } })
      store.botUpdates.handled(account, "handled")
      const copies = "(WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2499) SELECT i FROM n)"
      database.exec(
        `INSERT INTO agent_actions (actor_type, actor_id, tool, tier, target_type, target_id, status, error, started_at,
          finished_at, created_at) SELECT actor_type, actor_id, tool, tier, target_type, target_id, status, error,
          started_at, finished_at, created_at FROM agent_actions, ${copies}`,
      )
      database.exec(
        `INSERT INTO bot_updates (account_id, external_id, kind, payload, received_at, handled_at, created_at)
          SELECT account_id, external_id || '-' || i, kind, payload, received_at, handled_at, created_at
          FROM bot_updates, ${copies}`,
      )
      const rows: number[] = []
      const unwatch = watchWrites(({ rows: changed }) => rows.push(changed))
      try {
        expect(pruneLogs(database, now)).toMatchObject({ agentActions: 2500, botUpdatePayloads: 2500 })
      } finally {
        unwatch()
      }
      expect(Math.max(...rows)).toBeLessThanOrEqual(1000)
    } finally {
      database.close()
      await store.close()
    }
  })

  it("prunes on open when the last run is more than a day old", async () => {
    let now = START
    const path = join(mkdtempSync(join(tmpdir(), "pruning-")), "store.db")
    const first = await openStore({ path, now: () => now })
    await first.agentActions.record(call(START))
    await first.close()

    now = START + LOG_RETENTION.agentActionsMs + DAY
    const second = await openStore({ path, now: () => now })
    try {
      expect((await second.agentActions.list()).items).toEqual([])
    } finally {
      await second.close()
    }
  })
})
