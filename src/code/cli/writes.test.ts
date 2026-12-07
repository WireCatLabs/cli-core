import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { describeProgram } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { afterEach, describe, expect, it } from "vitest"
import { provide } from "../../cli/context.js"
import { commandPermissions, unknownPermissionIssues } from "../../cli/permission-keys.js"
import { toolsFromCommands } from "../../mcp/agent.js"
import type { AppIdentity } from "../../ports/app.js"
import { SendJournal, sendsPathFor } from "../../sends/journal.js"
import type { Level } from "../../sends/permissions.js"
import { type MessageStore, openStore } from "../../store/store.js"
import { syncCode } from "../sync.js"
import { exampleCodeRows, type FakeCodeRepository, fakeCodeSource } from "../testing/index.js"
import { CODE_WRITES, type CodeChangeFields, type CodeWriter, type CodeWriteTarget } from "../writer.js"
import { addCodeCommands } from "./index.js"

const APP: AppIdentity = {
  command: "gthb",
  appName: "example-code-cli",
  envPrefix: "GTHB",
  description: "synthetic",
  version: "1.0.0",
}
const ACCOUNT = { provider: "github", account: "acme" }
const NOW = Date.UTC(2026, 0, 20, 12)
const DAY = Date.UTC(2026, 0, 15)

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Answer = Record<string, unknown> & { items: Record<string, unknown>[]; item: Record<string, unknown> }

/** The examples, with a thread on the open pull request #4: a line comment and a reply to it. */
const rowsWithThread = (): FakeCodeRepository[] => {
  const rows = exampleCodeRows()
  const open = rows[0]?.changes?.find((one) => one.change.externalId === "pr-4")
  const line = { kind: "line" as const, on: { type: "change" as const, externalId: "pr-4" }, path: "src/theme.css" }
  open?.comments?.push(
    { ...line, externalId: "2001", body: "Example: name the colour", line: 3, createdAt: DAY },
    { ...line, externalId: "2002", body: "Example: done", line: 3, replyTo: "2001", createdAt: DAY + 1 },
  )
  return rows
}

interface Sent {
  write: string
  target: CodeWriteTarget
  body?: string
  comment?: string
  fields?: CodeChangeFields
}

const fakeWriter = () => {
  const sent: Sent[] = []
  let fault: CliError | undefined
  const take = (one: Sent) => {
    sent.push(one)
    const failing = fault
    fault = undefined
    if (failing) throw failing
  }
  const writer: CodeWriter & { sent: Sent[]; failNext: (error: CliError) => void } = {
    provider: "github",
    writes: CODE_WRITES,
    sent,
    failNext: (error) => {
      fault = error
    },
    comment: async (target, body) => {
      take({ write: "comment", target, body })
      return { url: "https://example.com/c/1", comment: { externalId: "3001", body } }
    },
    reply: async (target, comment, body) => {
      take({ write: "reply", target, comment, body })
      return { url: null, comment: { externalId: "3002", body, inReplyTo: comment } }
    },
    updateChange: async (target, fields) => {
      take({ write: "update", target, fields })
      return { url: null, change: { status: fields.status ?? target.status, labels: [], assignees: [] } }
    },
  }
  return writer
}

const setup = async (permissions: Record<string, Level> = {}) => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-writes-")), "store.db") })
  opened.push(store)
  await syncCode(fakeCodeSource({ repositories: rowsWithThread() }), store, ACCOUNT, { now: NOW })
  const writer = fakeWriter()
  const home = mkdtempSync(join(tmpdir(), "code-journal-"))
  const env = { HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, GTHB_STATE_DIR: home }
  const program = (mounted = true) => {
    const root = new Command("gthb")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
      .option("--yes")
      .option("--dry-run")
    addCodeCommands(root, {
      app: APP,
      open: async () => ({
        account: ACCOUNT,
        store,
        codeWrites: () => ({
          writer,
          app: APP,
          env,
          settings: () => ({ profile: "work", permissions, permissionSources: {}, sendsPerHour: 0 }),
        }),
      }),
      words: { one: "pull request", many: "pulls" },
      ...(mounted ? { writes: CODE_WRITES } : {}),
    })
    return root
  }
  const cli = async (...args: string[]): Promise<Answer> => {
    let data = ""
    const root = program()
    provide(root, { streams: { data: (text: string) => (data += text), diagnostic: () => {} } } as never)
    await root.parseAsync([...args, "--json"], { from: "user" })
    return JSON.parse(data) as Answer
  }
  const journal = () => new SendJournal(sendsPathFor(APP, "work", env)).entries()
  return { cli, writer, journal, program, store }
}

const ALLOWED: Record<string, Level> = {
  "pulls.update": "allow",
  "pulls.comments.create": "allow",
  "pulls.comments.reply": "allow",
}

describe("code write commands", () => {
  it("exist only when the CLI passes the writes, as MCP writes with known keys", async () => {
    const { program } = await setup()
    const names = (root: Command, ...path: string[]) =>
      path
        .reduce<Command | undefined>((at, name) => at?.commands.find((one) => one.name() === name), root)
        ?.commands.map((one) => one.name())
    expect(names(program(false), "pulls")).not.toContain("update")
    expect(names(program(), "pulls")).toContain("update")
    expect(names(program(), "pulls", "comments")).toEqual(["create", "reply"])
    const tools = toolsFromCommands(describeProgram(program()))
    for (const command of ["pulls update", "pulls comments create", "pulls comments reply"])
      expect(tools.find((tool) => tool.command === command)?.writes).toBe(true)
    const settings = { configPath: "/config.toml", profile: "work", permissions: ALLOWED, permissionSources: {} }
    expect(unknownPermissionIssues(program(), settings, "gthb", commandPermissions())).toEqual([])
  })

  it("every write is denied until the owner turns its own key on, and nothing is sent", async () => {
    const { cli, writer, journal } = await setup({ pulls: "allow" })
    for (const args of [
      ["pulls", "comments", "create", "acme/app#4", "--text", "Example"],
      ["pulls", "comments", "reply", "acme/app#4", "2001", "--text", "Example"],
      ["pulls", "update", "acme/app#4", "--status", "closed"],
    ])
      await expect(cli(...args)).rejects.toMatchObject({ code: "permission_error" })
    expect(writer.sent).toEqual([])
    expect(journal().every((entry) => entry.outcome !== "sent")).toBe(true)
  })

  it("a comment goes to the change the copy holds, once, journaled under its key", async () => {
    const { cli, writer, journal } = await setup(ALLOWED)
    const done = await cli("pulls", "comments", "create", "acme/app#4", "--text", "Example: looks good")
    expect(done.item).toMatchObject({
      change: { repository: "acme/app", number: 4, title: "Add a dark theme" },
      comment: { external_id: "3001", body: "Example: looks good" },
    })
    expect(done.item.untrusted).toContain("comment.body")
    expect(writer.sent).toEqual([
      {
        write: "comment",
        target: expect.objectContaining({ repositoryName: "acme/app", change: "pr-4", number: 4 }),
        body: "Example: looks good",
      },
    ])
    expect(journal()).toEqual([
      expect.objectContaining({ outcome: "sent", key: "pulls.comments.create", operationId: done.item.operation_id }),
    ])
  })

  it("a reply answers the line comment that starts its thread; a reply or a conversation comment is refused", async () => {
    const { cli, writer } = await setup(ALLOWED)
    const done = await cli("pulls", "comments", "reply", "acme/app#4", "2001", "--text", "Example: fixed")
    expect(done.item).toMatchObject({ comment: { external_id: "3002", in_reply_to: "2001" } })
    await expect(cli("pulls", "comments", "reply", "acme/app#4", "2002", "--text", "x")).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringContaining("reply to 2001"),
      details: { sent: false, thread: "2001" },
    })
    await expect(cli("pulls", "comments", "reply", "acme/app#4", "comment-2", "--text", "x")).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringContaining("no threads"),
    })
    await expect(cli("pulls", "comments", "reply", "acme/app#4", "9999", "--text", "x")).rejects.toMatchObject({
      details: { reason: "code.reference", sent: false },
    })
    expect(writer.sent.map((one) => one.write)).toEqual(["reply"])
  })

  it("update sends only what is named; what cannot change is refused before anything is sent", async () => {
    const { cli, writer } = await setup(ALLOWED)
    const done = await cli(
      "pulls",
      "update",
      "acme/app#4",
      "--status",
      "Closed",
      "--add-label",
      "bug",
      "--add-label",
      "bug",
      "--remove-assignee",
      "ana",
    )
    expect(done.item).toMatchObject({ change: { status: "closed" } })
    expect(writer.sent[0]?.fields).toEqual({ status: "closed", addLabels: ["bug"], removeAssignees: ["ana"] })
    const refused = [
      [["acme/app#1", "--status", "closed"], "merged"],
      [["acme/app#4", "--status", "draft"], "open or closed"],
      [["acme/app#4", "--add-label", "bug", "--remove-label", "Bug"], "both added and taken away"],
      [["acme/app#4"], "nothing would change"],
      [["acme/app#99", "--status", "closed"], "run sync"],
      [["acme/other#4", "--status", "closed"], "run sync"],
      [["chat:telegram/me/1", "--status", "closed"], "names a"],
    ] as const
    for (const [args, message] of refused)
      await expect(cli("pulls", "update", ...args)).rejects.toMatchObject({
        code: "validation_error",
        message: expect.stringContaining(message),
        details: { sent: false },
      })
    await expect(cli("pulls", "comments", "create", "acme/app#4", "--text", "  ")).rejects.toMatchObject({
      message: expect.stringContaining("never empty"),
    })
    expect(writer.sent).toHaveLength(1)
  })

  it("a repository the copy stopped covering, or one named by its id, is never written to", async () => {
    for (const status of ["out-of-scope", "inaccessible"] as const) {
      const { cli, writer, store } = await setup(ALLOWED)
      await store.code.setStatus(ACCOUNT, "repo-1", status, NOW)
      await expect(cli("pulls", "comments", "create", "acme/app#4", "--text", "x")).rejects.toMatchObject({
        code: "validation_error",
        message: expect.stringContaining("no longer in this profile's copy"),
        details: { sent: false },
      })
      expect(writer.sent).toEqual([])
    }
    const { cli, writer } = await setup(ALLOWED)
    await expect(cli("pulls", "comments", "create", "repo-1#4", "--text", "x")).rejects.toMatchObject({
      details: { reason: "code.reference", sent: false },
    })
    expect(writer.sent).toEqual([])
  })

  it("--dry-run shows the target and the change, names a denied key, and sends nothing", async () => {
    const { cli, writer } = await setup()
    const previewed = await cli("pulls", "update", "acme/app#4", "--status", "closed", "--dry-run")
    expect(previewed.item).toMatchObject({
      preview: true,
      plan: {
        target: { repository: "acme/app", number: 4, status: "open" },
        changes: [{ field: "status", from: "open", to: "closed" }],
        refused_by: ["pulls.update"],
      },
    })
    const reply = await cli("pulls", "comments", "reply", "acme/app#4", "2001", "--text", "x", "--dry-run")
    expect(reply.item).toMatchObject({ plan: { target: { comment: "2001", path: "src/theme.css", line: 3 } } })
    expect(writer.sent).toEqual([])
  })

  it("at ask the write needs the owner's yes", async () => {
    const { cli, writer } = await setup({ "pulls.comments.create": "ask" })
    await expect(cli("pulls", "comments", "create", "acme/app#4", "--text", "x")).rejects.toMatchObject({
      code: "confirmation_required",
    })
    expect(writer.sent).toEqual([])
    await cli("pulls", "comments", "create", "acme/app#4", "--text", "x", "--yes")
    expect(writer.sent).toHaveLength(1)
  })

  it("a lost answer is outcome_unknown and journaled; a write made in part says not to write it again", async () => {
    const { cli, writer, journal } = await setup(ALLOWED)
    writer.failNext(new CliError("outcome_unknown", "the answer was lost"))
    await expect(cli("pulls", "comments", "create", "acme/app#4", "--text", "x")).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining("look at the pull request before writing again"),
      details: { operation_id: expect.any(String) },
    })
    expect(journal()).toEqual([expect.objectContaining({ outcome: "outcome_unknown", key: "pulls.comments.create" })])
    writer.failNext(new CliError("invalid_response", "the host dropped the label bug", { sent: true }))
    await expect(cli("pulls", "update", "acme/app#4", "--add-label", "bug")).rejects.toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("do not write it again"),
      details: { sent: true },
    })
    expect(writer.sent).toHaveLength(2)
  })
})
