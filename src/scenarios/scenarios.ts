import { runStep, type AgentStep, type RetryPolicy, type StepOutcome } from "../agent/policy";
import { ManualClock } from "../core/clock";
import { Trace } from "../core/trace";
import type { ToolCaller } from "../core/types";
import { FaultTransport, type TransportFault } from "../faults/transport";
import { RetryproofGateway, type KillSwitch } from "../gateway/gateway";
import { GatewayHost } from "../gateway/host";
import { MemoryClaimStore } from "../store/memory-store";
import type { ClaimRecord, ClaimStore } from "../store/types";
import { InProcessUpstream, NaiveCaller } from "../upstream/clients";
import { Ledger, type LedgerRow } from "../upstream/ledger";
import { UpstreamToolServer, type UpstreamFault } from "../upstream/tool-server";

export type Mode = "naive" | "gateway";
export const LEASE_MS = 30_000;

export interface ScenarioContext {
  mode: Mode;
  caller: ToolCaller;
  clock: ManualClock;
  trace: Trace;
  host?: GatewayHost;
  step(step: AgentStep, policy?: Partial<RetryPolicy>): Promise<StepOutcome>;
}

export interface ScenarioDef {
  id: number;
  slug: string;
  title: string;
  story: string;
  expectedRows: number;
  upstreamFaults?: UpstreamFault[];
  /** Naive path equivalent when the gateway variant uses the kill switch. */
  naiveUpstreamFaults?: UpstreamFault[];
  transportFaults?: TransportFault[];
  killGatewayAfterEffect?: boolean;
  /** Extra gateway-only assertion. Returns a failure reason or null. */
  gatewayCheck?: (r: { outcomes: StepOutcome[]; records: ClaimRecord[] }) => string | null;
  run(ctx: ScenarioContext): Promise<StepOutcome[]>;
}

const REFUND = { orderId: "A-1001", amount: 25, currency: "USD" };
const EMAIL = { to: "customer@example.com", subject: "Your refund is on the way", body: "Synthetic demo message." };
const refundStep = (stepId = "refund"): AgentStep => ({ tool: "issue_refund", args: REFUND, runId: "run-1", stepId });
const emailStep = (): AgentStep => ({ tool: "send_email", args: EMAIL, runId: "run-1", stepId: "notify" });

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 1,
    slug: "happy_path_refund",
    title: "Happy path refund",
    story: "One clean call. Both paths must produce exactly one refund.",
    expectedRows: 1,
    run: async (c) => [await c.step(refundStep())],
  },
  {
    id: 2,
    slug: "reply_lost_after_effect",
    title: "Reply lost after the effect",
    story: "The refund runs, the reply is dropped, the agent retries.",
    expectedRows: 1,
    transportFaults: ["drop_reply"],
    run: async (c) => [await c.step(refundStep())],
  },
  {
    id: 3,
    slug: "crash_before_effect",
    title: "Upstream crash before the effect",
    story: "Upstream dies before writing anything. A retry must run once, not zero times.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "crash_before_effect" }],
    run: async (c) => [await c.step(refundStep())],
  },
  {
    id: 4,
    slug: "crash_after_effect_before_reply",
    title: "kill -9 after the effect, before the commit",
    story: "The refund lands, then the process dies before recording it. After restart the agent retries.",
    expectedRows: 1,
    killGatewayAfterEffect: true,
    naiveUpstreamFaults: [{ kind: "crash_after_effect" }],
    gatewayCheck: ({ records }) =>
      records[0]?.resolvedBy === "reconcile" ? null : "expected the reconcile hook to resolve the record",
    run: async (c) => [await c.step(refundStep(), { backoffMs: LEASE_MS + 5_000 })],
  },
  {
    id: 5,
    slug: "duplicate_delivery_sequential",
    title: "Duplicate delivery",
    story: "The network delivers the same tools/call twice.",
    expectedRows: 1,
    transportFaults: ["duplicate"],
    run: async (c) => [await c.step(refundStep())],
  },
  {
    id: 6,
    slug: "concurrent_identical_calls",
    title: "Five concurrent identical calls",
    story: "A parallel tool runner fires the same refund five times at once.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "slow", releaseAfterMs: 15 }],
    run: async (c) => Promise.all(Array.from({ length: 5 }, () => c.step(refundStep()))),
  },
  {
    id: 7,
    slug: "timeout_then_retry_email",
    title: "Client timeout, then retry (email)",
    story: "The email provider is slow, the client times out and retries while the first send is still running.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "slow", releaseAfterMs: 25 }],
    transportFaults: ["timeout"],
    run: async (c) => [await c.step(emailStep(), { backoffMs: 1_000 })],
  },
  {
    id: 8,
    slug: "lease_expiry_in_doubt_no_reconcile",
    title: "Lease expiry on a tool with no lookup",
    story: "The worker sends the email, then stalls past its lease. The email API cannot be queried by key.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "stall_after_effect" }],
    transportFaults: ["timeout"],
    gatewayCheck: ({ outcomes }) =>
      outcomes[0]?.status === "in_doubt" ? null : "expected the agent to receive IN_DOUBT and stop",
    run: async (c) => [await c.step(emailStep(), { backoffMs: LEASE_MS + 1_000 })],
  },
  {
    id: 9,
    slug: "human_resolve_in_doubt",
    title: "Human resolves an in-doubt email",
    story: "The connection dies after the send. A reviewer checks the provider and confirms it went out.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "crash_after_effect" }],
    gatewayCheck: ({ outcomes, records }) => {
      if (outcomes[0]?.status !== "in_doubt") return "expected IN_DOUBT before the human step";
      if (outcomes[1]?.status !== "success") return "expected the retry after resolution to succeed";
      return records[0]?.resolvedBy === "human" ? null : "expected resolvedBy human";
    },
    run: async (c) => {
      const first = await c.step(emailStep());
      if (c.host && first.status === "in_doubt") {
        const key = String(first.result.structuredContent?.key);
        await c.host.gateway.resolveInDoubt(key, "mark_completed", "Reviewer saw msg in the provider log");
        return [first, await c.step(emailStep())];
      }
      return [first];
    },
  },
  {
    id: 10,
    slug: "intentional_repeat_new_key",
    title: "Intentional repeat with a new key",
    story: "Two separate refunds on purpose, each with its own key. Both must run. Guards against over-dedup.",
    expectedRows: 2,
    run: async (c) => [
      await c.step({ ...refundStep("refund-1"), idempotencyKey: "A-1001-refund-1" }),
      await c.step({ ...refundStep("refund-2"), idempotencyKey: "A-1001-refund-2" }),
    ],
  },
  {
    id: 11,
    slug: "args_key_order_canonicalization",
    title: "Retry with reordered argument keys",
    story: "The reply is lost and the retry serializes the same arguments in a different key order.",
    expectedRows: 1,
    transportFaults: ["drop_reply"],
    run: async (c) => [
      await c.step({
        ...refundStep(),
        argsForAttempt: (n) =>
          n === 1 ? { orderId: "A-1001", amount: 25, currency: "USD" } : { currency: "USD", amount: 25, orderId: "A-1001" },
      }),
    ],
  },
  {
    id: 12,
    slug: "retryable_upstream_error_recovery",
    title: "Transient 503, then recovery",
    story: "Upstream answers 503 before doing anything. The retry must succeed once.",
    expectedRows: 1,
    upstreamFaults: [{ kind: "transient_503" }],
    run: async (c) => [await c.step(refundStep())],
  },
];

export interface ModeResult {
  rows: number;
  pass: boolean;
  failure?: string;
  agentOutcomes: string[];
  attempts: number;
  finalStates: string[];
  transitions: string[];
  latencyMs: number;
  restarts: number;
}

export interface ScenarioResult {
  id: number;
  slug: string;
  title: string;
  story: string;
  expectedRows: number;
  naive: ModeResult;
  gateway: ModeResult;
}

export interface RunOptions {
  makeStore?: (scenario: ScenarioDef) => ClaimStore | Promise<ClaimStore>;
  onEvent?: (scenario: ScenarioDef, mode: Mode, event: { actor: string; message: string }) => void;
}

export interface ModeRun {
  result: ModeResult;
  ledger: LedgerRow[];
  records: ClaimRecord[];
  trace: Trace;
}

export async function runScenarioMode(def: ScenarioDef, mode: Mode, options: RunOptions = {}): Promise<ModeRun> {
  const clock = new ManualClock();
  const trace = new Trace((e) => options.onEvent?.(def, mode, e));
  const ledger = new Ledger();
  const upstream = new UpstreamToolServer({ ledger, clock, trace });
  const faults = mode === "naive" ? (def.naiveUpstreamFaults ?? def.upstreamFaults) : def.upstreamFaults;
  upstream.setFaultPlan(faults ?? []);

  let inner: ToolCaller;
  let host: GatewayHost | undefined;
  let store: ClaimStore | undefined;
  if (mode === "gateway") {
    store = options.makeStore ? await options.makeStore(def) : new MemoryClaimStore();
    const killSwitch: KillSwitch = { armed: def.killGatewayAfterEffect === true };
    const s = store;
    host = new GatewayHost(
      () =>
        new RetryproofGateway({
          store: s,
          upstream: new InProcessUpstream(upstream),
          clock,
          trace,
          leaseMs: LEASE_MS,
          killSwitch,
        }),
      trace,
    );
    inner = host;
  } else {
    inner = new NaiveCaller(upstream);
  }
  const transport = new FaultTransport(inner, def.transportFaults ?? [], trace);
  const ctx: ScenarioContext = {
    mode,
    caller: transport,
    clock,
    trace,
    ...(host ? { host } : {}),
    step: (step, policy) =>
      runStep(transport, step, { maxAttempts: 3, backoffMs: 200, ...policy }, { clock, trace }),
  };

  trace.log("harness", `scenario ${def.id} ${def.slug} on the ${mode} path`);
  const started = performance.now();
  const outcomes = await def.run(ctx);
  upstream.releaseStalls();
  await transport.drain();
  const latencyMs = performance.now() - started;

  const records = store ? await store.list() : [];
  const rows = ledger.count();
  let failure: string | undefined;
  if (rows !== def.expectedRows) failure = `ledger has ${rows} effect rows, expected ${def.expectedRows}`;
  if (!failure && mode === "gateway" && def.gatewayCheck) failure = def.gatewayCheck({ outcomes, records }) ?? undefined;
  trace.log("harness", `ledger rows ${rows} (expected ${def.expectedRows}): ${failure ? "FAIL, " + failure : "PASS"}`);

  return {
    result: {
      rows,
      pass: failure === undefined,
      ...(failure ? { failure } : {}),
      agentOutcomes: outcomes.map((o) => o.status),
      attempts: outcomes.reduce((n, o) => n + o.attempts, 0),
      finalStates: records.map((r) => r.state),
      transitions: records.map((r) => r.history.map((h) => h.state).join(" > ")),
      latencyMs: Math.round(latencyMs * 100) / 100,
      restarts: host?.restarts ?? 0,
    },
    ledger: ledger.all(),
    records,
    trace,
  };
}

export async function runScorecard(options: RunOptions = {}): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const def of SCENARIOS) {
    const naive = await runScenarioMode(def, "naive", options);
    const gateway = await runScenarioMode(def, "gateway", options);
    results.push({
      id: def.id,
      slug: def.slug,
      title: def.title,
      story: def.story,
      expectedRows: def.expectedRows,
      naive: naive.result,
      gateway: gateway.result,
    });
  }
  return results;
}

export function summarize(results: ScenarioResult[]): { total: number; naivePass: number; gatewayPass: number } {
  return {
    total: results.length,
    naivePass: results.filter((r) => r.naive.pass).length,
    gatewayPass: results.filter((r) => r.gateway.pass).length,
  };
}
