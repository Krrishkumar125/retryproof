import { describe, expect, it } from "vitest";
import { runRetryAgent } from "../../src/agent/retry-agent";
import { ManualClock } from "../../src/core/clock";
import { FaultTransport } from "../../src/faults/transport";
import { RetryproofGateway } from "../../src/gateway/gateway";
import { MemoryClaimStore } from "../../src/store/memory-store";
import { InProcessUpstream, NaiveCaller } from "../../src/upstream/clients";
import { Ledger } from "../../src/upstream/ledger";
import { UpstreamToolServer } from "../../src/upstream/tool-server";

function rig(mode: "naive" | "gateway") {
  const clock = new ManualClock();
  const ledger = new Ledger();
  const upstream = new UpstreamToolServer({ ledger, clock });
  const inner =
    mode === "naive" ? new NaiveCaller(upstream) : new RetryproofGateway({ store: new MemoryClaimStore(), upstream: new InProcessUpstream(upstream), clock });
  return { clock, ledger, caller: new FaultTransport(inner, ["drop_reply"]) };
}

/** A scripted OpenAI-compatible endpoint: first turn asks for a refund, second turn ends. */
function fakeLlm() {
  const bodies: unknown[] = [];
  const fetchImpl = (async (_url: string, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? "{}"));
    const first = bodies.length === 1;
    const message = first
      ? {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "issue_refund", arguments: '{"orderId":"A-1001","amount":25,"currency":"USD"}' } }],
        }
      : { role: "assistant", content: "Refund issued." };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies };
}

describe("retry agent", () => {
  it("LLM path: the model proposes once, code retries, the gateway keeps it to one refund", async () => {
    const { clock, ledger, caller } = rig("gateway");
    const llm = fakeLlm();
    const run = await runRetryAgent({ task: "refund", caller, clock, runId: "r1", llm: { apiKey: "test", fetchImpl: llm.fetchImpl } });
    expect(run.planner).toBe("llm");
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.outcome).toMatchObject({ status: "success", attempts: 2 });
    expect(ledger.count("issue_refund")).toBe(1);
    expect(llm.bodies).toHaveLength(2);
  });

  it("LLM path without the gateway double refunds on a lost reply", async () => {
    const { clock, ledger, caller } = rig("naive");
    const llm = fakeLlm();
    await runRetryAgent({ task: "refund", caller, clock, runId: "r1", llm: { apiKey: "test", fetchImpl: llm.fetchImpl } });
    expect(ledger.count("issue_refund")).toBe(2);
  });

  it("deterministic planner is labelled and completes both steps", async () => {
    const { clock, ledger, caller } = rig("gateway");
    const run = await runRetryAgent({ task: "refund", caller, clock, runId: "r1" });
    expect(run.planner).toBe("deterministic");
    expect(ledger.count("issue_refund")).toBe(1);
    expect(ledger.count("send_email")).toBe(1);
  });
});
