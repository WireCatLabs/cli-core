import { readFileSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import {
  adaptOpenApi,
  definitionsGenerator,
  generate,
  type ManifestOperation,
  manifestGenerator,
  type SchemaNode,
  schemaProblems,
  wpJsonToOpenApi,
} from "@wirecat/cli-base/codegen"
import type { ApiCommandInput } from "../../src/cli/bot/api.js"
import type { ServiceApiManifest } from "../../src/cli/service-api-manifest.js"

// The routes of posts, pages, tags, categories and users from a plain WordPress 6.9.4 (see wp-json/LICENSE).
const index = JSON.parse(readFileSync(new URL("./wp-json/wp-json-content.json", import.meta.url), "utf8"))

const LISTS = new Set(["getWpV2Posts", "getWpV2Pages", "getWpV2Tags", "getWpV2Categories", "getWpV2Users"])

const files = (() => {
  const { document } = wpJsonToOpenApi(index, { namespaces: ["wp/v2"], site: "example.com", version: "6.9.4" })
  return generate(
    adaptOpenApi(document),
    [manifestGenerator({ path: "manifest.ts" }), definitionsGenerator({ path: "definitions.ts" })],
    { banner: [] },
  )
})()

const generated = (name: "operations" | "definitions"): unknown => {
  const content = files.find((one) => one.path === (name === "operations" ? "manifest.ts" : "definitions.ts"))?.content
  const start = (content ?? "").indexOf("=", (content ?? "").indexOf(`export const ${name}`)) + 1
  const end = (content ?? "").indexOf("\n\nexport const", start)
  return JSON.parse((content ?? "").slice(start, end < 0 ? undefined : end))
}

const definitions = generated("definitions") as Record<string, SchemaNode>

/**
 * The generated API manifest of those routes, as a WordPress CLI's `pnpm generate` writes it. Collections page by
 * `page` and `per_page`, the answer itself the list: what cli-base's wp-json overrides set on every collection read.
 */
export const wordpressApi = (): ServiceApiManifest => {
  const operations = (generated("operations") as ManifestOperation[]).map((one) =>
    LISTS.has(one.id)
      ? {
          ...one,
          pagination: {
            style: "page" as const,
            page: { in: "query" as const, name: "page" },
            limit: { in: "query" as const, name: "per_page" },
            items: "",
            pagesHeader: "x-wp-totalpages",
          } as ManifestOperation["pagination"],
        }
      : one,
  )
  return {
    operations,
    servers: [{ url: "https://{site}/wp-json", variables: { site: { default: "example.com" } } }],
    securitySchemes: { basic: { type: "http", scheme: "basic" } },
    security: [{ basic: [] }],
  }
}

const STATUSES = "publish,future,draft,pending,private,trash"
const per = 100

const ME = { operation: "getWpV2UsersMe", query: { context: "edit", _fields: "capabilities" } }

const posts = (operation: string, type: "post" | "page") => {
  const list = { operation, query: { context: "edit", status: STATUSES, per_page: per, orderby: "id", order: "asc" } }
  return {
    list,
    changes: {
      operation,
      query: { ...list.query, orderby: "modified", modified_after: "{since}" },
      since: "iso",
      keyset: { field: "modified_gmt" },
    },
    ids: { operation, query: { context: "edit", status: STATUSES, per_page: per, orderby: "id", _fields: "id" } },
    get: { operation: `${operation}ById`, path: { id: "{id}" }, query: { context: "edit" } },
    map: {
      externalId: "id",
      type: { value: type },
      title: "title.raw",
      excerpt: "excerpt.raw",
      url: "link",
      slug: "slug",
      status: {
        path: "status",
        map: {
          publish: "published",
          future: "scheduled",
          draft: "draft",
          pending: "pending",
          private: "private",
          trash: "trashed",
        },
      },
      publishedAt: "date_gmt",
      scheduledFor: "date_gmt",
      updatedAt: "modified_gmt",
      version: "modified_gmt",
      authors: "author",
      terms: { all: ["tags", "categories"] },
    },
    body: { path: "content.raw", format: "wp-blocks", fallback: { path: "content.rendered", format: "html" } },
    optional:
      type === "post"
        ? {
            message: "the sign-in may not read every post: a contributor sees its own",
            scope: "edit_others_posts",
            // WordPress leaves others' posts out of a contributor's list without an error: only its rights tell.
            requires: { ...ME, check: "capabilities.edit_others_posts" },
          }
        : {
            message: "the sign-in may not read every page",
            scope: "edit_others_pages",
            requires: { ...ME, check: "capabilities.edit_others_pages" },
            // An author's or contributor's list of pages with a private status is refused: HTTP 400, 403 inside.
            needs: {
              ...ME,
              check: "capabilities.edit_pages",
              message: "only an editor or administrator reads the pages",
              scope: "edit_pages",
            },
          },
  }
}

/** WordPress as a content source, in configuration only: no hook. */
export const WORDPRESS_CONTENT = {
  provider: "wordpress",
  kinds: ["author", "term", "post"],
  channel: { kind: "blog", network: "wordpress" },
  entities: {
    author: [
      {
        list: { operation: "getWpV2Users", query: { context: "edit", per_page: per, orderby: "id" } },
        get: { operation: "getWpV2UsersById", path: { id: "{id}" }, query: { context: "edit" } },
        map: { externalId: "id", name: "name", email: "email", slug: "slug" },
        optional: {
          message: "only an editor or administrator lists the users",
          scope: "list_users",
          // Without list_users WordPress refuses context=edit, and lists in context=view the authors with published
          // posts, without their e-mail.
          fallback: {
            query: { context: "view" },
            message: "only an administrator lists every user: these are the authors with published posts",
            scope: "list_users",
          },
        },
      },
    ],
    term: [
      {
        list: { operation: "getWpV2Tags", query: { context: "edit", per_page: per, orderby: "id" } },
        get: { operation: "getWpV2TagsById", path: { id: "{id}" }, query: { context: "edit" } },
        map: { externalId: "id", kind: { value: "tag" }, name: "name", slug: "slug" },
      },
      {
        list: { operation: "getWpV2Categories", query: { context: "edit", per_page: per, orderby: "id" } },
        get: { operation: "getWpV2CategoriesById", path: { id: "{id}" }, query: { context: "edit" } },
        map: { externalId: "id", kind: { value: "category" }, name: "name", slug: "slug" },
      },
    ],
    post: [posts("getWpV2Posts", "post"), posts("getWpV2Pages", "page")],
  },
  writes: {
    create: { operation: "postWpV2Posts", body: { status: "draft" } },
    update: { operation: "postWpV2PostsById", path: { id: "{id}" } },
    trash: { operation: "deleteWpV2PostsById", path: { id: "{id}" } },
    delete: { operation: "deleteWpV2PostsById", path: { id: "{id}" }, query: { force: true } },
    fields: {
      title: "title.raw",
      body: "content.raw",
      excerpt: "excerpt.raw",
      slug: "slug",
      terms: { tag: "tags", category: "categories" },
    },
    publish: { status: "publish" },
    schedule: { status: "future", date_gmt: "{at}" },
    unpublish: { status: "draft" },
    page: {
      create: { operation: "postWpV2Pages", body: { status: "draft" } },
      update: { operation: "postWpV2PagesById", path: { id: "{id}" } },
      trash: { operation: "deleteWpV2PagesById", path: { id: "{id}" } },
      delete: { operation: "deleteWpV2PagesById", path: { id: "{id}" }, query: { force: true } },
      fields: { title: "title.raw", body: "content.raw", excerpt: "excerpt.raw", slug: "slug" },
    },
  },
}

type Row = Record<string, unknown>

export interface WordpressFakeOptions {
  /** Each read page holds at most this many rows, whatever `per_page` asks: a small page cuts lists. */
  pageSize?: number
  /** The site's clock, in ms. */
  clock?: () => number
  /**
   * A contributor, as WordPress 6.9 answers one (checked on a local site): a list with `context=edit` leaves out every
   * post of another author, with no error; reading one of them is refused with 403; the users list too. An author
   * is the same here: neither may list pages with a private status (HTTP 400 with 403 inside, checked 2026-11-19).
   */
  contributor?: number
}

const gmt = (ms: number) => new Date(ms).toISOString().slice(0, 19)

/**
 * A WordPress site in memory, answering the generated operations as WordPress does: `context=edit` fields, statuses
 * named in a comma list, `modified_after` strictly after, a page past the last empty with `X-WP-TotalPages` saying how
 * many there are, 404 for a post deleted for good, the trash a status, and `force=true` deleting for good.
 */
export const wordpressFake = (options: WordpressFakeOptions = {}) => {
  const api = wordpressApi()
  let tick = 0
  const clock = options.clock ?? (() => Date.UTC(2026, 10, 17) + tick++ * 1000)
  const size = options.pageSize ?? 2
  let made = 100
  let lose = false
  const writes: string[] = []
  const users: Row[] = [
    { id: 1, name: "Ada Owner", slug: "ada", email: "ada@example.com" },
    { id: 2, name: "Bob Writer", slug: "bob", email: "bob@example.com" },
  ]
  const tags: Row[] = [{ id: 7, name: "Releases", slug: "releases", taxonomy: "post_tag" }]
  const categories: Row[] = [{ id: 1, name: "News", slug: "news", parent: 0, taxonomy: "category" }]
  const T0 = Date.UTC(2026, 10, 1)
  const post = (
    id: number,
    type: string,
    status: string,
    title: string,
    html: string,
    at: number,
    extra: Row = {},
  ) => ({
    id,
    type,
    status,
    slug: title.toLowerCase().replaceAll(" ", "-"),
    link: `https://example.com/${type === "page" ? "" : "blog/"}${id}`,
    date_gmt: status === "draft" ? null : gmt(at),
    modified_gmt: gmt(at),
    title: { raw: title, rendered: title },
    content: { raw: html, rendered: html.replace(/<!--[^>]*-->/g, "") },
    excerpt: { raw: "", rendered: "" },
    author: 1,
    tags: [],
    categories: [1],
    ...extra,
  })
  const rows: Row[] = [
    post(
      10,
      "post",
      "publish",
      "Version 2 is out",
      "<!-- wp:paragraph --><p>We shipped <strong>version 2</strong>.</p><!-- /wp:paragraph -->",
      T0 + 10_000,
      { tags: [7] },
    ),
    post(11, "post", "draft", "Draft about pricing", "<p>Prices change in December.</p>", T0 + 20_000, { author: 2 }),
    post(12, "page", "publish", "About", "<p>Who we are.</p>", T0 + 30_000, { categories: [] }),
  ]
  const typeOf = (operation: string) => (operation.includes("Pages") ? "page" : "post")
  const published = (user: Row) => rows.some((one) => one.author === user.id && one.status === "publish")
  const viewed = ({ email: _, ...user }: Row) => structuredClone(user)
  const visible = (row: Row) => options.contributor === undefined || row.author === options.contributor
  const notFound = () => new CliError("not_found", "Invalid post ID.", { reason: "rest_post_invalid_id" })
  const forbidden = () => new CliError("permission_error", "Sorry, you are not allowed to do that.")
  const page = (list: readonly Row[], input: ApiCommandInput) => {
    const at = Number(input.query.page ?? 1)
    const pages = Math.max(1, Math.ceil(list.length / size))
    if (at > pages)
      throw new CliError(
        "validation_error",
        "The page number requested is larger than the number of pages available.",
        {
          reason: "rest_post_invalid_page_number",
        },
      )
    const body = list.slice((at - 1) * size, at * size)
    return { body, headers: new Headers({ "x-wp-totalpages": String(pages), "x-wp-total": String(list.length) }) }
  }
  const read = (operation: string, input: ApiCommandInput): { body: unknown; headers: Headers } => {
    if (operation === "getWpV2Users") {
      if (options.contributor === undefined) return page(users, input)
      if (input.query.context === "edit") throw forbidden()
      return page(users.filter(published).map(viewed), input)
    }
    if (operation === "getWpV2UsersMe") {
      // WordPress leaves a capability the role lacks out, rather than false.
      const capabilities = {
        edit_posts: true,
        ...(options.contributor === undefined
          ? { edit_others_posts: true, edit_pages: true, edit_others_pages: true }
          : {}),
      }
      return { body: { capabilities }, headers: new Headers() }
    }
    if (operation === "getWpV2Tags") return page(tags, input)
    if (operation === "getWpV2Categories") return page(categories, input)
    if (operation === "getWpV2UsersById" || operation === "getWpV2TagsById" || operation === "getWpV2CategoriesById") {
      const list = operation.includes("Users") ? users : operation.includes("Tags") ? tags : categories
      const found = list.find((one) => String(one.id) === input.path.id)
      if (!found) throw notFound()
      if (operation.includes("Users") && options.contributor !== undefined && found.id !== options.contributor) {
        if (input.query.context === "edit" || !published(found)) throw forbidden()
        return { body: viewed(found), headers: new Headers() }
      }
      return { body: structuredClone(found), headers: new Headers() }
    }
    if (operation === "getWpV2PostsById" || operation === "getWpV2PagesById") {
      const found = rows.find((one) => String(one.id) === input.path.id && one.type === typeOf(operation))
      if (!found) throw notFound()
      if (!visible(found)) throw forbidden()
      return { body: structuredClone(found), headers: new Headers() }
    }
    if (operation === "getWpV2Posts" || operation === "getWpV2Pages") {
      const statuses = (input.query.status ?? "publish").split(",")
      if (operation === "getWpV2Pages" && options.contributor !== undefined && statuses.includes("private"))
        throw new CliError("validation_error", "WordPress refused pages-list (HTTP 400)", {
          status: 400,
          inner_status: 403,
        })
      const after = input.query.modified_after ? Date.parse(input.query.modified_after) : null
      if (after !== null && Number.isNaN(after)) throw new CliError("validation_error", "Invalid date.")
      const by = input.query.orderby === "modified" ? "modified_gmt" : "id"
      const list = rows
        .filter((one) => one.type === typeOf(operation) && statuses.includes(String(one.status)) && visible(one))
        .filter((one) => after === null || Date.parse(`${one.modified_gmt}Z`) > after)
        .sort((a, b) => String(a[by]).localeCompare(String(b[by]), undefined, { numeric: true }))
        .map((one) => (input.query._fields === "id" ? { id: one.id } : structuredClone(one)))
      return page(list, input)
    }
    throw new CliError("configuration_error", `the fake WordPress does not answer ${operation}`)
  }
  const stamp = (row: Row) => {
    row.modified_gmt = gmt(clock())
  }
  const write = (operation: string, input: ApiCommandInput): unknown => {
    writes.push(operation)
    const body = input.body ? (JSON.parse(input.body) as Row) : {}
    const request = api.operations.find((one) => one.id === operation)?.request?.schema
    const node = request === undefined ? undefined : definitions[request]
    const problems = node ? schemaProblems(body, node, definitions) : []
    if (problems.length) throw new CliError("validation_error", `the API's body schema refuses: ${problems.join("; ")}`)
    const apply = (row: Row) => {
      for (const [field, value] of Object.entries(body)) {
        const text = (value as { raw?: unknown } | null)?.raw ?? value
        if (field === "title" || field === "excerpt" || field === "content") row[field] = { raw: text, rendered: text }
        else if (field === "tags" || field === "categories") row[field] = (value as unknown[]).map(Number)
        else row[field] = value
      }
      // WordPress publishes a future post whose date has passed, and dates a published post now.
      const ahead = Date.parse(`${String(row.date_gmt).replace(/Z$/, "")}Z`) - clock()
      if (row.status === "future" && ahead <= 0) row.status = "publish"
      // It schedules one published with a date a minute or more ahead (WordPress 6.9, wp_insert_post).
      else if (row.status === "publish" && ahead >= 60_000) row.status = "future"
      if (row.status === "publish" && !row.date_gmt) row.date_gmt = gmt(clock())
      if (typeof row.date_gmt === "string") row.date_gmt = row.date_gmt.replace(/Z$/, "")
      stamp(row)
    }
    let answer: unknown
    const type = typeOf(operation)
    if (operation === "postWpV2Posts" || operation === "postWpV2Pages") {
      made += 1
      const row = post(made, type, "draft", "", "", clock(), { categories: [] })
      apply(row)
      rows.push(row)
      answer = structuredClone(row)
    } else {
      const row = rows.find((one) => String(one.id) === input.path.id && one.type === type)
      if (!row) throw notFound()
      if (operation === "postWpV2PostsById" || operation === "postWpV2PagesById") {
        apply(row)
        answer = structuredClone(row)
      } else if (operation.startsWith("delete") && input.query.force === "true") {
        rows.splice(rows.indexOf(row), 1)
        answer = { deleted: true, previous: structuredClone(row) }
      } else if (operation === "deleteWpV2PostsById" || operation === "deleteWpV2PagesById") {
        row.status = "trash"
        stamp(row)
        answer = structuredClone(row)
      } else throw new CliError("configuration_error", `the fake WordPress does not answer ${operation}`)
    }
    if (lose) {
      lose = false
      throw new CliError("outcome_unknown", "the connection dropped after WordPress got the write")
    }
    return answer
  }
  const call = Object.assign(async (operation: string, input: ApiCommandInput) => read(operation, input).body, {
    withHeaders: async (operation: string, input: ApiCommandInput) => read(operation, input),
  })
  return {
    call,
    write: async (_command: unknown, operation: string, input: ApiCommandInput) => ({
      operation_id: `op-${writes.length}`,
      result: write(operation, input),
    }),
    writes,
    rows,
    touch(id: number) {
      const row = rows.find((one) => one.id === id)
      if (row) stamp(row)
    },
    trash(id: number) {
      const row = rows.find((one) => one.id === id)
      if (row) {
        row.status = "trash"
        stamp(row)
      }
    },
    remove(id: number) {
      const at = rows.findIndex((one) => one.id === id)
      if (at >= 0) rows.splice(at, 1)
    },
    loseNextAnswer() {
      lose = true
    },
  }
}
