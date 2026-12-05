import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { describeProgram, metaOf } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { afterEach, describe, expect, it } from "vitest"
import { provide } from "../../cli/context.js"
import { rememberAccount } from "../../cli/messenger/accounts.js"
import { commandPermissions } from "../../cli/permission-keys.js"
import { preview } from "../../cli/preview.js"
import { toolsFromCommands } from "../../mcp/agent.js"
import type { AppIdentity } from "../../ports/app.js"
import type { Level } from "../../sends/permissions.js"
import { type MessageStore, openStore } from "../../store/store.js"
import { fakeContentPublisher, fakeContentSource } from "../testing/index.js"
import { CONTENT_WRITE_DEFAULTS, CONTENT_WRITE_KEYS, type ContentPublishing, contentAlsoChecks } from "../writer.js"
import { createPost } from "../writes.js"
import { addContentCommands } from "./index.js"

const APP: AppIdentity = {
  command: "social",
  appName: "example-social-cli",
  envPrefix: "SOCIAL",
  description: "synthetic",
  version: "1.0.0",
}
const ACCOUNT = { provider: "fake-social", account: "member-1" }
const NOW = Date.UTC(2026, 11, 5)
const CHANNEL: ContentPublishing = { visibility: ["connections", "public"], attachments: ["link", "image", "video"] }

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Answer = { item: Record<string, unknown>; items: Record<string, unknown>[] }

const REQUIRED: ContentPublishing = { ...CHANNEL, visibilityRequired: true }

const mount = (
  root: Command,
  open: Parameters<typeof addContentCommands>[1]["open"],
  publishes: ContentPublishing = CHANNEL,
) => addContentCommands(root, { app: APP, open, publishes, now: () => NOW })

const setup = async (
  permissions: Record<string, Level> = {},
  extraEnv: Record<string, string> = {},
  publishes: ContentPublishing = CHANNEL,
) => {
  const home = mkdtempSync(join(tmpdir(), "content-publish-"))
  const store = await openStore({ path: join(home, "store.db") })
  opened.push(store)
  const channel = fakeContentPublisher({ clock: () => NOW })
  const env = { HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, SOCIAL_STATE_DIR: home, ...extraEnv }
  const files = mkdtempSync(join(tmpdir(), "content-files-"))
  const file = (name: string, text: string) => {
    const path = join(files, name)
    writeFileSync(path, text)
    return path
  }
  const questions: string[] = []
  const run = async (args: string[], answer?: string) => {
    let data = ""
    const root = new Command("social")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
      .option("--yes")
      .option("--dry-run")
    mount(
      root,
      async () => ({
        account: ACCOUNT,
        store,
        env,
        publishes: () => ({
          publisher: channel.publisher,
          app: APP,
          env,
          settings: () => ({ profile: "work", permissions, permissionSources: {} }),
        }),
      }),
      publishes,
    )
    const asks =
      answer === undefined
        ? {}
        : {
            answer: async (question: string) => {
              questions.push(question)
              return answer
            },
          }
    provide(root, {
      streams: { data: (text: string) => (data += text), diagnostic: () => {} },
      env,
      ...asks,
    } as never)
    await root.parseAsync(answer === undefined ? [...args, "--json"] : args, { from: "user" })
    return data
  }
  const cli = async (...args: string[]): Promise<Answer> => JSON.parse(await run(args)) as Answer
  const answering = (answer: string, ...args: string[]) => run(args, answer)
  return { cli, answering, questions, channel, store, env, file, files }
}

describe("a channel that publishes on create", () => {
  it("publishes once at the narrowest visibility, keeps the channel's answer, and lists it from the copy", async () => {
    const { cli, channel, file } = await setup()
    const text = file("post.md", "Version 2 is out (finally) #release")
    const made = (await cli("posts", "create", "--text-file", text, "--yes")).item as {
      operation_id: string
      post: { external_id: string; status: string; visibility: string; excerpt: string }
    }
    expect(made.post).toMatchObject({ status: "published", visibility: "connections" })
    expect(made.operation_id).toBeTruthy()
    expect(channel.requests).toEqual(["publish"])
    expect(channel.posts.get(made.post.external_id)).toMatchObject({ body: "Version 2 is out (finally) #release" })
    const listed = (await cli("posts", "list")).items
    expect(listed.map((one) => one.external_id)).toEqual([made.post.external_id])
    expect((await cli("posts", "show", made.post.external_id)).item).toMatchObject({
      visibility: "connections",
      excerpt: "Version 2 is out (finally) #release",
    })
    await cli("posts", "create", "--text-file", text, "--visibility", "public", "--yes")
    expect([...channel.posts.values()].map((one) => one.visibility)).toEqual(["connections", "public"])
  })

  it("takes the text inline with --text, and refuses --text with --text-file before anything opens", async () => {
    const { cli, channel, file } = await setup()
    const made = (await cli("posts", "create", "--text", "Version 2 is out (finally) #release", "--yes")).item as {
      post: { external_id: string }
    }
    expect(channel.posts.get(made.post.external_id)).toMatchObject({ body: "Version 2 is out (finally) #release" })
    const both = cli("posts", "create", "--text", "A", "--text-file", file("post.md", "B"), "--yes")
    await expect(both).rejects.toMatchObject({
      code: "validation_error",
      details: { reason: "content.text-twice" },
      message: expect.stringMatching(/--text .*--text-file/),
    })
    await expect(cli("posts", "create", "--yes")).rejects.toMatchObject({
      message: expect.stringMatching(/--text or --text-file/),
    })
    expect(channel.requests).toEqual(["publish"])
  })

  it("a channel with no default visibility refuses a post without --visibility, listing the values", async () => {
    const { cli, channel } = await setup({}, {}, REQUIRED)
    await expect(cli("posts", "create", "--text", "Example", "--yes")).rejects.toMatchObject({
      code: "validation_error",
      details: { reason: "content.visibility", param: "--visibility", values: ["connections", "public"] },
      message: expect.stringMatching(/connections or public/),
    })
    expect(channel.requests).toEqual([])
    const made = (await cli("posts", "create", "--text", "Example", "--visibility", "public", "--yes")).item as {
      post: { visibility: string }
    }
    expect(made.post.visibility).toBe("public")
  })

  it("--dry-run shows the post's visibility and sends nothing; a required one missing fails there", async () => {
    const plan = async (channel: ContentPublishing, ...args: string[]) => {
      const { cli, channel: fake } = await setup({}, {}, channel)
      const answer = (await cli("posts", "create", "--text", "Example", ...args, "--dry-run")).item
      expect(fake.requests).toEqual([])
      return answer
    }
    expect(await plan(CHANNEL)).toMatchObject({ plan: { changes: [{ field: "visibility", to: "connections" }] } })
    expect(await plan(REQUIRED, "--visibility", "public")).toMatchObject({
      plan: { changes: [{ field: "visibility", to: "public" }] },
    })
    await expect(plan(REQUIRED)).rejects.toMatchObject({ details: { reason: "content.visibility" } })
    await expect(plan(CHANNEL, "--title", "A")).rejects.toMatchObject({ details: { param: "--title" } })
    await expect(plan(CHANNEL, "--at-time", "2027-01-01")).rejects.toMatchObject({ details: { param: "--at-time" } })
  })

  it("help says a required visibility is required, and its examples name one", () => {
    const root = new Command("social")
    mount(root, () => Promise.reject(new Error("not opened")), REQUIRED)
    const create = root.commands[0]?.commands.find((one) => one.name() === "create")
    if (!create) throw new Error("no posts create")
    expect(create.options.find((one) => one.long === "--visibility")?.description).toMatch(/required/)
    const examples = metaOf(create).examples ?? []
    expect(examples.length).toBeGreaterThan(0)
    expect(examples.filter((line) => !line.includes("--visibility"))).toEqual([])
  })

  it("carries one link, image or video, and refuses a wrong mix before the question", async () => {
    const { cli, channel, file, files } = await setup()
    const text = file("post.md", "Example")
    const image = file("a.png", "not really a picture")
    const video = file("a.mp4", "not really a video")
    await cli("posts", "create", "--text-file", text, "--link", "https://example.com/a", "--title", "A", "--yes")
    await cli("posts", "create", "--text-file", text, "--photo", image, "--photo-alt", "An example", "--yes")
    await cli("posts", "create", "--video", video, "--yes")
    expect([...channel.posts.values()].map((one) => one.link ?? one.media)).toEqual([
      { url: "https://example.com/a", title: "A" },
      { kind: "image", path: image, alt: "An example", externalId: "fake-social-file-2" },
      { kind: "video", path: video, externalId: "fake-social-file-4" },
    ])
    const refused = [
      ["--photo", image, "--video", video],
      ["--link", "https://example.com/a", "--photo", image],
      ["--title", "A"],
      ["--photo-alt", "An example"],
      ["--photo", join(files, "missing.png")],
      ["--link", "ftp://example.com/a", "--title", "A"],
      ["--link", "https://example.com/a"],
      ["--visibility", "everyone"],
    ]
    for (const args of refused)
      await expect(cli("posts", "create", "--text-file", text, ...args, "--yes")).rejects.toMatchObject({
        code: "validation_error",
      })
    await expect(cli("posts", "create", "--yes")).rejects.toMatchObject({ details: { reason: "content.empty" } })
    await expect(cli("posts", "create", "--text-file", text, "--at-time", "2027-01-01", "--yes")).rejects.toMatchObject(
      { details: { reason: "content.write-unsupported", param: "--at-time" } },
    )
    expect(channel.requests).toEqual(["publish", "upload", "publish", "upload", "publish"])
  })

  it("an upload that fails publishes nothing and is a plain failure, never outcome_unknown", async () => {
    const { cli, channel, file } = await setup()
    channel.failNext(503)
    await expect(
      cli("posts", "create", "--text-file", file("post.md", "Example"), "--photo", file("a.png", "x"), "--yes"),
    ).rejects.toMatchObject({ code: "provider_error", details: { sent: false } })
    expect(channel.requests).toEqual(["upload"])
    channel.publisher.prepare = async () => {
      throw new CliError("outcome_unknown", "the upload got no answer")
    }
    await expect(
      cli("posts", "create", "--text-file", file("post.md", "Example"), "--photo", file("a.png", "x"), "--yes"),
    ).rejects.toMatchObject({ code: "provider_error", details: { sent: false } })
    expect(channel.requests).toEqual(["upload"])
  })

  it("shows what goes out above the question, made terminal-safe, and a no sends nothing", async () => {
    const { answering, questions, channel, file } = await setup()
    const text = file("post.md", "Hello\u001b[2K world\nsecond line")
    await expect(
      answering("n", "posts", "create", "--text-file", text, "--link", "https://example.com/a", "--title", "A"),
    ).rejects.toMatchObject({ code: "cancelled" })
    expect(questions[0]).toContain("visibility connections")
    expect(questions[0]).toContain("link https://example.com/a")
    expect(questions[0]).toContain("text: Hello")
    expect(questions[0]).not.toContain("\u001b")
    expect(questions[0]).toMatch(/posts\.create/)
    expect(channel.requests).toEqual([])
  })

  it("never sends a create twice: a lost answer or a 5xx is outcome_unknown, a 4xx a refusal, and the copy holds none", async () => {
    const { cli, channel, file } = await setup()
    const text = file("post.md", "Example")
    channel.loseNextAnswer()
    await expect(cli("posts", "create", "--text-file", text, "--yes")).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringMatching(/feed/),
    })
    channel.failNext(503)
    await expect(cli("posts", "create", "--text-file", text, "--yes")).rejects.toMatchObject({
      code: "outcome_unknown",
    })
    channel.failNext(422)
    await expect(cli("posts", "create", "--text-file", text, "--yes")).rejects.toMatchObject({
      code: "validation_error",
    })
    expect(channel.requests).toEqual(["publish", "publish", "publish"])
    expect((await cli("posts", "list")).items).toEqual([])
  })

  it("deletes for good only with --allow-delete; the copy marks it deleted, and a post gone answers as deleted", async () => {
    const { cli, channel, file } = await setup()
    const id = (
      (await cli("posts", "create", "--text-file", file("post.md", "Example"), "--yes")).item as {
        post: { external_id: string }
      }
    ).post.external_id
    await expect(cli("posts", "delete", id, "--yes")).rejects.toMatchObject({
      details: { reason: "content.write-unsupported", param: "--allow-delete" },
    })
    expect((await cli("posts", "delete", id, "--allow-delete", "--yes")).item).toMatchObject({ deleted: true })
    expect(channel.posts.size).toBe(0)
    expect((await cli("posts", "show", id)).item).toMatchObject({ deleted: true })
    await expect(cli("posts", "delete", id, "--allow-delete", "--yes")).rejects.toMatchObject({ code: "not_found" })
    expect(channel.requests).toEqual(["publish", "remove"])
  })

  it("refuses update, publish --at-time and unpublish with the reason, and mounts no sync or remote read", async () => {
    const { cli, channel } = await setup()
    for (const args of [
      ["update", "1", "--title", "A"],
      ["publish", "1", "--at-time", "2027-01-01T09:00:00Z"],
      ["unpublish", "1"],
    ])
      await expect(cli("posts", ...args)).rejects.toMatchObject({
        code: "validation_error",
        details: { reason: "content.write-unsupported" },
      })
    const root = new Command("social")
    mount(root, () => Promise.reject(new Error("not opened")))
    expect(root.commands.map((one) => one.name())).toEqual(["posts"])
    expect(root.commands[0]?.commands.map((one) => one.name()).sort()).toEqual([
      "create",
      "delete",
      "list",
      "publish",
      "search",
      "show",
      "unpublish",
      "update",
    ])
    expect(channel.requests).toEqual([])
  })

  it("asks: no terminal and no --yes is confirmation_required, and nothing is sent", async () => {
    const { cli, channel, file } = await setup()
    await expect(cli("posts", "create", "--text-file", file("post.md", "Example"))).rejects.toMatchObject({
      code: "confirmation_required",
    })
    expect(channel.requests).toEqual([])
  })

  it("leaves every post write off MCP servers, without being asked to, and keeps the copy's reads", () => {
    const root = new Command("social")
    mount(root, () => Promise.reject(new Error("not opened")))
    const tools = toolsFromCommands(describeProgram(root)).map(({ command }) => command)
    expect(tools.sort()).toEqual(["posts list", "posts search", "posts show"])
  })
})

describe("the keys of a create that publishes", () => {
  const permissions = commandPermissions({
    extra: [...CONTENT_WRITE_KEYS],
    alsoChecks: (path) => contentAlsoChecks(path, { publishesOnCreate: true }),
    defaults: CONTENT_WRITE_DEFAULTS,
  })
  const commandOf = (verb: string) => {
    const root = new Command("social")
    mount(root, () => Promise.reject(new Error("not opened")))
    const found = root.commands[0]?.commands.find((one) => one.name() === verb)
    if (!found) throw new Error(`no posts ${verb}`)
    return found
  }
  const previewed = (verb: string, levels: Record<string, Level> = {}) =>
    preview(
      commandOf(verb),
      { permissions: levels, permissionSources: {}, profile: "work" } as never,
      "social",
      permissions,
    )

  it("--dry-run names posts.create with posts.publish, and posts.delete with posts.delete.force, all checked", () => {
    expect(previewed("create").permission).toMatchObject({
      key: "posts.create",
      also: [{ key: "posts.publish", level: "ask" }],
    })
    expect(previewed("delete").permission).toMatchObject({
      key: "posts.delete",
      also: [{ key: "posts.delete.force", level: "ask" }],
    })
    expect(JSON.stringify(previewed("create").permission)).not.toContain("when")
  })

  it("deny on each key refuses its command with permission_error, in the preview and in the run, sending nothing", async () => {
    for (const [verb, key] of [
      ["create", "posts.create"],
      ["create", "posts.publish"],
      ["delete", "posts.delete"],
      ["delete", "posts.delete.force"],
    ] as const) {
      expect(() => previewed(verb, { [key]: "deny" })).toThrow(expect.objectContaining({ code: "permission_error" }))
      const { cli, channel, store, file } = await setup({ [key]: "deny" })
      await store.content.save(ACCOUNT, "post", [{ externalId: "made-1", status: "published" }], NOW)
      const args =
        verb === "create"
          ? ["posts", "create", "--text-file", file("post.md", "Example"), "--yes"]
          : ["posts", "delete", "made-1", "--allow-delete", "--yes"]
      await expect(cli(...args)).rejects.toMatchObject({ code: "permission_error" })
      expect(channel.requests).toEqual([])
    }
  })
})

describe("SOCIAL_TOKEN with several profiles here", () => {
  it("refuses a write, names the variable and never its value, and lets one profile write", async () => {
    const { cli, channel, env, file } = await setup({}, { SOCIAL_TOKEN: "synthetic-token-value" })
    const text = file("post.md", "Example")
    rememberAccount(APP, "work", "member-1", env)
    await cli("posts", "create", "--text-file", text, "--yes")
    rememberAccount(APP, "home", "member-2", env)
    const refused = cli("posts", "create", "--text-file", text, "--yes")
    await expect(refused).rejects.toMatchObject({
      code: "configuration_error",
      details: { reason: "session.shared-token", profiles: ["home", "work"] },
      message: expect.stringContaining("SOCIAL_TOKEN"),
    })
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining("synthetic-token-value") })
    expect(channel.requests).toEqual(["publish"])
  })
})

describe("a draft-first writer", () => {
  it("is refused a link, a file and a visibility instead of dropping them", async () => {
    const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "content-draft-")), "store.db") })
    opened.push(store)
    const source = fakeContentSource({ rows: {}, clock: () => NOW })
    const context = {
      store,
      account: ACCOUNT,
      ask: async () => {},
      writes: {
        writer: source.writer,
        app: APP,
        settings: () => ({ profile: "work", permissions: {}, permissionSources: {} }),
      },
    }
    await expect(createPost(context, { body: "Example", visibility: "public" })).rejects.toMatchObject({
      details: { reason: "content.write-unsupported" },
    })
    expect(source.requests).toEqual([])
  })
})
