/** The client stopped waiting. The request may still be running upstream. */
export class TimeoutError extends Error {
  override readonly name = "TimeoutError";
}

/** The request was processed but the reply never reached the client. */
export class ReplyLostError extends Error {
  override readonly name = "ReplyLostError";
}

/** The connection to the gateway dropped, for example because the process was killed. */
export class ConnectionLostError extends Error {
  override readonly name = "ConnectionLostError";
}

/** The upstream connection died mid-call. Whether the effect happened is unknown. */
export class ConnectionResetError extends Error {
  override readonly name = "ConnectionResetError";
}

/** Simulated kill -9 of the gateway process. Never caught inside the gateway. */
export class ProcessKilledError extends Error {
  override readonly name = "ProcessKilledError";
}

/** Upstream refused the call before doing anything, so no effect happened. */
export class UpstreamRejectedError extends Error {
  override readonly name = "UpstreamRejectedError";
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** Errors a client may treat as "try again later". */
export function isTransientError(error: unknown): boolean {
  return (
    error instanceof TimeoutError ||
    error instanceof ReplyLostError ||
    error instanceof ConnectionLostError ||
    error instanceof ConnectionResetError ||
    (error instanceof UpstreamRejectedError && error.retryable)
  );
}
