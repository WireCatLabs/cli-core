/**
 * A CLI's `--help` pays for every byte of the bundle that `.` loads, and every command pays for what `./start` loads
 * before the program. A module that slips into the wrong chunk shows here first: the MCP SDK and zod (1.1 MB) belong to
 * `./mcp`, loaded where MCP is served, and `./start` must not pull in the chunk of `.`.
 */
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Measured 2026-11-28: `.` loads 10.9 MB of the bundle, `./start` 0.02 MB. 2026-12-03: 11.30 MB with the speech decode
 * reasons; the transcription engine itself loads on first use. Then 11.33 MB with system events, 11.49 MB with the
 * recordings runner, 11.61 MB with its destinations. 2026-12-05: 11.70 MB with the device-flow sign-in, 11.75 MB
 * with posts by meaning, then 11.78 MB with code search, its lane and commands. 2026-12-06: 11.86 MB with the code
 * lists. 2026-12-07: 11.91 MB with lazy top-level groups, then the code writes, then 11.954 MB with the write
 * switches and the permission reasons. 2026-12-08: 11.999 MB with node-llama-cpp's engine pins (44 KB of the 45),
 * then 12.019 MB with the CRM record choice and records by-phone, then 12.031 MB with serve's resumable vocabulary
 * scan. 2026-12-09: 12.042 MB with each search lane's share of the deadline, then 12.051 MB with the contacts'
 * `kind:` and the online list from the messenger (#3907). 2026-12-10: 12.061 MB with the CRM sign-in's owner link,
 * then 12.083 MB with the people of trackers and code changes, then 12.094 MB with WordPress authors and store version
 * 94. 2026-12-11: 12.107 MB with `messages sync --dry-run` over `--all` and a time window, and `chats list` by title,
 * then 12.121 MB with the moved run's own store and `account remove` of a profile only the store knows, then
 * 12.151 MB with LanceDB's engine pins and the `vector_backend` setting (the LanceDB module loads only when chosen).
 * 2026-12-14: 12.177 MB with `store compact`, serve's weekly compact and the `store_compact` setting, then 12.196 MB
 * with every search by meaning through the int8 index, then 12.203 MB with `search all`'s reranker on by default,
 * loaded in its own process, `--no-rerank` and cli-base 3.8.2. 2026-12-17: 12.213 MB with serve's wait for a
 * locked keyring, its end with no session bus and one failed run per wait, then 12.216 MB with setup's agent hint,
 * `askSetupAgent` and `installAgentSkill` (Hermes through cli-base's own installer), then 12.217 MB with the later
 * lane's titles read once a search, then 12.226 MB with a document dated by its own lines in a `date:` window and a
 * hit's `text_length`. 2026-12-18: 12.228 MB with every line of a named period in the excerpt, a heading's day on a
<<<<<<< HEAD
 * line dated by it. 2026-12-23: 12.229 MB with serve's catch-up reading back to the last held stretch, then 12.231 MB
 * with deletions that come before their message, and messages read by time, topic or as comments saved, then 12.245 MB
 * with the owner's reaction and a group's new title saved, results of made writes, bot updates held until recorded,
 * serve's longer shutdown, one takeover of stale locks and the causes a schedule's run now keeps.
||||||| f80fc2fa8
 * line dated by it. 2026-12-23: 12.229 MB with serve's catch-up reading back to the last held stretch.
=======
 * line dated by it. 2026-12-23: 12.229 MB with serve's catch-up reading back to the last held stretch, then 12.231 MB with
 * a page of history saved together with its held stretch.
>>>>>>> fix/page-and-range-together
 */
<<<<<<< HEAD
export const ENTRY_BYTES = { index: 12_245_000, start: 200_000 }
||||||| f80fc2fa8
export const ENTRY_BYTES = { index: 12_229_000, start: 200_000 }
=======
export const ENTRY_BYTES = { index: 12_231_000, start: 200_000 }
>>>>>>> fix/page-and-range-together

const HOOK = (bundle: string) => `import { registerHooks } from "node:module"
let bytes = 0
registerHooks({ load(url, context, next) {
  const loaded = next(url, context)
  if (url.startsWith(${JSON.stringify(bundle)})) bytes += loaded.source?.length ?? 0
  if (/@modelcontextprotocol|\\/zod\\//.test(url)) process.stderr.write("outside: " + url + "\\n")
  return loaded
} })
process.on("exit", () => process.stdout.write(String(bytes)))`

export const entryBytes = (root: string, entry: keyof typeof ENTRY_BYTES): number => {
  const bundle = pathToFileURL(join(root, "bundle/")).href
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(HOOK(bundle))}`,
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(new URL(`${entry}.js`, bundle).href)})`,
    ],
    { encoding: "utf8" },
  )
  if (run.status !== 0) throw new Error(`importing dist/bundle/${entry}.js failed: ${run.stderr}`)
  if (run.stderr.includes("outside: "))
    throw new Error(`dist/bundle/${entry}.js loads the MCP SDK or zod:\n${run.stderr}`)
  return Number(run.stdout.trim())
}

export const checkEntries = (root: string): void => {
  if (process.versions.bun) return
  for (const [entry, most] of Object.entries(ENTRY_BYTES) as [keyof typeof ENTRY_BYTES, number][]) {
    const bytes = entryBytes(root, entry)
    if (!(bytes > 0 && bytes <= most))
      throw new Error(`dist/bundle/${entry}.js loads ${bytes} bytes of the bundle, more than ${most}`)
  }
}
