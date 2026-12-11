const GREETING =
  /^(hi|hello|hey|dear|greetings|good (morning|afternoon|evening)|привет|здравствуй(те)?|добр(ый|ое|ого) (день|вечер|утро|утра|дня)|hola|buen(os|as) (días|dias|tardes|noches)|estimad[oa]s?|querid[oa]s?)(?![\p{L}\p{N}])([\s,]+\p{L}[\p{L}.'’-]*){0,3}\s*[,!.:]?$/iu

const SIGN_OFF =
  /^(best|best regards|best wishes|kind regards|warm regards|regards|thanks|thanks again|thanks a lot|thank you|many thanks|cheers|sincerely|yours|yours truly|yours sincerely|br|с уважением|спасибо|заранее спасибо|всего доброго|всего хорошего|un saludo|saludos|saludos cordiales|atentamente|gracias|muchas gracias)[\s,.!]*$/iu

const ATTRIBUTION = /(wrote|написал[аи]?|escribió|a écrit|schrieb)\s*:\s*$/iu
const OUTLOOK = /^(-{2,}\s*original message\s*-{2,}|-{2,}\s*исходное сообщение\s*-{2,}|from:\s.+)$/iu
const SENT_FROM = /^(sent from my |отправлено с |enviado desde mi )/iu
/** A line after a sign-off that is still the message: a postscript, a question, a sentence rather than a name. */
const CONTENT = /^p\.?\s?s\b|\?|(\S+\s+){8}\S/iu

const unquoted = (line: string) => line.replace(/^(\s*>)+\s?/, "")
const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim()
/** Earlier emails flattened, and each of their lines as flattened: a line in the set is in the text, without a scan. */
interface Held {
  texts: string[]
  lines: Set<string>
}

const holding = (): Held => ({ texts: [], lines: new Set() })

const hold = (held: Held, body: string) => {
  const lines = body.split("\n").map(unquoted)
  held.texts.push(squash(lines.join("\n")))
  for (const line of lines) held.lines.add(squash(line))
}

/** At least four fifths of the quote's text appears in an earlier email: a re-quote, not new content. */
const alreadyHeld = (quote: string[], earlier: Held): boolean => {
  const lines = quote.map((line) => squash(unquoted(line))).filter((line) => line.length > 0)
  const total = lines.reduce((sum, line) => sum + line.length, 0)
  if (total === 0) return true
  const found = lines.filter((line) => earlier.lines.has(line) || earlier.texts.some((text) => text.includes(line)))
  return found.reduce((sum, line) => sum + line.length, 0) >= total * 0.8
}

interface QuoteBlock {
  /** The lines dropped when the quote is held: the attribution or header with the quote. */
  start: number
  end: number
  /** The quoted text alone, compared with earlier emails. */
  quoted: string[]
}

const quoteBlocks = (lines: string[]): QuoteBlock[] => {
  const blocks: QuoteBlock[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    if (
      OUTLOOK.test(line.trim()) &&
      (line.trim().startsWith("-") || /^sent:|^date:|^отправлено:/iu.test(lines[i + 1] ?? ""))
    ) {
      const body = lines.findIndex((text, at) => at > i && !text.trim())
      blocks.push({ start: i, end: lines.length, quoted: lines.slice(body === -1 ? i + 1 : body) })
      break
    }
    if (!/^\s*>/.test(line)) continue
    let end = i
    while (end < lines.length && (/^\s*>/.test(lines[end] ?? "") || !(lines[end] ?? "").trim())) end++
    let start = i
    for (let back = i - 1; back >= 0 && back >= i - 3; back--) {
      const prior = lines[back] ?? ""
      if (!prior.trim()) continue
      if (ATTRIBUTION.test(prior)) start = /^on\s/i.test(lines[back - 1] ?? "") ? back - 1 : back
      break
    }
    blocks.push({ start, end, quoted: lines.slice(i, end) })
    i = end - 1
  }
  return blocks
}

const trimEdges = (lines: string[]): string[] => {
  let first = 0
  while (first < lines.length && !(lines[first] ?? "").trim()) first++
  let last = lines.length
  while (last > first && !(lines[last - 1] ?? "").trim()) last--
  return lines.slice(first, last)
}

const withoutGreeting = (lines: string[]): string[] =>
  lines.length > 1 && GREETING.test((lines[0] ?? "").trim()) ? trimEdges(lines.slice(1)) : lines

const withoutSignOff = (lines: string[]): string[] => {
  // Only RFC 3676's "-- ": a bare "--" is as often a divider inside a newsletter, with the text going on after it.
  const separator = lines.indexOf("-- ")
  let kept = separator > 0 ? trimEdges(lines.slice(0, separator)) : lines
  kept = kept.filter((line) => !SENT_FROM.test(line.trim()))
  for (let i = kept.length - 1; i >= Math.max(1, kept.length - 6); i--) {
    const tail = kept.slice(i + 1)
    if (tail.length > 4 || tail.some((line) => line.trim().length > 50 || CONTENT.test(line))) break
    if (SIGN_OFF.test((kept[i] ?? "").trim())) return trimEdges(kept.slice(0, i))
  }
  return kept
}

/**
 * What an email adds to its thread, for search by meaning: its body without the greeting, the sign-off and
 * signature, and without any quoted block whose text is in an earlier email of the thread. A quote of mail we do
 * not hold stays, so a forward or a reply to an unsaved email is still found.
 */
export const mailCore = (body: string, earlier: string[]): string => {
  const held = holding()
  for (const text of earlier) hold(held, text)
  return coreOf(body, held)
}

/**
 * `mailCore` of each email of a thread, oldest first, against the ones before it. Each body is flattened once: a
 * search that maps a hit to its email cuts the whole thread again, and flattening every earlier body for each email
 * grew with the square of the thread.
 */
export const mailCores = (bodies: readonly string[]): string[] => {
  const held = holding()
  return bodies.map((body) => {
    const core = coreOf(body, held)
    hold(held, body)
    return core
  })
}

const coreOf = (body: string, held: Held): string => {
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  const drop = new Set<number>()
  for (const { start, end, quoted } of quoteBlocks(lines))
    if (alreadyHeld(quoted, held)) for (let i = start; i < end; i++) drop.add(i)
  const kept = trimEdges(lines.filter((_, i) => !drop.has(i)))
  return withoutSignOff(withoutGreeting(kept)).join("\n").trim()
}

const QUOTED = /^\s*>/
const ATTRIBUTION_END = /(wrote|написал(\(а\)|а|и)?|escribió|a écrit|schrieb\s.+|<[^<>\s]+@[^<>\s]+>)\s*:\s*$/iu
/** The first line of an attribution a client wrapped in two: "On Mon, 3 Nov 2026 at 10:00, Alice Example <". */
const ATTRIBUTION_START = /^(on|le|am|el|в)\s/iu
const DATED = /^(on|le|am|el|в|\d)/iu
const ORIGINAL =
  /^-{2,}\s*(original message|ursprüngliche nachricht|message d'origine|mensaje original|исходное сообщение)\s*-{2,}$/iu
const FROM_LINE = /^(from|von|de|от)\s?:\s*\S/iu
const DATE_LINE = /^(sent|date|gesendet|datum|envoyé|enviado|fecha|отправлено|дата)\s?:/iu
const FORWARD =
  /^(-{2,}\s*(forwarded message|weitergeleitete nachricht|message transféré|mensaje reenviado|пересылаемое сообщение)\s*-{2,}|begin forwarded message:)$/iu
const RULE = /^_{5,}$/
const MOBILE = /^(sent from my |von meinem .+ gesendet$|envoyé de mon |отправлено с |enviado desde mi )/iu

/** Where an attribution ending at `i` begins, or -1 when the line is not one. */
const attributionAt = (lines: string[], i: number): number => {
  const line = (lines[i] ?? "").trim()
  if (!ATTRIBUTION_END.test(line)) return -1
  const prior = (lines[i - 1] ?? "").trim()
  return prior && ATTRIBUTION_START.test(prior) && !ATTRIBUTION_START.test(line) ? i - 1 : i
}

/** An Outlook header — From, then Sent or Date within the next lines — or its "Original Message" divider. */
const outlookAt = (lines: string[], i: number): boolean => {
  const line = (lines[i] ?? "").trim()
  if (ORIGINAL.test(line)) return true
  return FROM_LINE.test(line) && lines.slice(i + 1, i + 4).some((next) => DATE_LINE.test(next.trim()))
}

const nextText = (lines: string[], from: number) => lines.slice(from).find((line) => line.trim()) ?? ""

/** The lines an email adds, in reading order: quotes dropped, and everything after a reply header cut. */
const ownLines = (lines: string[]): string[] => {
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    if (QUOTED.test(line)) continue
    if (outlookAt(lines, i)) {
      const last = kept.findLastIndex((one) => one.trim())
      return last !== -1 && RULE.test((kept[last] ?? "").trim()) ? kept.slice(0, last) : kept
    }
    const start = attributionAt(lines, i)
    if (start === -1) {
      kept.push(line)
      continue
    }
    if (start < i) kept.pop()
    if (QUOTED.test(nextText(lines, i + 1))) continue
    // Without quote marks only a dated header is one: "Here is what Bob wrote:" is not.
    const header = lines
      .slice(start, i + 1)
      .join(" ")
      .trim()
    if (/\d/.test(header) && (header.includes("@") || DATED.test(header)) && header.length <= 300) return kept
    if (start < i) kept.push(lines[start] ?? "")
    kept.push(line)
  }
  return kept
}

/**
 * What an email says itself, for a model that should not read earlier mail or the sender's signature: no quoted
 * lines, nothing after a reply or Outlook header, no signature or mobile footer. A forwarded message is kept whole,
 * since it is what was sent. When nothing would be left — an email that is only a quote — the body stays as it is.
 */
export const mailOwnText = (body: string): string => {
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  const forward = lines.findIndex((line) => FORWARD.test(line.trim()))
  const head = forward === -1 ? lines : lines.slice(0, forward)
  const own = withoutSignOff(trimEdges(ownLines(head).filter((line) => !MOBILE.test(line.trim()))))
  const text = [...own, ...(forward === -1 ? [] : ["", ...lines.slice(forward)])].join("\n").trim()
  return text || body.trim()
}
