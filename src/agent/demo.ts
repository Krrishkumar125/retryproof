import { ManualClock } from "../core/clock";
import { Trace } from "../core/trace";
import { FaultTransport } from "../faults/transport";
import { RetryproofGateway } from "../gateway/gateway";
import { MemoryClaimStore } from "../store/memory-store";
import { InProcessUpstream, NaiveCaller } from "../upstream/clients";
import { Ledger } from "../upstream/ledger";
import { UpstreamToolServer } from "../upstream/tool-server";
import { DEMO_TASK, runRetryAgent, type LlmConfig } from "./retry-agent";

// Same agent, same injected fault (the first reply is lost), with and without Retryproof.
// Set GROQ_API_KEY to let a live model plan the tool calls. Without it a deterministic planner runs.
const llm: LlmConfig | undefined = process.env.GROQ_API_KEY
  ? { apiKey: process.env.GROQ_API_KEY, ...(process.env.GROQ_MODEL ? { model: process.env.GROQ_MODEL } : {}) }
  : undefined;

for (const mode of ["naive", "gateway"] as const) {
  const clock = new ManualClock();
  const trace = new Trace((e) => console.log(`  [${mode}] ${e.actor.padEnd(9)} ${e.message}`));
  const ledger = new Ledger();
  const upstream = new UpstreamToolServer({ ledger, clock, trace });
  const inner =
    mode === "naive"
      ? new NaiveCaller(upstream)
      : new RetryproofGateway({ store: new MemoryClaimStore(), upstream: new InProcessUpstream(upstream), clock, trace });
  const transport = new FaultTransport(inner, ["drop_reply"], trace);
  console.log(`\n=== ${mode} ===`);
  const run = await runRetryAgent({ task: DEMO_TASK, caller: transport, clock, runId: "demo-run", trace, ...(llm ? { llm } : {}) });
  console.log(`  planner: ${run.planner === "llm" ? "live model" : "deterministic policy agent (no GROQ_API_KEY)"}`);
  console.log(`  refunds in ledger: ${ledger.count("issue_refund")}, emails: ${ledger.count("send_email")}`);
}
