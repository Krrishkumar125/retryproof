import {
  HISTORY_LIMIT,
  type ClaimError,
  type ClaimInput,
  type ClaimOutcome,
  type ClaimRecord,
  type ClaimState,
  type ClaimStore,
  type ResolutionBy,
  type ResolveInput,
} from "./types";

/**
 * In-process store with the same state machine as the Redis Lua scripts.
 * Each method body runs synchronously before its first await, so on one event loop
 * every transition is atomic. It is for tests, CI, the browser demo and single-process use.
 */
export class MemoryClaimStore implements ClaimStore {
  readonly kind = "memory" as const;
  private readonly records = new Map<string, ClaimRecord>();

  private push(r: ClaimRecord, state: ClaimState, now: number, reason: string): void {
    r.state = state;
    r.updatedAt = now;
    r.history.push({ state, at: now, reason });
    if (r.history.length > HISTORY_LIMIT) r.history.shift();
  }

  private out(r: ClaimRecord): ClaimRecord {
    return structuredClone(r);
  }

  async claim(key: string, input: ClaimInput): Promise<ClaimOutcome> {
    const { now, leaseMs } = input;
    const r = this.records.get(key);
    if (!r) {
      const created: ClaimRecord = {
        key,
        fingerprint: input.fingerprint,
        tool: input.tool,
        state: "reserved",
        token: 1,
        dispatched: false,
        leaseUntil: now + leaseMs,
        attempts: 1,
        createdAt: now,
        updatedAt: now,
        history: [],
      };
      this.push(created, "reserved", now, "first claim");
      this.records.set(key, created);
      return { kind: "acquired", record: this.out(created) };
    }
    if (r.fingerprint !== input.fingerprint) return { kind: "fingerprint_mismatch", record: this.out(r) };
    if (r.state === "completed") return { kind: "completed", record: this.out(r) };
    if (r.state === "in_doubt") return { kind: "in_doubt", record: this.out(r) };
    if (r.state === "failed") {
      if (r.error?.retryable) {
        r.token += 1;
        r.dispatched = false;
        r.leaseUntil = now + leaseMs;
        r.attempts += 1;
        delete r.error;
        this.push(r, "reserved", now, "retry after retryable failure");
        return { kind: "acquired", record: this.out(r) };
      }
      return { kind: "failed_terminal", record: this.out(r) };
    }
    if (now < r.leaseUntil) return { kind: "in_progress", record: this.out(r) };
    if (!r.dispatched) {
      r.token += 1;
      r.leaseUntil = now + leaseMs;
      r.attempts += 1;
      this.push(r, "reserved", now, "lease expired before dispatch, safe to run again");
      return { kind: "acquired", record: this.out(r) };
    }
    this.push(r, "in_doubt", now, "lease expired after dispatch, outcome unknown");
    return { kind: "in_doubt", record: this.out(r) };
  }

  async markDispatched(key: string, token: number, now: number): Promise<boolean> {
    const r = this.records.get(key);
    if (!r || r.state !== "reserved" || r.token !== token || r.dispatched || now >= r.leaseUntil) return false;
    r.dispatched = true;
    r.updatedAt = now;
    return true;
  }

  async complete(key: string, token: number, resultJson: string, by: ResolutionBy, now: number): Promise<boolean> {
    const r = this.records.get(key);
    if (!r || r.token !== token || (r.state !== "reserved" && r.state !== "in_doubt")) return false;
    const reason = r.state === "in_doubt" ? "late reply proved the effect" : "upstream replied";
    r.resultJson = resultJson;
    r.resolvedBy = r.state === "in_doubt" ? "late_reply" : by;
    this.push(r, "completed", now, reason);
    return true;
  }

  async fail(key: string, token: number, error: ClaimError, now: number): Promise<boolean> {
    const r = this.records.get(key);
    if (!r || r.state !== "reserved" || r.token !== token) return false;
    r.error = { ...error };
    this.push(r, "failed", now, `${error.retryable ? "retryable" : "terminal"}: ${error.code}`);
    return true;
  }

  async markInDoubt(key: string, token: number, reason: string, now: number): Promise<boolean> {
    const r = this.records.get(key);
    if (!r || r.state !== "reserved" || r.token !== token) return false;
    this.push(r, "in_doubt", now, reason);
    return true;
  }

  async resolve(key: string, input: ResolveInput): Promise<ClaimRecord | null> {
    const r = this.records.get(key);
    if (!r || r.state !== "in_doubt") return null;
    if (input.expectedToken !== undefined && input.expectedToken !== r.token) return null;
    r.resolvedBy = input.by;
    if (input.note !== undefined) r.note = input.note;
    if (input.action === "mark_completed") {
      if (input.resultJson !== undefined) r.resultJson = input.resultJson;
      this.push(r, "completed", input.now, `resolved by ${input.by}: executed`);
    } else {
      r.error = { code: "RESOLVED_NOT_EXECUTED", message: "resolved as not executed", retryable: true };
      this.push(r, "failed", input.now, `resolved by ${input.by}: retry allowed`);
    }
    return this.out(r);
  }

  async get(key: string): Promise<ClaimRecord | null> {
    const r = this.records.get(key);
    return r ? this.out(r) : null;
  }

  async list(): Promise<ClaimRecord[]> {
    return [...this.records.values()].map((r) => this.out(r));
  }
}
