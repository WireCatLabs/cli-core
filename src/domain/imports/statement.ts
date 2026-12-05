import type { EnvelopeRecord, RecordRelation, RecordsEnvelope } from "../records.js"
import { hashed } from "../vcard.js"
import {
  clipped,
  type ExportFile,
  hasExtension,
  type ImportIssue,
  linesOf,
  type Table,
  tableOf,
  textsOf,
} from "./files.js"
import { type DateOrder, dayOf, needsNoOrder, orderOfDates } from "./wall-time.js"

/** @experimental */
export interface StatementOptions {
  provider: string
  account: string
  batchId: string
  /** A CSV statement's currency when it has no currency column (ISO 4217, such as EUR). OFX names its own. */
  currency?: string
  /** Day or month first, for a CSV whose dates cannot tell. */
  dateOrder?: DateOrder
}

const TEXT_MAX = 2000
const NAME_MAX = 200

// OFX 1.x starts with an SGML header (OFXHEADER:100), OFX 2.x with <?OFX OFXHEADER="200"?>; QFX and QBO are OFX 1.x
// with Intuit's tags (https://www.ofx.net/downloads.html, OFX 2.2 specification, chapters 2 and 11).
const OFX_START = /^\s*(?:OFXHEADER\s*:|<\?xml[^>]*\?>\s*<\?OFX\b|<\?OFX\b|<OFX>)/i

/**
 * Whether a text is an OFX statement (OFX 1.x SGML or 2.x XML; Quicken's QFX and QuickBooks' QBO are OFX 1.x).
 * @experimental
 */
export const isOfx = (text: string): boolean => OFX_START.test(text.replace(/^﻿/, "").slice(0, 4096))

const DATE = [
  "date",
  "transaction date",
  "posted date",
  "posting date",
  "booking date",
  "completed date",
  "trans. date",
  "fecha",
]
const DATE_MORE = ["started date", "fecha operación", "fecha operacion", "f. operación", "value date", "fecha valor"]
const AMOUNT = ["amount", "transaction amount", "value", "importe", "cantidad"]
const DEBIT = ["paid out", "debit", "debits", "withdrawal", "withdrawals", "money out", "debit amount", "cargo"]
const CREDIT = ["paid in", "credit", "credits", "deposit", "deposits", "money in", "credit amount", "abono"]
const DESCRIPTION = ["description", "details", "transaction description", "narrative", "memo", "concepto", "detail"]
const COUNTERPARTY = ["payee", "counterparty", "counterparty name", "merchant", "merchant name", "beneficiary", "name"]
const REFERENCE = ["reference", "ref", "transaction reference", "payment reference", "referencia"]
const CURRENCY = ["currency", "ccy", "moneda", "divisa"]
const STATUS = ["status", "state"]
/** Lines a bank lists that moved no money. */
const NOT_BOOKED = new Set(["declined", "reverted", "failed", "cancelled", "canceled", "rejected"])

const amountColumn = (cells: string[]) => cells.find((one) => AMOUNT.includes(one) || /^amount \(/.test(one))

/**
 * A records sheet names `external_id`: wcat's own `transaction` template is a table, never a bank's statement. Words
 * come from a description, else a payee or a reference (N26 writes no description).
 */
const isHeader = (cells: string[]) =>
  !cells.includes("external_id") &&
  [...DATE, ...DATE_MORE].some((one) => cells.includes(one)) &&
  [...DESCRIPTION, ...COUNTERPARTY, ...REFERENCE].some((one) => cells.includes(one)) &&
  (amountColumn(cells) !== undefined ||
    (DEBIT.some((one) => cells.includes(one)) && CREDIT.some((one) => cells.includes(one))))

const SEPARATORS = [",", ";", "\t"]

/** The statement's table, with the separator its header is read with: banks in Spain and Germany write `;`. */
const statementTable = (text: string): Table | undefined => {
  const head = linesOf(text).slice(0, 15).join("\n")
  const separator = SEPARATORS.find((one) => tableOf(head, isHeader, one) !== undefined)
  return separator === undefined ? undefined : tableOf(text, isHeader, separator)
}

/**
 * Whether a text is a bank or card statement CSV: a date, a description and an amount column, or paid out and paid in
 * columns, separated by `,`, `;` or tabs.
 * @experimental
 */
export const isStatementCsv = (text: string): boolean => statementTable(text) !== undefined

/** A money cell's number as written: sign, digits, and the separator its decimals follow, or none. */
const moneyOf = (cell: string) => {
  let value = cell.trim().replace(/[\s '£$€¥₽]|[A-Z]{3}$|^[A-Z]{3}/g, "")
  let negative = false
  if (/^\(.*\)$/.test(value)) {
    negative = true
    value = value.slice(1, -1)
  }
  if (/(CR|DR)$/i.test(value)) {
    negative = /DR$/i.test(value)
    value = value.slice(0, -2)
  }
  if (/^[-−]/.test(value)) {
    negative = !negative
    value = value.slice(1)
  } else if (value.startsWith("+")) value = value.slice(1)
  if (value.endsWith("-")) {
    negative = !negative
    value = value.slice(0, -1)
  }
  if (/^[.,]\d/.test(value)) value = `0${value}`
  if (!/^\d[\d.,]*$/.test(value)) return undefined
  const decimals = /[.,](\d{1,2})$/.exec(value)
  return { negative, value, mark: decimals ? value[value.length - (decimals[1]?.length ?? 0) - 1] : undefined }
}

/**
 * The decimal mark of a file's amounts: `.` or `,`, read from the cells that end in one or two decimals; `both` when
 * they disagree. `1,450` with no decimals anywhere reads `,` as a thousands mark.
 */
const markOf = (cells: string[]): "." | "," | "both" => {
  const marks = new Set(cells.map((cell) => moneyOf(cell)?.mark).filter((one) => one !== undefined))
  return marks.size > 1 ? "both" : marks.has(",") ? "," : "."
}

/** A positive decimal string, such as `1450.00`, and its sign. */
const decimalOf = (cell: string, mark: "." | ","): { amount: string; negative: boolean } | undefined => {
  const money = moneyOf(cell)
  if (!money) return undefined
  const thousands = mark === "." ? "," : "."
  const plain = money.value.split(thousands).join("").replace(mark, ".")
  if (!/^\d+(\.\d+)?$/.test(plain)) return undefined
  const amount = plain.replace(/^0+(?=\d)/, "")
  return Number(amount) === 0 ? undefined : { amount, negative: money.negative }
}

interface Statement {
  wallet: EnvelopeRecord
  transactions: EnvelopeRecord[]
}

const walletOf = (id: string, fields: Record<string, unknown>): EnvelopeRecord => ({
  key: `wallet:${id}`,
  type: "wallet",
  external_id: id,
  operation: "upsert",
  fields,
})

const transactionOf = (
  wallet: string,
  id: string,
  fields: Record<string, unknown>,
  report: (message: string) => void,
): EnvelopeRecord => {
  const clip = (name: string, max: number) =>
    typeof fields[name] === "string" && fields[name] !== ""
      ? { [name]: clipped(fields[name] as string, max, `the ${name}`, report) }
      : {}
  const relations: RecordRelation[] = [{ role: "wallet", type: "wallet", external_id: wallet }]
  return {
    key: `transaction:${id}`,
    type: "transaction",
    external_id: id,
    operation: "upsert",
    fields: {
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== "")),
      ...clip("description", TEXT_MAX),
      ...clip("counterparty_name", NAME_MAX),
      ...clip("reference", NAME_MAX),
    },
    relations,
  }
}

const CURRENCY_CODE = /^[A-Z]{3}$/

const csvStatement = (
  text: string,
  { account, currency: given, dateOrder }: StatementOptions,
  report: (message: string, line?: number) => void,
): Statement | undefined => {
  const table = statementTable(text)
  if (!table) {
    report("not a statement (a CSV with a date, a description and an amount): not read")
    return undefined
  }
  const rows = table.rows.filter((row) => row.cells.some((cell) => cell.trim() !== ""))
  // Revolut writes `2026-11-30 10:15:03`: the day is the statement's, its time is not read.
  const dateOf = (row: { cells: string[] }) => table.cell(row, ...DATE, ...DATE_MORE).split(/\s+|T(?=\d)/)[0] ?? ""
  const dates = rows.map(dateOf).filter(Boolean)
  const found = orderOfDates(dates)
  if (found === "both") {
    report("some dates have the day above 12 first and others second: the file is not read")
    return undefined
  }
  if (found !== undefined && dateOrder !== undefined && found !== dateOrder) {
    report(`dateOrder is ${dateOrder} but the file's dates are ${found}: the file is not read`)
    return undefined
  }
  const order = found ?? dateOrder
  if (order === undefined && !needsNoOrder(dates)) {
    report('the dates cannot tell whether the day or the month comes first: pass dateOrder "dmy" or "mdy"')
    return undefined
  }
  const amountName = amountColumn(table.header)
  const moneyCells = rows.flatMap((row) =>
    amountName === undefined ? [table.cell(row, ...DEBIT), table.cell(row, ...CREDIT)] : [table.cell(row, amountName)],
  )
  const mark = markOf(moneyCells.filter(Boolean))
  if (mark === "both") {
    report("some amounts use . and others , for decimals: the file is not read")
    return undefined
  }
  const hasCurrency = CURRENCY.some((one) => table.header.includes(one))
  const fallback = given?.trim().toUpperCase()
  if (!hasCurrency && (fallback === undefined || !CURRENCY_CODE.test(fallback))) {
    report(
      fallback === undefined
        ? 'the statement names no currency: pass currency "EUR" (its ISO 4217 code)'
        : `${given} is no ISO 4217 currency code such as EUR`,
    )
    return undefined
  }
  const walletId = "statement"
  const transactions: EnvelopeRecord[] = []
  const seen = new Map<string, number>()
  let walletCurrency: string | undefined
  for (const row of rows) {
    const at = (message: string) => report(message, row.line)
    const status = table.cell(row, ...STATUS).toLowerCase()
    if (NOT_BOOKED.has(status)) {
      at(`${status}: moved no money, left out`)
      continue
    }
    const day = dayOf(dateOf(row), order)
    if (day === undefined) {
      at(`"${table.cell(row, ...DATE, ...DATE_MORE)}" is not a date: left out`)
      continue
    }
    let money: { amount: string; negative: boolean } | undefined
    if (amountName !== undefined) money = decimalOf(table.cell(row, amountName), mark)
    else {
      const out = decimalOf(table.cell(row, ...DEBIT), mark)
      const into = decimalOf(table.cell(row, ...CREDIT), mark)
      if (out && into) {
        at("both paid out and paid in: left out")
        continue
      }
      // The column says the direction: a bank that writes a debit as -12.50 still means money out.
      money = out ? { amount: out.amount, negative: true } : into ? { amount: into.amount, negative: false } : undefined
    }
    if (!money) {
      at("no amount, or an amount of 0: left out")
      continue
    }
    const currency = (table.cell(row, ...CURRENCY) || fallback || "").toUpperCase()
    if (!CURRENCY_CODE.test(currency)) {
      at(`currency "${currency}" is no ISO 4217 code: left out`)
      continue
    }
    walletCurrency ??= currency
    if (currency !== walletCurrency) {
      at(`in ${currency}, and the account is in ${walletCurrency}: left out`)
      continue
    }
    const description = table.cell(row, ...DESCRIPTION)
    const counterparty = table.cell(row, ...COUNTERPARTY)
    const reference = table.cell(row, ...REFERENCE)
    const direction = money.negative ? "out" : "in"
    const twin = [day, direction, money.amount, currency, description, counterparty, reference].join("\n")
    const index = seen.get(twin) ?? 0
    seen.set(twin, index + 1)
    transactions.push(
      transactionOf(
        walletId,
        hashed("statement:", [twin, String(index)]),
        {
          direction,
          amount: money.amount,
          currency,
          date: day,
          ...(status === "pending" ? { status: "pending" } : {}),
          description,
          counterparty_name: counterparty,
          reference,
        },
        at,
      ),
    )
  }
  return {
    wallet: walletOf(walletId, { name: account, kind: "bank", currency: walletCurrency ?? fallback ?? "" }),
    transactions,
  }
}

interface Node {
  tag: string
  values: Map<string, string>
  children: Node[]
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }

const decoded = (value: string) =>
  value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (/^#x/i.test(name)) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
      if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)))
      return ENTITIES[name.toLowerCase()] ?? whole
    })
    .trim()

/**
 * OFX's elements as a tree. SGML (1.x) leaves a value's element unclosed (`<TRNAMT>-12.50`), XML (2.x) closes it:
 * an element followed by text is a value either way, and an aggregate is closed by its own end tag. An empty element
 * no end tag closes (`<MEMO>` with nothing after it in SGML, `<MEMO/>`) is an empty value, never an aggregate that
 * would swallow the rest of its transaction.
 */
const ofxTree = (text: string): Node => {
  const root: Node = { tag: "", values: new Map(), children: [] }
  const stack: Node[] = [root]
  const body = text.slice(Math.max(0, text.search(/<OFX>/i)))
  const closed = new Set([...body.matchAll(/<\/([A-Za-z0-9.]+)\s*>/g)].map((found) => (found[1] ?? "").toUpperCase()))
  for (const [whole, slash, rawTag = "", rawValue = ""] of body.matchAll(/<(\/?)([A-Za-z0-9.]+)[^>]*>([^<]*)/g)) {
    const tag = rawTag.toUpperCase()
    const top = stack[stack.length - 1] as Node
    if (slash) {
      const at = stack.map(({ tag: one }) => one).lastIndexOf(tag)
      if (at > 0) stack.length = at
      continue
    }
    const value = decoded(rawValue)
    if (/\/>/.test(whole.slice(0, whole.indexOf(">") + 1)) || (value === "" && !closed.has(tag))) continue
    if (value !== "") {
      if (!top.values.has(tag)) top.values.set(tag, value)
      continue
    }
    const node: Node = { tag, values: new Map(), children: [] }
    top.children.push(node)
    stack.push(node)
  }
  return root
}

const all = (node: Node, tag: string): Node[] =>
  node.children.flatMap((child) => (child.tag === tag ? [child, ...all(child, tag)] : all(child, tag)))

const first = (node: Node, tag: string): Node | undefined => all(node, tag)[0]

/** `YYYYMMDD…` as `YYYY-MM-DD`, the day as the bank wrote it: its time and zone are not read, so the day never moves. */
const ofxDay = (value: string | undefined) => {
  const found = /^(\d{4})(\d{2})(\d{2})/.exec(value ?? "")
  return found ? dayOf(`${found[1]}-${found[2]}-${found[3]}`, undefined) : undefined
}

const ofxStatement = (
  statement: Node,
  card: boolean,
  institution: string | undefined,
  report: (message: string) => void,
): Statement | undefined => {
  const from = first(statement, card ? "CCACCTFROM" : "BANKACCTFROM")
  const accountId = from?.values.get("ACCTID")
  const currency = statement.values.get("CURDEF")?.toUpperCase()
  if (!accountId || !currency || !CURRENCY_CODE.test(currency)) {
    report("a statement with no account (ACCTID) or currency (CURDEF): not read")
    return undefined
  }
  const bankId = from?.values.get("BANKID") ?? ""
  const hint = accountId.replace(/[^0-9A-Za-z]/g, "").slice(-4)
  const type = from?.values.get("ACCTTYPE")?.toLowerCase()
  const kind = card || type === "creditline" ? "card" : "bank"
  // Never from the whole ACCTID: a card number's hash is guessed back in milliseconds from its known parts.
  const walletId = hashed("ofx:", [bankId, card ? "card" : (type ?? ""), hint])
  const wallet = walletOf(walletId, {
    name: [institution, card ? "card" : type, `…${hint}`].filter(Boolean).join(" "),
    kind,
    currency,
    ...(institution ? { institution } : {}),
    ...(hint ? { number_hint: hint } : {}),
  })
  const transactions: EnvelopeRecord[] = []
  const fitIds = new Map<string, number>()
  for (const one of all(statement, "STMTTRN")) {
    const value = (tag: string) => one.values.get(tag)
    const payee = first(one, "PAYEE")?.values.get("NAME")
    const given = value("FITID")
    // Some banks give two lines of one statement the same FITID: both are kept, the second numbered.
    const twice = given === undefined ? 0 : (fitIds.get(given) ?? 0)
    if (given !== undefined) fitIds.set(given, twice + 1)
    if (twice > 0) report(`FITID ${given} names ${twice + 1} lines of this statement: each kept`)
    const fitId = twice > 0 ? `${given}#${twice + 1}` : given
    const day = ofxDay(value("DTPOSTED"))
    const money = decimalOf(value("TRNAMT") ?? "", (value("TRNAMT") ?? "").includes(",") ? "," : ".")
    if (!fitId || day === undefined || !money) {
      report(`a transaction with no FITID, DTPOSTED or amount (${fitId ?? value("NAME") ?? "?"}): left out`)
      continue
    }
    const name = value("NAME") ?? payee
    const memo = value("MEMO")
    const foreign = first(one, "CURRENCY")
    const own = foreign?.values.get("CURSYM")?.toUpperCase()
    const rate = Number(foreign?.values.get("CURRATE")?.replace(",", "."))
    // With <CURRENCY>, TRNAMT is in CURSYM and CURRATE turns it into CURDEF; a transaction is in its wallet's currency.
    const converted = own && own !== currency ? (Number(money.amount) * rate).toFixed(2) : undefined
    if (converted !== undefined && !(Number(converted) > 0)) {
      report(`transaction ${fitId} is in ${own} with no rate to ${currency} (CURRATE): left out`)
      continue
    }
    const words = [name, memo, converted === undefined ? undefined : `${money.amount} ${own}`]
    transactions.push(
      transactionOf(
        walletId,
        `${walletId}:${fitId}`,
        {
          direction: money.negative ? "out" : "in",
          amount: converted ?? money.amount,
          currency,
          date: ofxDay(value("DTUSER")) ?? day,
          booked_date: day,
          description: words.filter((part, at, parts) => part && parts.indexOf(part) === at).join(" / "),
          counterparty_name: name,
          reference: value("REFNUM") ?? value("CHECKNUM") ?? value("SRVRTID"),
        },
        report,
      ),
    )
  }
  return { wallet, transactions }
}

/**
 * Bank and card statements as a records envelope: a `wallet` per account and a `transaction` per line, which the
 * store files as proposals for the owner's review. OFX (1.x and 2.x, QFX, QBO) names its accounts, currency and a
 * transaction id (FITID) per line. A CSV is one account, named after the import's: its lines are keyed by their day,
 * amount, direction and words, and two equal lines of a day stay two. Its day and month order is read from its
 * dates, else `dateOrder`; its currency from a column, else `currency`; else the file is refused.
 * @experimental
 */
export const envelopeOfStatements = (
  input: string | readonly ExportFile[],
  options: StatementOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[] } => {
  const { provider, account, batchId } = options
  const read = textsOf(input, "statement.csv", (name) =>
    ["csv", "ofx", "qfx", "qbo", "txt"].some((one) => hasExtension(name, one)),
  )
  const issues: ImportIssue[] = [...read.issues]
  for (const other of read.others) issues.push({ file: other, message: "not a statement: not read" })
  const wallets = new Map<string, EnvelopeRecord>()
  const transactions = new Map<string, EnvelopeRecord>()
  for (const file of read.files) {
    const report = (message: string, line?: number) =>
      issues.push({ file: file.name, ...(line === undefined ? {} : { line }), message })
    let statements: Statement[] = []
    if (isOfx(file.text)) {
      const tree = ofxTree(file.text)
      const institution = first(tree, "FI")?.values.get("ORG")
      const bank = all(tree, "STMTRS").map((one) => ofxStatement(one, false, institution, report))
      const cards = all(tree, "CCSTMTRS").map((one) => ofxStatement(one, true, institution, report))
      if (bank.length + cards.length === 0)
        report("an OFX file with no bank or card statement (STMTRS, CCSTMTRS): not read")
      statements = [...bank, ...cards].filter((one) => one !== undefined)
    } else {
      const one = csvStatement(file.text, options, report)
      if (one) statements = [one]
    }
    for (const { wallet, transactions: lines } of statements) {
      const held = wallets.get(wallet.external_id)
      if (held && held.fields?.currency !== wallet.fields?.currency) {
        report(
          `the account is in ${held.fields?.currency} in an earlier file and in ${wallet.fields?.currency} here: ` +
            "this statement is not read; import each account into an account of its own",
        )
        continue
      }
      wallets.set(wallet.external_id, wallet)
      // An OFX line repeated by an overlapping download is one line: FITID names it.
      for (const line of lines) transactions.set(line.external_id, line)
    }
  }
  return {
    envelope: {
      schema_version: 1,
      source: { provider, account, batch_id: batchId },
      records: [...wallets.values(), ...transactions.values()],
    },
    issues,
  }
}
