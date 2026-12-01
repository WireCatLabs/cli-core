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

it("keeps the query that names the profile, so two such pages stay two people, and takes no bare site", () => {
  expect(profileUrlOf("https://www.facebook.com/profile.php?id=1001&fbclid=x")).toBe(
    "https://facebook.com/profile.php?id=1001",
  )
  expect(profileUrlOf("facebook.com/profile.php?id=2002")).not.toBe(profileUrlOf("facebook.com/profile.php?id=1001"))
  expect(profileUrlOf("https://acme-test.org/")).toBeUndefined()
  expect(profileUrlOf("acme-test.org")).toBeUndefined()
})
