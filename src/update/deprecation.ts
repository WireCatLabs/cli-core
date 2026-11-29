import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { type FetchLike, hostFetch } from "@wirecat/cli-base/http"
import { installerOf } from "@wirecat/cli-base/update"
import { packageRootOf } from "../background/after-upgrade.js"

export const npmRegistry = (): FetchLike => hostFetch({ hosts: ["registry.npmjs.org"] })

export interface Release {
  version: string
  /** npm's message when the version is deprecated (`npm deprecate`). */
  deprecated?: string
}

/**
 * The `latest` version on npm with its deprecation, or `undefined` on any failure. The same request as cli-base's
 * `latestVersion`, which drops the `deprecated` field of the manifest.
 */
export const latestRelease = async (
  packageName: string,
  fetch: FetchLike,
  { timeoutMs = 3000 }: { timeoutMs?: number } = {},
): Promise<Release | undefined> => {
  try {
    const response = await fetch(`https://registry.npmjs.org/${packageName}/latest`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    })
    if (!response.ok) return undefined
    const { version, deprecated } = (await response.json()) as { version?: unknown; deprecated?: unknown }
    if (typeof version !== "string") return undefined
    return typeof deprecated === "string" && deprecated.trim() !== "" ? { version, deprecated } : { version }
  } catch {
    return undefined
  }
}

export interface Deprecation {
  package: string
  /** The version on this machine. */
  installed: string
  message: string
  /** The command that uninstalls it, for a CLI found beside the running one. */
  remove?: string
}

interface Installed {
  name: string
  version: string
  remove?: string
}

const removeCommand = (installer: string, name: string): string =>
  installer === "npm"
    ? `npm uninstall -g ${name}`
    : installer === "bun"
      ? `bun remove -g ${name}`
      : `pnpm remove -g ${name}`

// Only the layouts measured on 2026-11-29: pnpm's `<global>/.pnpm/<x>/node_modules/@wirecat/<cli>` and npm's or
// bun's flat `<global>/node_modules/@wirecat/<cli>`. Another layout, a checkout or npx finds nothing.
const globalModules = (path: string): string | undefined => {
  const installer = installerOf(path)
  if (installer === "pnpm") {
    const at = path.indexOf("/.pnpm/")
    return at < 0 ? undefined : `${path.slice(0, at)}/node_modules`
  }
  if (installer !== "npm" && installer !== "bun") return undefined
  return /^(.*\/node_modules)\/@wirecat\//.exec(path)?.[1]
}

interface Manifest extends Installed {
  bin: boolean
  dependsOn: string[]
}

const manifestOf = (dir: string): Manifest | undefined => {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
    const { name, version, bin } = manifest
    if (typeof name !== "string" || typeof version !== "string") return undefined
    const dependsOn = ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
      typeof manifest[field] === "object" && manifest[field] !== null ? Object.keys(manifest[field]) : [],
    )
    return { name, version, bin: bin !== undefined, dependsOn }
  } catch {
    return undefined
  }
}

/**
 * The other WireCat CLIs installed globally beside the one running `script`, by the same package manager. A package
 * another one there depends on is a library, even with a `bin`: npm and Bun hoist dependencies next to the CLIs.
 */
export const installedWireCatClis = (script: string | undefined, own: string): Installed[] => {
  try {
    const real = script ? realpathSync(script).replaceAll("\\", "/") : undefined
    const modules = real ? globalModules(real) : undefined
    if (!real || !modules) return []
    const installer = installerOf(real)
    const scope = join(modules, "@wirecat")
    const found = readdirSync(scope).flatMap((entry) => manifestOf(join(scope, entry)) ?? [])
    const ownRoot = packageRootOf(own, real)
    const libraries = new Set([
      ...found.flatMap((one) => one.dependsOn),
      ...((ownRoot && manifestOf(ownRoot)?.dependsOn) || []),
    ])
    return found
      .filter((one) => one.bin && one.name !== own && !libraries.has(one.name))
      .map(({ name, version }) => ({ name, version, remove: removeCommand(installer, name) }))
  } catch {
    return []
  }
}

/** Which of `packages` npm marks deprecated in its latest version; a package npm does not answer for is left out. */
export const deprecationsOf = async (packages: readonly Installed[], fetch: FetchLike): Promise<Deprecation[]> => {
  const found = await Promise.all(
    packages.map(async ({ name, version, remove }) => {
      const release = await latestRelease(name, fetch)
      return release?.deprecated
        ? [{ package: name, installed: version, message: release.deprecated, ...(remove ? { remove } : {}) }]
        : []
    }),
  )
  return found.flat()
}

export interface DeprecationCheck {
  packageName: string
  version: string
  fetch: FetchLike
  /** The running CLI's script, `process.argv[1]` unless a test hands one in. */
  script?: string
}

/** The running package and the WireCat CLIs installed beside it that npm marks deprecated; never throws. */
export const wireCatDeprecations = async ({
  packageName,
  version,
  fetch,
  script = process.argv[1],
}: DeprecationCheck): Promise<Deprecation[]> =>
  deprecationsOf([{ name: packageName, version }, ...installedWireCatClis(script, packageName)], fetch)

/** The line a person reads: the running package's own, or one installed beside it with how to remove it. */
export const deprecationLine = (found: Deprecation): string =>
  found.remove === undefined
    ? `${found.package} is deprecated on npm: ${found.message}`
    : `${found.package} (installed ${found.installed}) is deprecated on npm: ${found.message} — \`${found.remove}\` removes it`
