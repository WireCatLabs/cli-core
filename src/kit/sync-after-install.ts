import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface SyncAfterInstallCase {
  name: string
  /** Throws an `AssertionError` when the command is refused or fails. */
  run(): Promise<void>
}

export interface SyncAfterInstallOptions {
  /** The words that sync a signed-in profile against the CLI's fake service: `["work", "sync"]`. */
  sync: readonly string[]
  /**
   * Runs the CLI as its own tests do, against its fake service, with `env` laid over the test's environment. A CLI
   * on cli-core's program passes `run(argv, definition, { ...fakes, env: { ...process.env, ...env } })`.
   */
  run: (argv: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; err: string; out?: string }>
  /** Words of a change of the source (`changesSource`) that a `readonly` level must still refuse, as a check it opens no more. */
  refusedUnderReadOnly?: readonly string[]
  /**
   * The profile's own levels, set in a config of its own: `variable` names the CLI's config folder
   * (`WCTG_CONFIG_DIR`), and each of `keys` (`messages`, the key the sync's command names) is set to `readonly`, which
   * the sync must pass, and to `deny`, which must refuse it.
   */
  profileLevels?: { variable: string; keys: readonly string[] }
}

/**
 * The shared config (`~/.config/WireCat/config.json`) as a fresh or damaged machine has it. Only an explicit
 * "read only" answer limits a tool, and even then a sync runs: it only reads the service (owner rulings, 2026-11-13
 * and 2026-11-14, which extends it to a profile's own `readonly`).
 * A slip with one reading is mended in place (2026-11-14), so only `broken` states may fail a step.
 */
const SHARED_CONFIGS: { state: string; write?: (dir: string) => void; readOnly?: true; broken?: true }[] = [
  { state: "no shared config, as on a fresh install" },
  {
    state: "a shared config that is not JSON",
    write: (dir) => writeFileSync(join(dir, "config.json"), "{ setup: "),
    broken: true,
  },
  {
    state: "a shared config with a byte-order mark",
    write: (dir) => writeFileSync(join(dir, "config.json"), '﻿{"setup":{"permissions":"allow"}}'),
  },
  {
    state: "a shared config with a missing comma between two lines",
    write: (dir) =>
      writeFileSync(join(dir, "config.json"), '{\n  "setup": {"permissions": "allow"}\n  "theme": "dark"\n}\n'),
  },
  {
    state: "a folder where the shared config should be",
    write: (dir) => mkdirSync(join(dir, "config.json")),
    broken: true,
  },
  {
    state: "a setup section in a shape this version does not take",
    write: (dir) =>
      writeFileSync(join(dir, "config.json"), JSON.stringify({ setup: { languages: ["en"], permissions: "ask" } })),
  },
  {
    state: 'the explicit "read only" answer',
    write: (dir) => writeFileSync(join(dir, "config.json"), JSON.stringify({ setup: { permissions: "readonly" } })),
    readOnly: true,
  },
]

const errorCodeOf = (text: string): unknown => {
  try {
    return (JSON.parse(text.trim()) as { error?: { code?: unknown } }).error?.code
  } catch {
    return undefined
  }
}

/**
 * Cases that a CLI's sync runs right after install, whatever state the shared config is in. The kit points
 * `WIRECAT_CONFIG_DIR` at a folder of its own, so the owner's config never hides the failure; the store is the one
 * the CLI's own harness gives.
 */
export const syncAfterInstallCases = (options: SyncAfterInstallOptions): SyncAfterInstallCase[] => {
  const { sync, refusedUnderReadOnly, profileLevels } = options
  const profile = sync[0] as string
  const cli = async (
    argv: readonly string[],
    shared: (typeof SHARED_CONFIGS)[number],
    levels?: Record<string, "readonly" | "deny">,
  ) => {
    const configDir = mkdtempSync(join(tmpdir(), "sync-after-install-"))
    shared.write?.(configDir)
    const own: NodeJS.ProcessEnv = {}
    if (levels && profileLevels) {
      const dir = mkdtempSync(join(tmpdir(), "sync-after-install-own-"))
      writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: { [profile]: { permissions: levels } } }))
      own[profileLevels.variable] = dir
    }
    const ran = await options.run(argv.includes("--json") ? [...argv] : [...argv, "--json"], {
      WIRECAT_CONFIG_DIR: configDir,
      ...own,
    })
    return { code: ran.code, out: ran.out ?? "", err: ran.err }
  }
  const fresh = SHARED_CONFIGS[0] as (typeof SHARED_CONFIGS)[number]
  const readOnly = SHARED_CONFIGS.find((one) => one.readOnly) as (typeof SHARED_CONFIGS)[number]
  type Levels = Parameters<typeof cli>[2]
  const refused = (
    name: string,
    argv: readonly string[],
    shared: (typeof SHARED_CONFIGS)[number],
    levels?: Levels,
  ): SyncAfterInstallCase => ({
    name,
    run: async () => {
      const ran = await cli(argv, shared, levels)
      assert.equal(errorCodeOf(ran.err), "permission_error", `it was not refused: ${ran.out}${ran.err}`)
    },
  })
  return [
    ...SHARED_CONFIGS.map(
      (shared): SyncAfterInstallCase => ({
        name: `${sync.join(" ")} runs with ${shared.state}`,
        run: async () => {
          const ran = await cli(sync, shared)
          assert.notEqual(errorCodeOf(ran.err), "permission_error", `sync was refused: ${ran.err}`)
          // A file no reader can parse may fail a step that reads it, loudly and by name; it never restricts.
          if (!shared.broken) assert.equal(ran.code, 0, `sync exited ${ran.code}: ${ran.out}${ran.err}`)
        },
      }),
    ),
    ...(profileLevels?.keys ?? []).flatMap((key): SyncAfterInstallCase[] => [
      {
        name: `${sync.join(" ")} runs with permissions.${key} readonly in the profile`,
        run: async () => {
          const ran = await cli(sync, fresh, { [key]: "readonly" })
          assert.notEqual(errorCodeOf(ran.err), "permission_error", `sync was refused: ${ran.err}`)
          assert.equal(ran.code, 0, `sync exited ${ran.code}: ${ran.out}${ran.err}`)
        },
      },
      refused(`${sync.join(" ")} is refused with permissions.${key} deny in the profile`, sync, fresh, {
        [key]: "deny",
      }),
    ]),
    ...(refusedUnderReadOnly
      ? [
          refused(
            `${refusedUnderReadOnly.join(" ")} is still refused under the explicit "read only" answer`,
            refusedUnderReadOnly,
            readOnly,
          ),
        ]
      : []),
  ]
}
