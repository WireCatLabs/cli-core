import type { CacheDatabase } from "../driver.js"
import type { LanceVectors } from "./lance-vectors.js"

// Apart from lance-vectors.ts, which open-store imports only when LanceDB is chosen: every CLI's start reads this one.
const attached = new WeakMap<CacheDatabase, LanceVectors>()

export const holdLance = (database: CacheDatabase, lance: LanceVectors): LanceVectors => {
  attached.set(database, lance)
  return lance
}

export const lanceOf = (database: CacheDatabase): LanceVectors | undefined => attached.get(database)

export const detachLance = async (database: CacheDatabase): Promise<void> => {
  const lance = attached.get(database)
  attached.delete(database)
  await lance?.close()
}
