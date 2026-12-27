import type { Clock } from "../core/clock";
import { sleep } from "../core/clock";
import { ConnectionResetError, UpstreamRejectedError } from "../core/errors";
import type { Trace } from "../core/trace";
import { textResult, type ToolResult } from "../core/types";
import type { Ledger, LedgerRow } from "./ledger";
import { toolSpec } from "./tools";

export type UpstreamFault =
  | { kind: "none" }
  | { kind: "crash_before_effect" }
  | { kind: "crash_after_effect" }
  | { kind: "transient_503" }
  | { kind: "slow"; releaseAfterMs: number }
  | { kind: "stall_after_effect" }
  | { kind: "reply_delay"; ms: number };

export type LookupResult = { status: "found"; result: ToolResult } | { status: "not_found"; final?: boolean } | { status: "unsupported" };

/**
 * A deliberately non-idempotent tool provider, like most real refund, email and ticket APIs.
 * Faults are planned per call number, so every scenario is deterministic.
 */
export class UpstreamToolServer {
  calls = 0;
  private pending = 0;
  private plan: UpstreamFault[] = [];
  private stalled: Array<() => void> = [];
  private readonly ledger: Ledger;
  private readonly clock: Clock;
  private readonly trace: Trace | undefined;

  constructor(options: { ledger: Ledger; clock: Clock; trace?: Trace }) {
    this.ledger = options.ledger;
    this.clock = options.clock;
    this.trace = options.trace;
  }

  /** plan[i] applies to call number i + 1. */
  setFaultPlan(plan: UpstreamFault[]): void {
    this.plan = plan;
  }

  supportsLookup(tool: string): boolean {
    return toolSpec(tool)?.supportsLookup ?? false;
  }

  async callTool(name: string, args: Record<string, unknown>, effectKey?: string): Promise<ToolResult> {
    this.pending++;
    try {
      return await this.execute(name, args, effectKey);
    } finally {
      this.pending--;
    }
  }

  private async execute(name: string, args: Record<string, unknown>, effectKey?: string): Promise<ToolResult> {
    const callNo = ++this.calls;
    const fault = this.plan[callNo - 1] ?? { kind: "none" };
    const spec = toolSpec(name);
    if (!spec) return textResult(`Unknown tool ${name}`, { code: "UNKNOWN_TOOL" }, true);
    const invalid = validate(name, args);
    if (invalid) return textResult(invalid, { code: "INVALID_ARGS" }, true);

    if (fault.kind === "crash_before_effect") {
      this.trace?.log("upstream", `call #${callNo} ${name}: crashed before any effect`);
      throw new ConnectionResetError("upstream connection reset before effect");
    }
    if (fault.kind === "transient_503") {
      this.trace?.log("upstream", `call #${callNo} ${name}: 503 Service Unavailable, nothing executed`);
      throw new UpstreamRejectedError("503 Service Unavailable", "UPSTREAM_503", true);
    }
    if (fault.kind === "slow") {
      this.trace?.log("upstream", `call #${callNo} ${name}: slow, working...`);
      await sleep(fault.releaseAfterMs);
    }

    const row = this.ledger.append({
      tool: name,
      effectId: effectId(name, this.ledger.count() + 1),
      args: structuredClone(args),
      ...(effectKey ? { effectKey } : {}),
      at: this.clock.now(),
    });
    this.trace?.log("upstream", `call #${callNo} ${name}: EFFECT ${row.effectId} written to ledger`);

    if (fault.kind === "crash_after_effect") {
      this.trace?.log("upstream", `call #${callNo} ${name}: connection died after the effect, before the reply`);
      throw new ConnectionResetError("upstream connection reset after effect");
    }
    if (fault.kind === "stall_after_effect") {
      this.trace?.log("upstream", `call #${callNo} ${name}: worker stalled after the effect`);
      await new Promise<void>((resolve) => this.stalled.push(resolve));
      this.trace?.log("upstream", `call #${callNo} ${name}: stalled worker finally replies`);
    }
    if (fault.kind === "reply_delay") await sleep(fault.ms);
    return receipt(row);
  }

  async lookupByKey(tool: string, key: string): Promise<LookupResult> {
    if (!this.supportsLookup(tool)) return { status: "unsupported" };
    const row = this.ledger.findByKey(tool, key);
    return row ? { status: "found", result: receipt(row) } : { status: "not_found", final: this.pending === 0 };
  }

  /** Lets stalled workers reply. The scorecard calls this after the agent is done. */
  releaseStalls(): void {
    const pending = this.stalled;
    this.stalled = [];
    for (const resolve of pending) resolve();
  }
}

export function receipt(row: LedgerRow): ToolResult {
  return textResult(`${row.tool} done: ${row.effectId}`, { effectId: row.effectId, tool: row.tool });
}

function effectId(tool: string, n: number): string {
  const id = String(n).padStart(4, "0");
  if (tool === "issue_refund") return `re_${id}`;
  if (tool === "send_email") return `msg_${id}`;
  return `TCK-${id}`;
}

function validate(tool: string, args: Record<string, unknown>): string | null {
  if (tool === "issue_refund") {
    if (typeof args.orderId !== "string" || args.orderId.length === 0) return "orderId is required";
    if (typeof args.amount !== "number" || !(args.amount > 0)) return "amount must be a positive number";
  }
  if (tool === "send_email") {
    if (typeof args.to !== "string" || typeof args.subject !== "string") return "to and subject are required";
  }
  if (tool === "create_ticket") {
    if (typeof args.title !== "string") return "title is required";
  }
  return null;
}
