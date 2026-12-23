import { expect, it } from "vitest"
import { fileTextOf } from "./file-text.js"

const latin = (text: string) => Uint8Array.from(text, (one) => one.charCodeAt(0))
const utf8 = (text: string) => new TextEncoder().encode(text)
const utf16 = (text: string, mark = true) => Buffer.from(`${mark ? "\uFEFF" : ""}${text}`, "utf16le")
const refused = { code: "validation_error", details: { reason: "file.encoding-unknown", path: "a.csv" } }
const thrown = (work: () => unknown) => {
  try {
    return work()
  } catch (error) {
    return error
  }
}
const OFX = "OFXHEADER:100\r\nDATA:OFXSGML\r\nENCODING:USASCII\r\nCHARSET:1252\r\n\r\n<OFX><NAME>José Muñoz"

it("reads UTF-8 with and without a mark, and UTF-16 by its mark", () => {
  expect(fileTextOf(utf8("José, Пётр"), "a.csv")).toBe("José, Пётр")
  expect(fileTextOf(utf8("\uFEFFJosé"), "a.csv")).toBe("José")
  expect(fileTextOf(utf16("José, Пётр"), "a.csv")).toBe("José, Пётр")
  expect(fileTextOf(new Uint8Array(), "a.csv")).toBe("")
})

it("reads the encoding an OFX header or an XML declaration names", () => {
  expect(fileTextOf(latin(OFX), "a.ofx")).toBe(OFX)
  const xml = '<?xml version="1.0" encoding="ISO-8859-1"?><calls name="José"/>'
  expect(fileTextOf(latin(xml), "a.xml")).toBe(xml)
})

it("reads UTF-8 under a header that names another encoding, as banks write it", () => {
  expect(fileTextOf(utf8(OFX), "a.ofx")).toBe(OFX)
})

it("**refuses text in an encoding nothing names**, never replacing a letter", () => {
  const cp1251 = Uint8Array.from([0xcf, 0xb8, 0xf2, 0xf0])
  for (const bytes of [cp1251, latin("name\nJosé"), utf16("name,city", false), utf16("name").subarray(0, 7)])
    expect(thrown(() => fileTextOf(bytes, "a.csv"))).toMatchObject(refused)
  expect(thrown(() => fileTextOf(latin(OFX.replace("1252", "9999")), "a.csv"))).toMatchObject(refused)
})
