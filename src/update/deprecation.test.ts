import { describe, expect, it } from "vitest"
import { fakeRegistry, MEMO_MESSAGE, npmGlobal, pnpmGlobal } from "../../test/deprecation.fixture.js"
import { deprecationLine, installedWireCatClis, latestRelease, wireCatDeprecations } from "./deprecation.js"

const OWN = "@wirecat/tg-cli"

describe("the WireCat CLIs installed beside this one", () => {
  it("**finds them in a pnpm global install**, without this one or a library", () => {
    const script = pnpmGlobal(OWN, { "@wirecat/cli-memo": "0.157.0", "@wirecat/files-cli": "0.3.0" })
    expect(installedWireCatClis(script, OWN).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "@wirecat/cli-memo", version: "0.157.0", remove: "pnpm remove -g @wirecat/cli-memo" },
      { name: "@wirecat/files-cli", version: "0.3.0", remove: "pnpm remove -g @wirecat/files-cli" },
    ])
  })

  it("**finds them in npm's flat global folder, without the library hoisted beside them**", () => {
    const script = npmGlobal(OWN, { "@wirecat/cli-memo": "0.157.0" })
    expect(installedWireCatClis(script, OWN)).toEqual([
      { name: "@wirecat/cli-memo", version: "0.157.0", remove: "npm uninstall -g @wirecat/cli-memo" },
    ])
  })

  it("finds nothing for a checkout, a missing script or no script", () => {
    expect(installedWireCatClis("/home/a/code/tg-cli/dist/bin/tg.js", OWN)).toEqual([])
    expect(installedWireCatClis(undefined, OWN)).toEqual([])
  })
})

describe("what npm says is deprecated", () => {
  it("**names the deprecated ones with npm's message**, this package's own without a removal", async () => {
    const script = pnpmGlobal(OWN, { "@wirecat/cli-memo": "0.157.0", "@wirecat/files-cli": "0.3.0" })
    const registry = fakeRegistry({ "@wirecat/cli-memo": MEMO_MESSAGE, [OWN]: "use wcat" })
    const found = await wireCatDeprecations({ packageName: OWN, version: "1.0.0", fetch: registry.fetch, script })
    expect(found.map(deprecationLine)).toEqual([
      "@wirecat/tg-cli is deprecated on npm: use wcat",
      `@wirecat/cli-memo (installed 0.157.0) is deprecated on npm: ${MEMO_MESSAGE} — \`pnpm remove -g @wirecat/cli-memo\` removes it`,
    ])
    expect(registry.asked.sort()).toEqual(["@wirecat/cli-memo", "@wirecat/files-cli", OWN])
  })

  it("**is silent when npm cannot be reached** or answers something else", async () => {
    const script = pnpmGlobal(OWN, { "@wirecat/cli-memo": "0.157.0" })
    const down = fakeRegistry({ "@wirecat/cli-memo": MEMO_MESSAGE }, { down: true })
    expect(await wireCatDeprecations({ packageName: OWN, version: "1.0.0", fetch: down.fetch, script })).toEqual([])
    expect(await latestRelease(OWN, async () => new Response("not found", { status: 404 }))).toBeUndefined()
    expect(await latestRelease(OWN, async () => new Response("<html>"))).toBeUndefined()
    expect(
      await latestRelease(OWN, async () => new Response(JSON.stringify({ version: "2.0.0", deprecated: "" }))),
    ).toEqual({
      version: "2.0.0",
    })
  })
})
