import { openAsBlob, realpathSync } from "node:fs"
import { open, stat } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import { CliError, resolvePaths } from "@wirecat/cli-base"
import type { StickerFile, Upload, UploadKind, UploadSource } from "../domain/attachments.js"
import { type AppIdentity, ancestorValue, envName, readOnlyLockOf } from "../ports/app.js"
import { WIRECAT_TOOLS } from "../ports/wirecat-tools.js"
import { storePath, wirecatDirectory } from "../store/path.js"

/**
 * The most `uploadBytes` holds in memory; an adapter that can stream uses `uploadBlob` and has no such cap.
 * @experimental
 */
export const MAX_BUFFERED_UPLOAD_BYTES = 256 * 1024 * 1024

/** @experimental */
export const uploadSize = (source: UploadSource): number =>
  source.kind === "file" ? source.size : source.bytes.byteLength

const changed = () => new CliError("validation_error", "the file changed after it was checked — nothing was sent")

/** The upload as a Blob that reads the file as it is sent. */
export const uploadBlob = async (source: UploadSource, type?: string): Promise<Blob> => {
  if (source.kind === "bytes") return new Blob([source.bytes], type === undefined ? {} : { type })
  const blob = await openAsBlob(source.path, type === undefined ? {} : { type })
  if (blob.size !== source.size) throw changed()
  return blob
}

/** The upload's bytes in memory, for a messenger library that takes nothing else. @experimental */
export const uploadBytes = async (source: UploadSource): Promise<Uint8Array> => {
  if (source.kind === "bytes") return source.bytes
  if (source.size > MAX_BUFFERED_UPLOAD_BYTES)
    throw new CliError(
      "validation_error",
      `the file is ${Math.ceil(source.size / 1024 / 1024)} MiB, and this messenger sends at most ` +
        `${MAX_BUFFERED_UPLOAD_BYTES / 1024 / 1024} MiB from memory — nothing was sent`,
    )
  const bytes = new Uint8Array(await (await uploadBlob(source)).arrayBuffer())
  if (bytes.byteLength !== source.size) throw changed()
  return bytes
}

const PHOTO = new Set([".jpg", ".jpeg", ".png", ".webp"])
const VOICE = new Set([".ogg", ".oga", ".opus"])

const JPEG = (head: Uint8Array) => head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
const SIGNATURES: Record<string, (head: Uint8Array) => boolean> = {
  ".jpg": JPEG,
  ".jpeg": JPEG,
  ".png": (head) => Buffer.from(head.subarray(0, 8)).toString("latin1") === "\x89PNG\r\n\x1a\n",
  ".webp": (head) => {
    const text = Buffer.from(head).toString("latin1")
    return text.startsWith("RIFF") && text.slice(8, 12) === "WEBP"
  },
}

const fileHead = async (path: string): Promise<Uint8Array> => {
  const file = await open(path, "r")
  try {
    const head = new Uint8Array(12)
    const { bytesRead } = await file.read(head, 0, head.length, 0)
    return head.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

/** `[".jpg", ".jpeg"]` as help says it: ".jpg or .jpeg". */
export const typesText = (types: readonly string[]): string =>
  types.length < 2 ? (types[0] ?? "") : `${types.slice(0, -1).join(", ")} or ${types.at(-1)}`

/** Single path parts that hold credentials wherever they are. */
const CREDENTIAL_PARTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".secrets",
  "secrets",
  ".password-store",
  ".mozilla",
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  "credentials.yml.enc",
  "master.key",
])

/** Runs of path parts, matched anywhere in the path: tokens, keyrings, browser profiles with their cookies. */
const CREDENTIAL_RUNS: readonly (readonly string[])[] = [
  [".config", "autostart"],
  [".config", "git", "credentials"],
  [".config", "gh"],
  [".config", "gcloud"],
  [".config", "google-chrome"],
  [".config", "chromium"],
  [".config", "microsoft-edge"],
  [".config", "BraveSoftware"],
  [".docker", "config.json"],
  [".claude", ".credentials.json"],
  [".codex", "auth.json"],
  [".local", "share", "keyrings"],
  ["Library", "Keychains"],
  ["Library", "Cookies"],
  ["Library", "Safari"],
  ["Library", "Application Support", "Google", "Chrome"],
  ["Library", "Application Support", "Chromium"],
  ["Library", "Application Support", "Microsoft Edge"],
  ["Library", "Application Support", "BraveSoftware"],
  ["Library", "Application Support", "Firefox"],
  ["AppData", "Local", "Google", "Chrome"],
  ["AppData", "Local", "Chromium"],
  ["AppData", "Local", "Microsoft", "Edge"],
  ["AppData", "Local", "BraveSoftware"],
  ["AppData", "Roaming", "Mozilla", "Firefox"],
  ["AppData", "Local", "Microsoft", "Credentials"],
  ["AppData", "Roaming", "Microsoft", "Credentials"],
  ["AppData", "Roaming", "Microsoft", "Protect"],
  ["AppData", "Roaming", "gcloud"],
  ["AppData", "Roaming", "GitHub CLI"],
]

/**
 * Every WireCat app's folders hold its sessions and tokens; `max` must not send `tg`'s, nor the other way round. The
 * tools come from `WIRECAT_TOOLS`, so a new tool is covered once it is listed there; the rest are apps no first
 * screen names yet, the shared packages' own folders, and the names zoom-cli's and memo's folders had before.
 */
const WIRECAT_APPS: readonly { appName: string; prefix: string }[] = [
  ...WIRECAT_TOOLS.flatMap(({ appName, envPrefix, legacyEnvPrefix }) => [
    { appName, prefix: envPrefix },
    ...(legacyEnvPrefix ? [{ appName, prefix: legacyEnvPrefix }] : []),
  ]),
  { appName: "zm", prefix: "ZM" },
  // memo's folders until wcat's first start moves them.
  { appName: "cli-memo", prefix: "MEMO" },
  { appName: "cli-messaging", prefix: "MESSAGING" },
  { appName: "cli-common", prefix: "CLI_COMMON" },
]

/** Kernel and device files: `/proc/self/environ` holds the process's tokens, and a device is no file to send. */
const SYSTEM_ROOTS = ["/proc", "/sys", "/dev"]

const systemPlace = (path: string, platform: NodeJS.Platform): boolean =>
  platform !== "win32" && SYSTEM_ROOTS.some((root) => inside(path, root))

/** Where `path` really is: its nearest existing ancestor's real path, as a write may create the rest under a symlink. */
export const realPathOf = (path: string): string => {
  let ancestor = resolve(path)
  for (;;) {
    try {
      return resolve(realpathSync(ancestor), relative(ancestor, resolve(path)))
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor) return resolve(path)
      ancestor = parent
    }
  }
}

/** The scheduled run's work folder, the one place a read-only process writes a file (`refuseLockedOutput`). */
export const lockedWorkFolder = (app: AppIdentity, env: NodeJS.ProcessEnv): string | undefined => {
  const named = ancestorValue(envName(app, "WORK_FOLDER"), env)
  return named ? realPathOf(named) : undefined
}

/**
 * Refuses a file or folder a read-only process would write outside its scheduled run's work folder. The run names
 * that empty folder in `<PREFIX>_WORK_FOLDER` on the agent it starts, and it is read from there, so neither a `cd` nor
 * a variable the agent sets moves it: a download or an export it asks for can never name a start-up file, an SSH key
 * or another tool's settings. Locked with no run's folder, it writes no file.
 */
export const refuseLockedOutput = (path: string, app: AppIdentity, env: NodeJS.ProcessEnv, flag: string): void => {
  const lock = readOnlyLockOf(app, env)
  if (lock === undefined) return
  const work = lockedWorkFolder(app, env)
  const real = realPathOf(path)
  if (work !== undefined && (real === work || real.startsWith(`${work}${sep}`))) return
  throw new CliError(
    "permission_error",
    work === undefined
      ? `this process is read-only (${lock}) — ${flag} writes a file only inside a scheduled run's work folder`
      : `this process is read-only (${lock}) — ${flag} writes only inside its run's work folder, ${work}`,
    { reason: "read-only.output-outside", param: flag },
  )
}

/**
 * Protect known credential/state paths and the kernel's and devices' files, through any link, without refusing
 * ordinary hidden developer folders.
 */
export const refusedPlace = (
  path: string,
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  const own = [
    ...[{ appName: app.appName, prefix: app.envPrefix }, ...WIRECAT_APPS].flatMap((one) =>
      Object.values(resolvePaths({ ...one, env, platform })),
    ),
    // The shared WireCat folder: the store, its backups beside it, the models.
    wirecatDirectory(env, platform),
  ]
  // The store file and its -wal and -shm, not its folder: MESSAGING_STORE may sit in the home folder.
  const store = resolve(storePath(env))
  const real = realPathOf(path)
  // macOS and Windows find `~/.SSH` at `~/.ssh`, so the names are compared the way their file systems do.
  const folded = platform === "darwin" || platform === "win32"
  const fold = (text: string) => (folded ? text.toLowerCase() : text)
  const parts = new Set([...CREDENTIAL_PARTS].map(fold))
  const runs = CREDENTIAL_RUNS.map((run) => run.map(fold))
  const named = (candidate: string) => {
    const names = candidate.split(sep).map(fold)
    return names.some(
      (name, index) =>
        parts.has(name) ||
        /^\.env\./.test(name) ||
        runs.some((run) => run.every((part, offset) => names[index + offset] === part)),
    )
  }
  const same = (a: string, b: string) => fold(a) === fold(b)
  return [resolve(path), real].some(
    (candidate) =>
      systemPlace(candidate, platform) ||
      named(candidate) ||
      own.some((dir) => inside(fold(candidate), fold(dir))) ||
      [store, `${store}-wal`, `${store}-shm`].some((file) => same(candidate, file)),
  )
}

export const inside = (path: string, dir: string): boolean => {
  const way = relative(resolve(dir), path)
  return way === "" || (!way.startsWith("..") && !isAbsolute(way))
}

export const readUpload = async (
  kind: UploadKind,
  path: string,
  {
    app,
    env = process.env,
    anyFile = false,
    photoTypes,
  }: { app: AppIdentity; env?: NodeJS.ProcessEnv; anyFile?: boolean; photoTypes?: readonly string[] },
): Promise<Upload> => {
  const extension = extname(path).toLowerCase()
  if (kind === "photo" && photoTypes !== undefined && !photoTypes.includes(extension)) {
    throw new CliError("validation_error", `this photo must be a ${typesText(photoTypes)} file, not ${path}`)
  }
  if (kind === "photo" && photoTypes === undefined && !PHOTO.has(extension)) {
    throw new CliError("validation_error", `a photo is a .jpg, .png or .webp — send ${path} as a file instead`)
  }
  if (kind === "voice" && !VOICE.has(extension)) {
    throw new CliError("validation_error", `a voice message is Ogg Opus: .ogg, .oga or .opus — send ${path} as a file`)
  }
  // --allow-any-file is for the owner's own credential file; no one sends the kernel's view of this process.
  if ([resolve(path), realPathOf(path)].some((candidate) => systemPlace(candidate, process.platform))) {
    throw new CliError("validation_error", `cannot send ${path}: a file under /proc, /sys or /dev is never sent`)
  }
  if (!anyFile && refusedPlace(path, app, env)) {
    throw new CliError(
      "validation_error",
      `cannot send ${path}: known credential files, browser profiles, the WireCat apps' folders and the message ` +
        "store are not sent — the owner adds --allow-any-file to the command if this file is meant to go",
    )
  }
  let size: number
  let head: Uint8Array | undefined
  try {
    const info = await stat(path)
    if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "EISDIR" })
    size = info.size
    if (photoTypes !== undefined && SIGNATURES[extension] !== undefined) head = await fileHead(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const reason = code === "ENOENT" ? "no such file" : code === "EISDIR" ? "it is a folder" : "it cannot be read"
    throw new CliError("validation_error", `cannot send ${path}: ${reason}`)
  }
  // A renamed file passes the extension check, and the messenger would refuse it only after connecting.
  if (head !== undefined && SIGNATURES[extension]?.(head) !== true) {
    throw new CliError("validation_error", `${path} is not a ${typesText(photoTypes ?? [])} image inside`)
  }
  return { kind, name: basename(path), source: { kind: "file", path: resolve(path), size } }
}

const checkFilename = (filename: string, files: readonly string[]): void => {
  if (files.length === 0) throw new CliError("validation_error", "--filename names a --file; give one")
  if (files.length > 1) throw new CliError("validation_error", "--filename names one --file; an album keeps its names")
  if (filename.trim() === "" || /[/\\\0]/.test(filename) || filename.length > 255)
    throw new CliError("validation_error", "--filename is a name, not a path: no / or \\, at most 255 characters")
}

const listOf = (value: string | readonly string[] | undefined): readonly string[] =>
  value === undefined ? [] : typeof value === "string" ? [value] : value

/**
 * What a send attaches, as `messages send` and its tool take it. More than one photo or file is an album: photos
 * first, then files, each in the order given. A voice message goes alone, as the messengers' own apps send one.
 */
export const readAttachments = async (
  {
    photo,
    file,
    voice,
    asFile,
    filename,
    text,
  }: {
    photo?: string | readonly string[]
    file?: string | readonly string[]
    voice?: string
    asFile?: boolean
    filename?: string
    text?: string
  },
  read: { app: AppIdentity; env?: NodeJS.ProcessEnv; anyFile?: boolean },
): Promise<Upload[]> => {
  const photos = listOf(photo)
  const files = listOf(file)
  if (voice !== undefined && (photos.length > 0 || files.length > 0 || (text ?? "").trim() !== "")) {
    throw new CliError("validation_error", "a voice message goes alone — no text, no file, no photo beside it")
  }
  if (asFile && files.length === 0) throw new CliError("validation_error", "--as-file is about a --file; give one")
  if (filename !== undefined) checkFilename(filename, files)
  const uploads: Upload[] = []
  for (const one of photos) uploads.push(await readUpload("photo", one, read))
  for (const one of files)
    uploads.push({
      ...(await readUpload("file", one, read)),
      ...(filename === undefined ? {} : { name: filename }),
      ...(asFile ? { asFile: true as const } : {}),
    })
  if (voice !== undefined) uploads.push(await readUpload("voice", voice, read))
  return uploads
}

/** A sticker to send from a file: a WebP image of at most `maxBytes`, behind the same file guard as `--file`. */
export const readStickerFile = async (
  path: string,
  maxBytes: number,
  read: { app: AppIdentity; env?: NodeJS.ProcessEnv; anyFile?: boolean },
): Promise<StickerFile> => {
  if (extname(path).toLowerCase() !== ".webp")
    throw new CliError("validation_error", `a sticker is a .webp — send ${path} as a photo or a file instead`)
  const { name, source } = await readUpload("file", path, read)
  if (SIGNATURES[".webp"]?.(await fileHead(path)) !== true)
    throw new CliError("validation_error", `${path} is named .webp but is not a WebP image — nothing was sent`)
  const size = uploadSize(source)
  if (size > maxBytes)
    throw new CliError(
      "validation_error",
      `the sticker is ${Math.ceil(size / 1024)} KiB, and this messenger takes at most ` +
        `${Math.floor(maxBytes / 1024)} KiB — nothing was sent`,
    )
  return { name, source }
}
