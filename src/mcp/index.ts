// Apart from the `cli` entry, so a CLI loads the MCP SDK and zod only when it serves MCP.

export { DEFAULT_OUTPUT_BYTES } from "../cli/execution.js"
export { keepModelsWarm, type WarmEmbedders } from "../embeddings/embed.js"
export { mcpUrlOf, portOf, publicUrlOf } from "../http/public-url.js"
export { type AgentViewOptions, agentView } from "../output-detail.js"
export {
  type AgentAnswer,
  type AgentContext,
  type AgentProgram,
  type AgentTool,
  type CatalogueOptions,
  type CommandAvailability,
  runCommandForAgent,
  toolsFromCommands,
} from "./agent.js"
export {
  type AllProfilesOptions,
  allProfilesServer,
  type ChildSpec,
  serveAllProfilesOverHttp,
  serveAllProfilesOverStdio,
} from "./all-profiles.js"
export { type BotServerOptions, createBotServer, type RunBotCommand } from "./bot/server.js"
export { callingAgent } from "./caller.js"
export { revokeAll } from "./http/oauth.js"
export { type HttpOptions, MCP_PATH, serveOverHttp } from "./http/serve.js"
export { httpLockFile } from "./http/state.js"
export { leansRead } from "./lean.js"
export { type McpCommand, registerCommands } from "./surface.js"
export { answered } from "./tool.js"
