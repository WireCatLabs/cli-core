import { expect, it } from "vitest"
import { profileUrlOf } from "./profile-url.js"

it("reads one profile page however it is spelled, and nothing that is no web address", () => {
  const one = "https://linkedin.com/in/mira-kovac"
  expect(profileUrlOf("https://www.LinkedIn.com/in/Mira-Kovac/?trk=people#top")).toBe(one)
  expect(profileUrlOf("http://linkedin.com/in/mira-kovac//")).toBe(one)
  expect(profileUrlOf(" linkedin.com/in/mira-kovac ")).toBe(one)
  expect(profileUrlOf("mailto:mira@acme-test.org")).toBeUndefined()
  expect(profileUrlOf("Mira Kovac")).toBeUndefined()
})
