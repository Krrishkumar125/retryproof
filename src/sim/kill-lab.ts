import { runStep, type StepOutcome } from "../agent/policy";
import { ManualClock } from "../core/clock";
import { Trace, type TraceEvent } from "../core/trace";
import { FaultTransport } from "../faults/transport";
import { RetryproofGateway, type KillSwitch } from "../gateway/gateway";
import { GatewayHost } from "../gateway/host";
import { LEASE_MS } from "../scenarios/scenarios";
import { MemoryClaimStore } from "../store/memory-store";
import type { ClaimRecord } from "../store/types";
import { InProcessUpstream } from "../upstream/clients";
import { Ledger, type LedgerRow } from "../upstream/ledger";
import { UpstreamToolServer } from "../upstream/tool-server";

/**
 * Interactive kill -9 demo for the dashboard. Auto-reconcile is off so the record waits in the
 * human queue, where the reviewer can run the reconcile hook, confirm, or allow a retry.
 *
 * The kill is simulated in the browser: a kill switch throws ProcessKilledError after the upstream
 * effect and before the commit, and GatewayHost restarts the gateway with the same store. It is not
 * an OS signal. The real two-process kill -9 test, which sends SIGKILL to a gateway process over
 * stdio with Redis, is test/integration/kill9.test.ts.
 */
export class KillLab {
  readonly clock = new ManualClock();
  readonly trace: Trace;
  readonly ledger = new Ledger();
  readonly store = new MemoryClaimStore();
  private readonly upstream: UpstreamToolServer;
  private readonly host: GatewayHost;
  private readonly killSwitch: KillSwitch = { armed: true };
  private readonly step = {
    tool: "issue_refund",
    args: { orderId: "A-1001", amount: 25, currency: "USD" },
    runId: "lab-run",
    stepId: "refund",
  };

  constructor(onEvent?: (e: TraceEvent) => void) {
    this.trace = new Trace(onEvent);
    this.upstream = new UpstreamToolServer({ ledger: this.ledger, clock: this.clock, trace: this.trace });
    this.host = new GatewayHost(
      () =>
        new RetryproofGateway({
          store: this.store,
          upstream: new InProcessUpstream(this.upstream),
          clock: this.clock,
          trace: this.trace,
          leaseMs: LEASE_MS,
          autoReconcile: false,
          killSwitch: this.killSwitch,
        }),
      this.trace,
    );
  }

  private agentStep(): Promise<StepOutcome> {
    const transport = new FaultTransport(this.host, [], this.trace);
    return runStep(transport, this.step, { maxAttempts: 3, backoffMs: LEASE_MS + 5_000 }, { clock: this.clock, trace: this.trace });
  }

  async start(): Promise<StepOutcome> {
    this.trace.log("harness", "agent asks for a 25 USD refund; the gateway will be killed mid-call (simulated in browser)");
    return this.agentStep();
  }

  async records(): Promise<ClaimRecord[]> {
    return this.store.list();
  }

  rows(): LedgerRow[] {
    return this.ledger.all();
  }

  private async key(): Promise<string> {
    const rec = (await this.store.list())[0];
    if (!rec) throw new Error("no record yet");
    return rec.key;
  }

  async runReconcile(): Promise<StepOutcome> {
    const key = await this.key();
    this.trace.log("human", "reviewer runs the reconcile hook (upstream lookup by key)");
    await this.host.gateway.reconcile(key, this.step.tool);
    return this.agentStep();
  }

  async confirmExecuted(note: string): Promise<StepOutcome> {
    await this.host.gateway.resolveInDoubt(await this.key(), "mark_completed", note);
    return this.agentStep();
  }

  async allowRetry(note: string): Promise<StepOutcome> {
    await this.host.gateway.resolveInDoubt(await this.key(), "allow_retry", note);
    return this.agentStep();
  }
}
