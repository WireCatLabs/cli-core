import { CliError } from "@wirecat/cli-base"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { MessengerSession } from "./session.js"

/**
 * The connection a call borrows from the session. A call can end while the session is still opening one, so a loan
 * that arrives late goes straight back rather than to nobody — otherwise the session would hold that connection and
 * every later call of the server would wait behind it. It goes back open: nothing used it, and the session closes an
 * idle connection itself. A close that fails belongs to no answer: the call that asked
 * for the connection is already over, so its failure is swallowed here.
 */
export class ConnectionLoan {
  readonly #session: Pick<MessengerSession, "use">
  readonly #name: string
  #ended = false
  #hand: ((drop: boolean) => void) | undefined
  #held: Promise<unknown> | undefined

  constructor(session: Pick<MessengerSession, "use">, name: string) {
    this.#session = session
    this.#name = name
  }

  /** Offers the adapter to `lend`, or refuses it: the call ended before the session had one to give. */
  take(lend: (adapter: MessengerAdapter) => void, refuse: (error: unknown) => void): void {
    this.#held = this.#session.use(
      this.#name,
      (adapter, release) =>
        new Promise<void>((done) => {
          const end = (drop: boolean) =>
            void (drop
              ? release()
                  .catch(() => undefined)
                  .finally(done)
              : done())
          if (this.#ended) {
            refuse(new CliError("cancelled", `${this.#name}: the call ended before its connection opened`))
            end(false)
            return
          }
          this.#hand = end
          lend(adapter)
        }),
    )
    this.#held.catch(refuse)
  }

  /** The call is over: drop a loan that has not arrived yet, and settle once the session has it back. */
  async end(drop: boolean): Promise<void> {
    this.#ended = true
    this.#hand?.(drop)
    await this.#held?.catch(() => undefined)
  }
}
