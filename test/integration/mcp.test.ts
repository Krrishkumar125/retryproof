import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/core/clock";
import { RetryproofGateway } from "../../src/gateway/gateway";
import { createGatewayMcpServer } from "../../src/mcp/gateway-server";
import { McpUpstream } from "../../src/mcp/mcp-upstream";
import { createUpstreamMcpServer, LOOKUP_TOOL } from "../../src/mcp/upstream-server";
import { MemoryClaimStore } from "../../src/store/memory-store";
import { Ledger } from "../../src/upstream/ledger";
import { UpstreamToolServer, type UpstreamFault } from "../../src/upstream/tool-server";

// Full MCP path with the official SDK: agent Client -> gateway Server -> gateway Client -> upstream Server.
async function stack(faults: UpstreamFault[] = []) {
  const clock = new ManualClock();
  const ledger = new Ledger();
  const tools = new UpstreamToolServer({ ledger, clock });
  tools.setFaultPlan(faults);

  const [upClientT, upServerT] = InMemoryTransport.createLinkedPair();
  await createUpstreamMcpServer(tools).connect(upServerT);
  const upClient = new Client({ name: "gateway-upstream-client", version: "0.0.0" });
  await upClient.connect(upClientT);
  const upstream = new McpUpstream(upClient);

  const gateway = new RetryproofGateway({ store: new MemoryClaimStore(), upstream, clock });
  const [agentT, gwServerT] = InMemoryTransport.createLinkedPair();
  await createGatewayMcpServer({ gateway, upstream }).connect(gwServerT);
  const agent = new Client({ name: "agent", version: "0.0.0" });
  await agent.connect(agentT);
  return { agent, ledger, gateway };
}

const refund = { orderId: "A-1001", amount: 25, currency: "USD" };

describe("MCP gateway over the official SDK", () => {
  it("lists upstream tools and hides the reconcile hook", async () => {
    const { agent } = await stack();
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["create_ticket", "issue_refund", "send_email"]);
    expect(tools.some((t) => t.name === LOOKUP_TOOL)).toBe(false);
  });

  it("a retried tools/call with the same _meta key runs once and replays", async () => {
    const { agent, ledger } = await stack();
    const call = { name: "issue_refund", arguments: refund, _meta: { idempotencyKey: "A-1001-refund" } };
    const first = await agent.callTool(call);
    const second = await agent.callTool(call);
    expect(ledger.count()).toBe(1);
    expect(second.content).toEqual(first.content);
    expect((second._meta as { retryproof?: { replayed?: boolean } }).retryproof?.replayed).toBe(true);
  });

  it("runId and stepId in _meta also dedupe, a new stepId runs again", async () => {
    const { agent, ledger } = await stack();
    await agent.callTool({ name: "issue_refund", arguments: refund, _meta: { runId: "r", stepId: "1" } });
    await agent.callTool({ name: "issue_refund", arguments: refund, _meta: { runId: "r", stepId: "1" } });
    await agent.callTool({ name: "issue_refund", arguments: refund, _meta: { runId: "r", stepId: "2" } });
    expect(ledger.count()).toBe(2);
  });

  it("an upstream crash after the effect is reconciled through the MCP lookup tool", async () => {
    const { agent, ledger } = await stack([{ kind: "crash_after_effect" }]);
    const r = await agent.callTool({ name: "issue_refund", arguments: refund, _meta: { idempotencyKey: "k-crash" } });
    expect(r.isError).toBeFalsy();
    expect((r._meta as { retryproof?: { resolvedBy?: string } }).retryproof?.resolvedBy).toBe("reconcile");
    expect(ledger.count()).toBe(1);
  });

  it("a 503 with effect none is recorded as retryable and the retry succeeds once", async () => {
    const { agent, ledger } = await stack([{ kind: "transient_503" }]);
    const call = { name: "issue_refund", arguments: refund, _meta: { idempotencyKey: "k-503" } };
    const a = await agent.callTool(call);
    expect(a.isError).toBe(true);
    expect((a.structuredContent as { retryable?: boolean }).retryable).toBe(true);
    const b = await agent.callTool(call);
    expect(b.isError).toBeFalsy();
    expect(ledger.count()).toBe(1);
  });

  it("send_email crash returns IN_DOUBT to the MCP client", async () => {
    const { agent, ledger, gateway } = await stack([{ kind: "crash_after_effect" }]);
    const r = await agent.callTool({ name: "send_email", arguments: { to: "a@example.com", subject: "s" }, _meta: { idempotencyKey: "k-mail" } });
    expect((r.structuredContent as { code?: string }).code).toBe("IN_DOUBT");
    expect(await gateway.listInDoubt()).toHaveLength(1);
    expect(ledger.count()).toBe(1);
  });
});
