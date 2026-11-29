import { RECORD_ENTITIES } from "../cli/context.js"

/**
 * Whether an agent's answer goes out lean (`agentView`): only a read whose entity is a record (a message, a chat, a
 * deal), never a write's receipt or a report. A view of an entity (`message.hit`) leans as the entity does.
 */
export const leansRead = ({ writes, entity }: { writes: boolean; entity?: string }): boolean =>
  !writes && RECORD_ENTITIES.has(entity?.split(".")[0] ?? "")
