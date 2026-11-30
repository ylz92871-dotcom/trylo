/** A preparation failure before the new turn was handed to a native process. */
export class TurnNotStartedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'TurnNotStartedError'
  }
}
