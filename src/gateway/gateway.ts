import type { Clock } from "../core/clock";
import { sleep, systemClock } from "../core/clock";
import { ProcessKilledError, UpstreamRejectedError } from "../core/errors";
import { deriveIdempotencyKey, requestFingerprint } from "../core/key";
import type { Trace } from "../core/trace";
import { textResult, type ToolCaller, type ToolRequest, type ToolResult } from "../core/types";
import type { ClaimRecord, ClaimStore } from "../store/types";
import type { LookupResult } from "../upstream/tool-server";

/** What the gateway needs from the real tool server. lookupByKey is the optional reconcile hook. */
export interface UpstreamClient {
  callTool(input: { name: string; arguments: Record<string, unknown>; idempotencyKey?: string }): Promise<ToolResult>;
  lookupByKey?(tool: string, key: string): Promise<LookupResult>;
}

export type GatewayState = "completed" | "failed" | "in_doubt" | "in_progress" | "rejected" | "unprotected";

export interface RetryproofMeta {
  key: string | null;
  keySource: "explicit" | "derived" | "none";
  state: GatewayState;
  replayed: boolean;
  resolvedBy?: string;
  attempts?: number;
}

/** Fault injection only: arm it and the gateway dies right after the upstream effect, before commit. */
export interface KillSwitch {
  armed: boolean;
}

export interface GatewayOptions {
  store: ClaimStore;
  upstream: UpstreamClient;
  clock?: Clock;
  trace?: Trace;
  /** How long a reservation is trusted before a retry may question it. */
  leaseMs?: number;
  /** Real-time wait for a concurrent holder to finish before answering IN_PROGRESS. */
  waitTimeoutMs?: number;
  pollMs?: number;
  /** Call upstream lookupByKey automatically when a record is in doubt. Default true. */
  autoReconcile?: boolean;
  /** Reject calls without a stable intent instead of forwarding them unprotected. */
  requireKey?: boolean;
  killSwitch?: KillSwitch;
}

export const IN_DOUBT_MESSAGE =
  "Outcome unknown: the request reached the tool but no reply was recorded. Do not blind-retry. Waiting for reconcile or human resolution.";

/**
 * Idempotent proxy for MCP tools/call.
 * The model may ask for a call as many times as it likes. Code decides whether the effect runs.
 */
export class RetryproofGateway implements ToolCaller {
  readonly store: ClaimStore;
  private readonly upstream: UpstreamClient;
  private readonly clock: Clock;
  private readonly trace: Trace | undefined;
  private readonly leaseMs: number;
  private readonly waitTimeoutMs: number;
  private readonly pollMs: number;
  private readonly autoReconcile: boolean;
  private readonly requireKey: boolean;
  private readonly killSwitch: KillSwitch | undefined;

  constructor(options: GatewayOptions) {
    this.store = options.store;
    this.upstream = options.upstream;
    this.clock = options.clock ?? systemClock;
    this.trace = options.trace;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.waitTimeoutMs = options.waitTimeoutMs ?? 5_000;
    this.pollMs = options.pollMs ?? 5;
    this.autoReconcile = options.autoReconcile ?? true;
    this.killSwitch = options.killSwitch;
    this.requireKey = options.requireKey ?? false;
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0) throw new RangeError("Invalid leaseMs");
  }

  async callTool(request: ToolRequest): Promise<ToolResult> {
    // Keep the fingerprint and the dispatched request identical across asynchronous waits.
    request = structuredClone(request);
    const derivation = deriveIdempotencyKey({
      toolName: request.name,
      args: request.arguments,
      ...request.meta,
    });
    if (derivation.key === null) {
      if (this.requireKey) {
        return withMeta(
          textResult("Supply an idempotency key or a run and step ID.", { code: "KEY_REQUIRED", retryable: false }, true),
          { key: null, keySource: "none", state: "rejected", replayed: false },
        );
      }
      this.trace?.log("gateway", `${request.name}: no idempotency key or run/step id, forwarding unprotected`);
      const result = await this.upstream.callTool({ name: request.name, arguments: request.arguments });
      return withMeta(result, { key: null, keySource: "none", state: "unprotected", replayed: false });
    }
    const key = derivation.key;
    const base = { key, keySource: derivation.source } as const;
    const fingerprint = requestFingerprint(request.name, request.arguments);

    let outcome = await this.store.claim(key, {
      fingerprint,
      tool: request.name,
      leaseMs: this.leaseMs,
      now: this.clock.now(),
    });

    if (outcome.kind === "in_progress") {
      this.trace?.log("gateway", `${short(key)}: already reserved by another attempt, waiting for it`);
      outcome = await this.waitForHolder(key, fingerprint, request.name, outcome.record);
    }

    switch (outcome.kind) {
      case "acquired":
        this.trace?.log("gateway", `${short(key)}: claim acquired (token ${outcome.record.token}), state reserved`);
        return this.execute(request, key, base, outcome.record);
      case "completed":
        this.trace?.log("gateway", `${short(key)}: already completed, returning the recorded result (no new effect)`);
        return replay(outcome.record, base);
      case "in_doubt":
        return this.handleInDoubt(request, key, base, outcome.record);
      case "failed_terminal":
        this.trace?.log("gateway", `${short(key)}: failed terminally before, returning the recorded error`);
        return withMeta(
          textResult(outcome.record.error?.message ?? "failed", { code: outcome.record.error?.code ?? "FAILED", retryable: false }, true),
          { ...base, state: "failed", replayed: true },
        );
      case "fingerprint_mismatch":
        this.trace?.log("gateway", `${short(key)}: key reused with different arguments, rejected`);
        return withMeta(
          textResult("This idempotency key was already used with different arguments.", { code: "KEY_REUSED_WITH_DIFFERENT_ARGS", retryable: false }, true),
          { ...base, state: "rejected", replayed: false },
        );
      case "in_progress":
        return withMeta(
          textResult("Another attempt is still running. Retry later with the same key.", { code: "IN_PROGRESS", retryable: true }, true),
          { ...base, state: "in_progress", replayed: false },
        );
    }
  }

  private async execute(
    request: ToolRequest,
    key: string,
    base: Pick<RetryproofMeta, "key" | "keySource">,
    record: ClaimRecord,
  ): Promise<ToolResult> {
    const token = record.token;
    const fenced = await this.store.markDispatched(key, token, this.clock.now());
    if (!fenced) {
      // Our lease lapsed before we sent anything and another attempt took the key. Sending now could
      // double the effect, so step aside. Nothing was dispatched by us.
      this.trace?.log("gateway", `${short(key)}: claim lost before dispatch (fencing token ${token} is stale), not sending`);
      return withMeta(
        textResult("Another attempt owns this key now. Retry with the same key to get its result.", { code: "CLAIM_LOST", retryable: true }, true),
        { ...base, state: "in_progress", replayed: false },
      );
    }
    let result: ToolResult;
    try {
      result = await this.upstream.callTool({ name: request.name, arguments: request.arguments, idempotencyKey: key });
    } catch (error) {
      if (error instanceof ProcessKilledError) throw error;
      if (error instanceof UpstreamRejectedError) {
        await this.store.fail(key, token, { code: error.code, message: error.message, retryable: error.retryable }, this.clock.now());
        this.trace?.log("gateway", `${short(key)}: upstream rejected before any effect (${error.code}), state failed (${error.retryable ? "retryable" : "terminal"})`);
        return withMeta(textResult(error.message, { code: error.code, retryable: error.retryable }, true), {
          ...base,
          state: "failed",
          replayed: false,
        });
      }
      const reason = `upstream error after dispatch: ${error instanceof Error ? error.message : String(error)}`;
      await this.store.markInDoubt(key, token, reason, this.clock.now());
      this.trace?.log("gateway", `${short(key)}: ${reason}, state in_doubt`);
      const current = (await this.store.get(key)) ?? record;
      return this.handleInDoubt(request, key, base, current);
    }

    if (this.killSwitch?.armed) {
      this.killSwitch.armed = false;
      this.trace?.log("gateway", `${short(key)}: kill -9 after the upstream effect, before the commit`);
      throw new ProcessKilledError("gateway killed before commit");
    }

    if (result.isError) {
      await this.store.fail(key, token, { code: "TOOL_ERROR", message: firstText(result), retryable: false }, this.clock.now());
      this.trace?.log("gateway", `${short(key)}: tool returned an error, recorded as terminal`);
      return withMeta(result, { ...base, state: "failed", replayed: false });
    }

    const committed = await this.store.complete(key, token, JSON.stringify(result), "upstream", this.clock.now());
    if (committed) {
      this.trace?.log("gateway", `${short(key)}: result committed, state completed`);
      return withMeta(result, { ...base, state: "completed", replayed: false, attempts: record.attempts });
    }
    // Lost the fence: someone resolved this key while we were waiting. Report what the store says.
    const now = await this.store.get(key);
    this.trace?.log("gateway", `${short(key)}: commit rejected by fencing token, store state is ${now?.state ?? "missing"}`);
    return now?.state === "completed" ? replay(now, base) : withMeta(
      textResult("Result could not be committed. Check the provider before retrying.", { code: "IN_DOUBT", key, retryable: false }, true),
      { ...base, state: "in_doubt", replayed: false },
    );
  }

  private async handleInDoubt(
    request: ToolRequest,
    key: string,
    base: Pick<RetryproofMeta, "key" | "keySource">,
    record: ClaimRecord,
  ): Promise<ToolResult> {
    if (this.autoReconcile) {
      const reconciled = await this.reconcile(key, request.name);
      if (reconciled) return reconciled;
    }
    this.trace?.log("gateway", `${short(key)}: IN_DOUBT, blind retry blocked, queued for human resolution`);
    return withMeta(
      textResult(IN_DOUBT_MESSAGE, { code: "IN_DOUBT", key, tool: request.name, retryable: false }, true),
      { ...base, state: "in_doubt", replayed: false, attempts: record.attempts },
    );
  }

  /**
   * Ask the upstream whether the effect for this key exists.
   * found -> completed without re-executing. only a definitive absence allows retry.
   * Returns null when the tool has no lookup or the record is not in doubt.
   */
  async reconcile(key: string, tool: string): Promise<ToolResult | null> {
    if (!this.upstream.lookupByKey) return null;
    const before = await this.store.get(key);
    if (!before || before.tool !== tool || before.state !== "in_doubt") return null;
    let look: LookupResult;
    try {
      look = await this.upstream.lookupByKey(tool, key);
    } catch {
      this.trace?.log("gateway", `${short(key)}: lookup unavailable, keeping the call in doubt`);
      return null;
    }
    if (look.status === "not_found" && look.final !== true) {
      this.trace?.log("gateway", `${short(key)}: absence is provisional, retry blocked`);
      return null;
    }
    if (look.status === "unsupported") {
      this.trace?.log("gateway", `${short(key)}: ${tool} has no lookup hook, cannot reconcile`);
      return null;
    }
    const base = { key, keySource: key.startsWith("x:") ? "explicit" : "derived" } as const;
    const winner = async () => {
      const current = await this.store.get(key);
      return current?.state === "completed" ? replay(current, base) : null;
    };
    if (look.status === "found") {
      const resolved = await this.store.resolve(key, {
        action: "mark_completed",
        by: "reconcile",
        expectedToken: before.token,
        resultJson: JSON.stringify(look.result),
        note: "upstream lookup found the effect",
        now: this.clock.now(),
      });
      if (!resolved) return winner();
      this.trace?.log("gateway", `${short(key)}: reconcile hook found the effect upstream, in_doubt -> completed, no re-execution`);
      return withMeta(look.result, { ...base, state: "completed", replayed: true, resolvedBy: resolved?.resolvedBy ?? "reconcile" });
    }
    const resolved = await this.store.resolve(key, {
      expectedToken: before.token,
      action: "allow_retry",
      by: "reconcile",
      note: "upstream lookup found no effect",
      now: this.clock.now(),
    });
    if (!resolved) return winner();
    this.trace?.log("gateway", `${short(key)}: reconcile hook found no effect, in_doubt -> failed (retryable)`);
    return withMeta(
      textResult("The call did not take effect upstream. Safe to retry with the same key.", { code: "NO_EFFECT_CONFIRMED", retryable: true }, true),
      { ...base, state: "failed", replayed: false, resolvedBy: "reconcile" },
    );
  }

  /** Human decision on an in-doubt record. Kept on the record for accountability. */
  async resolveInDoubt(key: string, action: "mark_completed" | "allow_retry", note: string, expectedToken?: number): Promise<ClaimRecord | null> {
    if (!note.trim()) throw new TypeError("A review note is required");
    const resultJson =
      action === "mark_completed"
        ? JSON.stringify(textResult(`Confirmed executed by a human reviewer. ${note}`, { resolvedBy: "human", note }))
        : undefined;
    const resolved = await this.store.resolve(key, {
      action,
      by: "human",
      expectedToken,
      note,
      ...(resultJson ? { resultJson } : {}),
      now: this.clock.now(),
    });
    if (!resolved) return null;
    this.trace?.log(
      "human",
      `${short(key)}: ${action === "mark_completed" ? "confirmed executed" : "allowed a retry"} (${note})`,
    );
    return resolved;
  }

  async listInDoubt(): Promise<ClaimRecord[]> {
    return (await this.store.list()).filter((r) => r.state === "in_doubt");
  }

  private async waitForHolder(
    key: string,
    fingerprint: string,
    tool: string,
    first: ClaimRecord,
  ): ReturnType<ClaimStore["claim"]> {
    const deadline = Date.now() + this.waitTimeoutMs;
    let last = first;
    while (Date.now() < deadline) {
      await sleep(this.pollMs);
      const current = await this.store.get(key);
      if (!current) break;
      last = current;
      const leaseExpired = this.clock.now() >= current.leaseUntil;
      if (current.state !== "reserved" || leaseExpired) {
        return this.store.claim(key, { fingerprint, tool, leaseMs: this.leaseMs, now: this.clock.now() });
      }
    }
    return { kind: "in_progress", record: last };
  }
}

function replay(record: ClaimRecord, base: Pick<RetryproofMeta, "key" | "keySource">): ToolResult {
  const stored = record.resultJson ? (JSON.parse(record.resultJson) as ToolResult) : textResult("completed");
  return withMeta(stored, {
    ...base,
    state: "completed",
    replayed: true,
    attempts: record.attempts,
    ...(record.resolvedBy ? { resolvedBy: record.resolvedBy } : {}),
  });
}

export function withMeta(result: ToolResult, meta: RetryproofMeta): ToolResult {
  return { ...result, _meta: { ...(result._meta ?? {}), retryproof: meta } };
}

export function retryproofMeta(result: ToolResult): RetryproofMeta | undefined {
  return result._meta?.retryproof as RetryproofMeta | undefined;
}

function firstText(result: ToolResult): string {
  return result.content[0]?.text ?? "tool error";
}

export function short(key: string): string {
  return key.length > 22 ? key.slice(0, 22) + "..." : key;
}
