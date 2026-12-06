import { CliError } from "@wirecat/cli-base"
import type { Command } from "commander"

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

/** A list kept under one key of the answer (`workflow_runs`), whose rows hold the field asked for. */
const wrapperOf = (row: Record<string, unknown>, field: string): string | undefined =>
  Object.entries(row).find(
    ([, value]) => Array.isArray(value) && value.some((one) => isObject(one) && Object.hasOwn(one, field)),
  )?.[0]

/**
 * `--json=a,b` on an api answer, which has no declared fields to check before the call: a field no row of the answer
 * has is refused with the fields it does have, so a typo or a wrong path is not printed as `{}` that looks complete.
 * A field the rows of a wrapped list hold is named with its path (`workflow_runs.conclusion`).
 */
export const refuseAbsentFields = (
  command: Command,
  answer: unknown,
  { list, removed }: { list: boolean; removed: readonly { field: string }[] },
): void => {
  const fields = command.optsWithGlobals<{ fields?: unknown }>().fields
  if (typeof fields !== "string") return
  const rows = (Array.isArray(answer) ? answer : [answer]).filter(isObject)
  if (rows.length === 0) return
  const absent = fields
    .split(",")
    .map((path) => {
      const parts = path.trim().split(".")
      if (list && parts[0] === "items" && parts.length > 1) parts.shift()
      return parts[0] ?? ""
    })
    // A field the CLI's limits removed is named under `missing` already.
    .filter((top) => top !== "" && !removed.some((one) => one.field.split(".")[0] === top))
    .filter((top) => !rows.some((row) => Object.hasOwn(row, top)))
  if (absent.length === 0) return
  const known = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  const [only] = rows
  const paths =
    rows.length === 1 && only
      ? absent.flatMap((top) => {
          const wrapper = wrapperOf(only, top)
          return wrapper ? [`${wrapper}.${top}`] : []
        })
      : []
  throw new CliError(
    "validation_error",
    `--json: no field ${absent.join(", ")} in this answer` +
      (paths.length
        ? `; its rows are under ${paths.map((path) => path.split(".")[0]).join(", ")}: --json=${paths.join(",")}`
        : "") +
      `; its fields are ${known.slice(0, 40).join(", ")}${known.length > 40 ? ", …" : ""}`,
    { reason: "output.unknown-field", param: "--json", allowed: known },
  )
}
