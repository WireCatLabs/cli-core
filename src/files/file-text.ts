import { CliError } from "@wirecat/cli-base"

const BOMS = [
  { encoding: "utf-8", bytes: [0xef, 0xbb, 0xbf] },
  { encoding: "utf-16le", bytes: [0xff, 0xfe] },
  { encoding: "utf-16be", bytes: [0xfe, 0xff] },
]

const HEAD = 1024

/** What the file says of itself: OFX 1.x's `CHARSET:1252`, or an XML declaration's `encoding`. */
const declaredIn = (head: string): string | undefined => {
  const xml = /^\s*<\?xml[^>]*\bencoding=["']([^"']+)["']/i.exec(head)?.[1]
  if (xml !== undefined) return xml
  const charset = /^\s*OFXHEADER\s*:[^<]*?\bCHARSET\s*:\s*([\w-]+)/i.exec(head)?.[1]
  return charset !== undefined && /^\d+$/.test(charset) ? `windows-${charset}` : charset
}

const decodedAs = (bytes: Uint8Array, encoding: string): string | undefined => {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    // UTF-16 without a mark is valid UTF-8 with a NUL beside each ASCII letter.
    return text.slice(0, HEAD).includes("\0") ? undefined : text
  } catch {
    return undefined
  }
}

/**
 * The text of a file a person gives, never with letters replaced: by its byte order mark, else as UTF-8, else in the
 * encoding its own header names. UTF-8 goes before the header because banks export UTF-8 under a header that says
 * 1252. Anything else is refused by name: a guess between single-byte encodings stores wrong letters unseen.
 * @experimental
 */
export const fileTextOf = (bytes: Uint8Array, name: string): string => {
  const marked = BOMS.find((bom) => bom.bytes.every((byte, at) => bytes[at] === byte))?.encoding
  const declared = declaredIn(new TextDecoder("latin1").decode(bytes.subarray(0, HEAD)))
  for (const encoding of marked ? [marked] : ["utf-8", ...(declared ? [declared] : [])]) {
    const text = decodedAs(bytes, encoding)
    if (text !== undefined) return text
  }
  const named = marked ?? declared
  throw new CliError(
    "validation_error",
    `${name} is not UTF-8 text${named ? ` and cannot be read as ${named}, which it names` : " and does not name its encoding"}; ` +
      "save it as UTF-8 and try again",
    { reason: "file.encoding-unknown", path: name },
  )
}
