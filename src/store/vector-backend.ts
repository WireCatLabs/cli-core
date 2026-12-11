import { dirname, join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { currentTarget, packagesFor, type Target } from "../engines/install.js"
import { ENGINE_PINS } from "../engines/pins.js"
import { readSharedSection, writeSharedSection } from "./shared-config.js"

/**
 * Which index a search by meaning reads, in the shared config beside `long_command_timeout`, so every CLI on this
 * computer and WireCat Desktop read and write the same choice without opening the store. `sqlite` (the default) is
 * the int8 index inside the store; `lancedb` adds a LanceDB copy in `vectors.lance/` beside the store, which the
 * SQLite index backs up whenever the copy is missing, behind or broken.
 */
export const VECTOR_BACKEND_SETTING = "vector_backend"

export const VECTOR_BACKENDS = ["sqlite", "lancedb"] as const
export type VectorBackend = (typeof VECTOR_BACKENDS)[number]
export const DEFAULT_VECTOR_BACKEND: VectorBackend = "sqlite"

export const LANCE_PIN = ENGINE_PINS["@lancedb/lancedb"]

export const lanceRoot = (store: string): string => join(dirname(store), "vectors.lance")

/** LanceDB ships no build for some systems (Intel Macs in 0.42.1): there the setting is refused. */
export const lanceUnsupported = (target: Target = currentTarget()): string | undefined =>
  packagesFor(LANCE_PIN, target).some((pkg) => pkg.name.startsWith("@lancedb/lancedb-"))
    ? undefined
    : `LanceDB ${LANCE_PIN.version} has no build for ${target.platform}-${target.arch}${target.libc ? ` (${target.libc})` : ""}; search by meaning stays on the SQLite index`

const parse = (value: unknown, where: string, code: "configuration_error" | "validation_error"): VectorBackend => {
  if (value === undefined || value === null) return DEFAULT_VECTOR_BACKEND
  if (typeof value === "string" && (VECTOR_BACKENDS as readonly string[]).includes(value)) return value as VectorBackend
  throw new CliError(code, `${VECTOR_BACKEND_SETTING}${where} must be one of ${VECTOR_BACKENDS.join(", ")}`, {
    reason: "config.invalid",
    setting: VECTOR_BACKEND_SETTING,
  })
}

/** The saved choice; a value this build does not know is an error naming the file. */
export const readVectorBackend = (configFile: string): VectorBackend =>
  parse(readSharedSection(configFile, VECTOR_BACKEND_SETTING), ` in ${configFile}`, "configuration_error")

/**
 * As `readVectorBackend`, but undefined for a file that cannot be read: a search must never fail on it, and a typo
 * in a hand edit must not drop the change journal a LanceDB copy needs.
 */
export const vectorBackendIfReadable = (configFile: string): VectorBackend | undefined => {
  try {
    return readVectorBackend(configFile)
  } catch {
    return undefined
  }
}

export const writeVectorBackend = (configFile: string, value: string | undefined): VectorBackend => {
  const backend = parse(value, "", "validation_error")
  if (backend === "lancedb") {
    const unsupported = lanceUnsupported()
    if (unsupported) throw new CliError("validation_error", unsupported, { reason: "vectors.backend-unsupported" })
  }
  writeSharedSection(configFile, VECTOR_BACKEND_SETTING, value === undefined ? undefined : backend)
  return backend
}
