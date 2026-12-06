import { expect, it } from "vitest"
import { chunkHash } from "../conversations/chunks.js"
import { messagePassage } from "./message-vectors.js"

// Pinned from the code before the formatter was shared: a changed byte here re-embeds every stored message.
const PINNED = [
  {
    zone: "UTC",
    message: {
      text: "уйдёт в 9:40",
      chatTitle: "Поездка",
      senderName: "Anna",
      sentAt: Date.UTC(2026, 10, 20, 23, 59, 59),
    },
    passage: "Поездка · Anna · 2026-11-20\nуйдёт в 9:40",
    hash: "504518a3a1bf9a0b7ec3f6e00acf3d738633837365ac3bbffea64919c40fc9e8",
  },
  {
    zone: "Europe/Madrid",
    message: { text: "cat", chatTitle: " Team ", senderName: null, sentAt: Date.UTC(2026, 10, 20, 23, 0, 0) },
    passage: "Team · 2026-11-21\ncat",
    hash: "eb3f50e1bd6389629c0638bce5c8b3e813076701d7115fae2ff48dd21abc090d",
  },
  {
    zone: "Europe/Madrid",
    message: { text: "dst", chatTitle: null, senderName: "  ", sentAt: Date.UTC(2026, 2, 29, 0, 59, 59) },
    passage: "2026-03-29\ndst",
    hash: "a034fad225b96bef2fe1dc3f285904e7fdd4ac5ae36feab9795c5db92d148202",
  },
  {
    zone: "America/Los_Angeles",
    message: { text: "", chatTitle: "   ", senderName: "Bo", sentAt: Date.UTC(2026, 0, 1, 7, 59, 0) },
    passage: "Bo · 2025-12-31\n",
    hash: "7f9b7133ee620ea966315a9ecc023db087dfd58930b1d21debd7fe0357b6c08d",
  },
  {
    zone: "Asia/Kolkata",
    message: { text: "x\ny", chatTitle: "Chat", senderName: "Bo", sentAt: Date.UTC(2026, 5, 30, 18, 30, 0) },
    passage: "Chat · Bo · 2026-07-01\nx\ny",
    hash: "70ec4d2b86b809029ed8f4aaec13d836ee1206cf80e40bc471c5a516db0000f9",
  },
]

it("keeps every passage and hash byte for byte, so no stored message is embedded again", () => {
  for (const { zone, message, passage, hash } of [...PINNED, ...PINNED]) {
    expect(messagePassage(message, zone)).toBe(passage)
    expect(chunkHash(passage)).toBe(hash)
  }
})
