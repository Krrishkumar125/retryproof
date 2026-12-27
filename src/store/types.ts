export type ClaimState = "reserved" | "completed" | "failed" | "in_doubt";

export interface ClaimError {
  code: string;
  message: string;
  retryable: boolean;
}

export type ResolutionBy = "upstream" | "reconcile" | "human" | "late_reply";

export interface HistoryEntry {
  state: ClaimState;
  at: number;
  reason: string;
}

/**
 * One idempotency record. Both stores hold exactly this shape.
 * resultJson stays an opaque string so the Redis Lua scripts never re-encode tool output.
 */
export interface ClaimRecord {
  key: string;
  fingerprint: string;
  tool: string;
  state: ClaimState;
  /** Fencing token. Bumped on every acquire. Only the holder may commit. */
  token: number;
  /** Set right before the request leaves for upstream. After this point the effect may exist. */
  dispatched: boolean;
  leaseUntil: number;
  attempts: number;
  resultJson?: string;
  error?: ClaimError;
  resolvedBy?: ResolutionBy;
  note?: string;
  createdAt: number;
  updatedAt: number;
  history: HistoryEntry[];
}

export type ClaimOutcome =
  | { kind: "acquired"; record: ClaimRecord }
  | { kind: "completed"; record: ClaimRecord }
  | { kind: "in_progress"; record: ClaimRecord }
  | { kind: "in_doubt"; record: ClaimRecord }
  | { kind: "failed_terminal"; record: ClaimRecord }
  | { kind: "fingerprint_mismatch"; record: ClaimRecord };

export interface ClaimInput {
  fingerprint: string;
  tool: string;
  leaseMs: number;
  now: number;
}

export type ResolveAction = "mark_completed" | "allow_retry";

export interface ResolveInput {
  /** Pin a decision to the attempt observed before lookup or review. */
  expectedToken?: number;
  action: ResolveAction;
  by: ResolutionBy;
  note?: string;
  resultJson?: string;
  now: number;
}

/**
 * Atomic idempotency state machine.
 *   (none) -> reserved
 *   reserved -> completed | failed | in_doubt
 *   reserved (lease expired, not dispatched) -> reserved (new token)
 *   reserved (lease expired, dispatched) -> in_doubt
 *   failed (retryable) -> reserved (new token)
 *   in_doubt -> completed (reconcile, human, or late reply) | failed retryable (allow_retry)
 * Every transition is a single atomic step: one synchronous block in memory, one Lua script in Redis.
 */
export interface ClaimStore {
  readonly kind: "memory" | "redis";
  claim(key: string, input: ClaimInput): Promise<ClaimOutcome>;
  markDispatched(key: string, token: number, now: number): Promise<boolean>;
  complete(key: string, token: number, resultJson: string, by: ResolutionBy, now: number): Promise<boolean>;
  fail(key: string, token: number, error: ClaimError, now: number): Promise<boolean>;
  markInDoubt(key: string, token: number, reason: string, now: number): Promise<boolean>;
  resolve(key: string, input: ResolveInput): Promise<ClaimRecord | null>;
  get(key: string): Promise<ClaimRecord | null>;
  list(): Promise<ClaimRecord[]>;
}

export const HISTORY_LIMIT = 20;
