import { createHash } from "node:crypto"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { gunzipSync } from "fflate"
import { onMusl } from "../engines/install.js"
import { tarMember } from "../files/tar.js"
import { type Fetch, installFiles, megabytes, sharedModelsDirectory } from "../speech/install.js"
import type { ModelFile } from "../speech/models.js"
import { type EngineContext, type MeaningEngine, meaningEngine } from "./engine.js"

export const ONNX_RUNTIME_VERSION = "1.30.0"

/** The library in the archive it comes in, and the name the binding looks for beside itself. */
export interface NativeRuntime {
  readonly target: string
  readonly archive: ModelFile
  readonly member: string
  readonly library: { name: string; sha256: string; bytes: number }
}

const REGISTRY = "https://registry.npmjs.org"

/**
 * WireCat's own package of this system's library, on npm: Microsoft's GitHub releases went away on 17.11.2026, so no
 * download depends on Microsoft's hosting. `bin/publish-onnxruntime` builds them from Microsoft's NuGet package, and
 * on Windows from onnxruntime-node's npm tarball: its binding imports the DirectML build of onnxruntime.dll by
 * ordinal, which Microsoft's CPU build lacks; DirectML.dll is loaded only when used, so the DLL alone runs on CPU.
 */
const wirecat = (
  target: string,
  sha256: string,
  bytes: number,
  library: NativeRuntime["library"],
): Omit<NativeRuntime, "target"> => ({
  archive: {
    name: `onnxruntime-${target}-${ONNX_RUNTIME_VERSION}.tgz`,
    url: `${REGISTRY}/@wirecat/onnxruntime-${target}/-/onnxruntime-${target}-${ONNX_RUNTIME_VERSION}.tgz`,
    sha256,
    bytes,
  },
  member: `package/${library.name}`,
  library,
})

/** The systems the native-runtime workflow runs natively; elsewhere, and on musl, the models run through WebAssembly. */
const NATIVE: Record<string, Omit<NativeRuntime, "target">> = {
  "linux-x64": wirecat("linux-x64", "9c12e88ae495ae04e28802e52c2524a7a9c31aa715a67eeb636c85efcb08e5d9", 11_305_384, {
    name: "libonnxruntime.so.1",
    sha256: "245a6f8c38127551057a1cd1ffd59f0a186a227ade4f3492dea2494eb565542e",
    bytes: 28_985_152,
  }),
  "linux-arm64": wirecat(
    "linux-arm64",
    "4ec23a63f0e7f49edb63590f4bc8b0e8526bff5b3a2b19d768112f37dc50d09c",
    10_386_392,
    {
      name: "libonnxruntime.so.1",
      sha256: "64e903a43a041240fd6bcffe0ac6d4fea47ef87bf24b9d097801bd00a9612a4b",
      bytes: 25_135_496,
    },
  ),
  "darwin-arm64": wirecat(
    "darwin-arm64",
    "0e543a584a048b301ff96b81af4b001288e048577ce0f0b4a5a9c2df97979615",
    12_921_423,
    {
      name: "libonnxruntime.1.dylib",
      sha256: "bffaa6ef856dba2c26f09c7c0e7018fd1562625f3485292c7ad28b83748c6879",
      bytes: 43_879_424,
    },
  ),
  "win32-x64": wirecat("win32-x64", "55924c8e4c3f975d131e943712c5fac6e5423fb2b0c356c96230f2ad18dc2792", 10_652_326, {
    name: "onnxruntime.dll",
    sha256: "508c362f5673483dd3a086379c392795b2e42d10d5e6f3f90ebd7ac21c97af67",
    bytes: 28_754_232,
  }),
  "win32-arm64": wirecat(
    "win32-arm64",
    "77e43743e580d6641e49b7cdeed57fd11f21a8cf27a186dd33a3db817b3ff7f2",
    10_778_591,
    {
      name: "onnxruntime.dll",
      sha256: "6c3a2abf5c6aca11c48a0d338a91af309f2266f25ce2e4084e6a87bbcb0fbfd0",
      bytes: 29_815_136,
    },
  ),
}

export const nativeRuntimeFor = ({
  platform = process.platform,
  arch = process.arch,
  musl = platform === "linux" && onMusl(),
}: {
  platform?: string
  arch?: string
  musl?: boolean
} = {}): NativeRuntime | undefined => {
  const target = `${platform}-${arch}`
  const runtime = NATIVE[target]
  return runtime && !musl ? { target, ...runtime } : undefined
}

export const runtimeFolder = (runtime: NativeRuntime, env: NodeJS.ProcessEnv = process.env): string =>
  join(sharedModelsDirectory("runtime", env), `onnxruntime-${ONNX_RUNTIME_VERSION}-${runtime.target}`)

const BINDING = "onnxruntime_binding.node"

const sizeOf = (path: string): number | undefined => {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}

const isInstalled = (runtime: NativeRuntime, folder: string): boolean =>
  sizeOf(join(folder, runtime.library.name)) === runtime.library.bytes && sizeOf(join(folder, BINDING)) !== undefined

/**
 * The library this system's binding links to, out of WireCat's npm package of it, checked against its own sha256
 * and placed beside a copy of the binding, which loads it from its own folder. Only from `models download`: a search
 * never downloads. `undefined` when this system runs models through WebAssembly only.
 */
export const installNativeRuntime = async ({
  env = process.env,
  progress = () => {},
  fetch,
  runtime = nativeRuntimeFor(),
  binding,
  retry,
}: {
  env?: NodeJS.ProcessEnv
  progress?: (line: string) => void
  fetch?: Fetch
  runtime?: NativeRuntime
  binding?: string
  retry?: string
} = {}): Promise<string | undefined> => {
  if (!runtime) return undefined
  const source = binding ?? (await meaningEngine({ env, progress, ...(retry ? { retry } : {}) })).ort.nativeBindingFor()
  if (!source) return undefined
  const folder = runtimeFolder(runtime, env)
  if (isInstalled(runtime, folder)) return folder

  progress(`ONNX Runtime ${ONNX_RUNTIME_VERSION} for ${runtime.target}: ${megabytes(runtime.archive.bytes)} from npm`)
  const parent = sharedModelsDirectory("runtime", env)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(parent, ".onnxruntime-"))
  try {
    const archive = join(staging, runtime.archive.name)
    await installFiles([[runtime.archive, archive]], { ...(fetch ? { fetch } : {}), progress })
    const library = tarMember(gunzipSync(readFileSync(archive)), runtime.member)
    rmSync(archive)
    const sha256 = library && createHash("sha256").update(library).digest("hex")
    if (!library || library.length !== runtime.library.bytes || sha256 !== runtime.library.sha256)
      throw new CliError(
        "invalid_response",
        `${runtime.archive.name} does not hold the ${runtime.library.name} this version expects — nothing was installed`,
      )
    writeFileSync(join(staging, runtime.library.name), library, { mode: 0o755 })
    copyFileSync(source, join(staging, BINDING))
    rmSync(folder, { recursive: true, force: true })
    renameSync(staging, folder)
    return folder
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export type Ort = typeof import("@wirecat/cli-core-onnx")

export interface OnnxRuntime {
  readonly ort: Ort
  readonly native: boolean
}

const opened = new Map<string, Promise<OnnxRuntime>>()

const TELEMETRY_OFF = { ORT_DISABLE_TELEMETRY: "1", ORT_RUNNING_UNIT_TESTS: "1" }

/**
 * Microsoft's native ONNX Runtime 1.30.0 reports usage by default: on Linux and macOS it uploads events to
 * mobile.events.data.microsoft.com and keeps a device id and an event queue in `Microsoft/DeveloperTools/.onnxruntime/`
 * under the user's cache folder; on Windows it registers an ETW provider for Windows' diagnostic data. It reads the
 * switches with getenv() once, when its environment starts, so they must be in the C environment before the binding
 * loads. The Windows build reads only `ORT_RUNNING_UNIT_TESTS`, which in 1.30.0 gates nothing but telemetry. Bun keeps
 * `process.env` writes inside JavaScript, so under Bun they go through libc as well. `false` when they could not be
 * set: the models then stay on WebAssembly, which carries no telemetry.
 */
const turnOffOnnxTelemetry = async (): Promise<boolean> => {
  Object.assign(process.env, TELEMETRY_OFF)
  if (!process.versions.bun) return true
  try {
    const specifier = "bun:ffi"
    const { dlopen, FFIType } = (await import(specifier)) as BunFfi
    const text = (value: string) => Buffer.from(`${value}\0`)
    const { ptr, i32 } = FFIType
    if (process.platform === "win32") {
      const kernel = dlopen("kernel32.dll", { SetEnvironmentVariableA: { args: [ptr, ptr], returns: i32 } })
      const set = kernel.symbols.SetEnvironmentVariableA as (name: Buffer, value: Buffer) => number
      const ok = Object.entries(TELEMETRY_OFF).every(([name, value]) => set(text(name), text(value)) !== 0)
      kernel.close()
      return ok
    }
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      setenv: { args: [ptr, ptr, i32], returns: i32 },
    })
    const set = libc.symbols.setenv as (name: Buffer, value: Buffer, overwrite: number) => number
    const ok = Object.entries(TELEMETRY_OFF).every(([name, value]) => set(text(name), text(value), 1) === 0)
    libc.close()
    return ok
  } catch {
    return false
  }
}

interface BunFfi {
  dlopen: (
    path: string,
    symbols: Record<string, { args: unknown[]; returns: unknown }>,
  ) => { symbols: Record<string, unknown>; close: () => void }
  FFIType: { ptr: unknown; i32: unknown }
}

/**
 * The native runtime when `models download` placed it for this system and it loads, else WebAssembly. One per
 * process: a binding, once loaded, stays.
 */
export const onnxRuntime = (engine: MeaningEngine, env: NodeJS.ProcessEnv = process.env): Promise<OnnxRuntime> => {
  const runtime = nativeRuntimeFor()
  const folder = runtime ? runtimeFolder(runtime, env) : ""
  const key = `${engine.folders.onnx}\n${folder}`
  let found = opened.get(key)
  if (!found) {
    found = (async () => {
      const wasm = engine.ort
      if (runtime && isInstalled(runtime, folder) && (await turnOffOnnxTelemetry())) {
        try {
          return { ort: wasm.openNative(join(folder, BINDING)) as Ort, native: true }
        } catch {
          // A library that does not load on this system: WebAssembly runs the same models, slower.
        }
      }
      return { ort: wasm, native: false }
    })()
    opened.set(key, found)
  }
  return found
}

/**
 * A session on the native runtime when it is installed and opens this model, else on WebAssembly, with the `ort`
 * whose tensors that session takes.
 */
export const openSession = async (
  bytes: Uint8Array,
  threads: number,
  { spinning = true, ...options }: { externalData?: { path: string; data: Uint8Array }[]; spinning?: boolean } = {},
  context: EngineContext = {},
) => {
  const engine = await meaningEngine(context)
  const runtime = await onnxRuntime(engine, context.env)
  if (runtime.native) {
    try {
      const session = await runtime.ort.InferenceSession.create(bytes, {
        ...options,
        intraOpNumThreads: threads,
        interOpNumThreads: 1,
        // Idle threads that spin hold their cores: a model scoring beside other work took 2.3 s for 50 pairs with
        // them and 1.0 s without, two searches at once (alone it is 0.65 s against 0.8 s, measured 2026-12-14).
        ...(spinning ? {} : { extra: { "session.intra_op.allow_spinning": "0" } }),
      })
      return { ort: runtime.ort, session }
    } catch {
      // A model the native runtime will not open still runs through WebAssembly.
    }
  }
  const ort = engine.ort
  ort.env.wasm.numThreads = threads
  return { ort, session: await ort.InferenceSession.create(bytes, options) }
}
