import type { Command } from "commander"
import { onBuilt } from "./built-commands.js"

const marked = new WeakSet<Command>()

/**
 * Marks what a factory builds as upkeep: cli-core's commands that run the CLI itself (config, sign-in, the store,
 * MCP), not the service. Only those built by the factory: a CLI's own command added later under one stays its own.
 */
export const upkeepCommand = <A extends unknown[], R>(factory: (...args: A) => R) =>
  onBuilt(factory, (command) => {
    marked.add(command)
  })

export const isUpkeep = (command: Command | undefined): boolean => command !== undefined && marked.has(command)
