import type { SqlValue } from "./driver.js"

export const withoutNul = (text: string): string => (text.includes("\0") ? text.replaceAll("\0", "") : text)

type Method = (...parameters: unknown[]) => unknown

const wrapped = new WeakSet<object>()

/**
 * Makes every statement of a driver's connection drop NUL from the text it is given. SQLite stores such text whole,
 * but `node:sqlite` of Node 22 reads it back only up to the NUL, and what is written back from there loses the rest.
 * Done on the driver's own client, so Drizzle's statements are covered too. Bun hands out one statement again for the
 * same SQL, which is wrapped once.
 */
export const dropNul = <C extends object>(client: C, methods: readonly string[]): C => {
  const target = client as Record<string, Method>
  for (const name of methods) {
    const prepare = target[name] as Method
    target[name] = (...input) => {
      const statement = prepare.apply(client, input) as Record<string, Method>
      if (wrapped.has(statement)) return statement
      wrapped.add(statement)
      for (const method of ["run", "get", "all", "values"]) {
        const original = statement[method]
        if (typeof original !== "function") continue
        statement[method] = (...parameters) =>
          original.apply(
            statement,
            (parameters as SqlValue[]).map((value) => (typeof value === "string" ? withoutNul(value) : value)),
          )
      }
      return statement
    }
  }
  return client
}
