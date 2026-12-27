import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/core/clock";
import { RetryproofGateway, retryproofMeta } from "../../src/gateway/gateway";
import { MemoryClaimStore } from "../../src/store/memory-store";
import { LEASE_MS } from "../../src/scenarios/scenarios";
import { InProcessUpstream } from "../../src/upstream/clients";
import { Ledger } from "../../src/upstream/ledger";
import { UpstreamToolServer, type UpstreamFault } from "../../src/upstream/tool-server";

function setup(faults: UpstreamFault[] = []) {
  const clock = new ManualClock();
  const ledger = new Ledger();
  const upstream = new UpstreamToolServer({ ledger, clock });
  upstream.setFaultPlan(faults);
  const gateway = new RetryproofGateway({ store: new MemoryClaimStore(), upstream: new InProcessUpstream(upstream), clock });
  return { clock, ledger, gateway };
}
const refund = { orderId: "A-1001", amount: 25 };
const meta = { runId: "r", stepId: "s" };

describe("RetryproofGateway", () => {
  it("replays the recorded result for a duplicate and flags it", async () => {
    const { gateway, ledger } = setup();
    const a = await gateway.callTool({ name: "issue_refund", arguments: refund, meta });
    const b = await gateway.callTool({ name: "issue_refund", arguments: refund, meta });
    expect(ledger.count()).toBe(1);
    expect(retryproofMeta(a)).toMatchObject({ state: "completed", replayed: false });
    expect(retryproofMeta(b)).toMatchObject({ state: "completed", replayed: true });
    expect(b.content).toEqual(a.content);
  });

  it("forwards calls with no key material as unprotected instead of guessing", async () => {
    const { gateway, ledger } = setup();
    const r = await gateway.callTool({ name: "issue_refund", arguments: refund });
    await gateway.callTool({ name: "issue_refund", arguments: refund });
    expect(retryproofMeta(r)?.state).toBe("unprotected");
    expect(ledger.count()).toBe(2);
  });

  it("returns a structured IN_DOUBT error when the tool has no lookup", async () => {
    const { gateway, ledger } = setup([{ kind: "crash_after_effect" }]);
    const r = await gateway.callTool({ name: "send_email", arguments: { to: "a@example.com", subject: "s" }, meta });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ code: "IN_DOUBT", retryable: false });
    const again = await gateway.callTool({ name: "send_email", arguments: { to: "a@example.com", subject: "s" }, meta });
    expect(again.structuredContent?.code).toBe("IN_DOUBT");
    expect(ledger.count()).toBe(1);
    expect(await gateway.listInDoubt()).toHaveLength(1);
  });

  it("human allow_retry re-opens the key, and the record keeps who decided", async () => {
    const { gateway, ledger } = setup([{ kind: "crash_before_effect" }]);
    const args = { to: "a@example.com", subject: "s" };
    const r = await gateway.callTool({ name: "send_email", arguments: args, meta });
    expect(r.structuredContent?.code).toBe("IN_DOUBT");
    const key = String(r.structuredContent?.key);
    const resolved = await gateway.resolveInDoubt(key, "allow_retry", "provider log shows nothing sent");
    expect(resolved).toMatchObject({ state: "failed", resolvedBy: "human", note: "provider log shows nothing sent" });
    const ok = await gateway.callTool({ name: "send_email", arguments: args, meta });
    expect(ok.isError).toBeUndefined();
    expect(ledger.count()).toBe(1);
  });

  it("reconcile finds the effect upstream and completes without re-executing", async () => {
    const { gateway, ledger } = setup([{ kind: "crash_after_effect" }]);
    const r = await gateway.callTool({ name: "issue_refund", arguments: refund, meta });
    expect(r.isError).toBeUndefined();
    expect(retryproofMeta(r)).toMatchObject({ state: "completed", resolvedBy: "reconcile" });
    expect(ledger.count()).toBe(1);
  });

  it("rejects a key reused with different arguments", async () => {
    const { gateway, ledger } = setup();
    await gateway.callTool({ name: "issue_refund", arguments: refund, meta: { idempotencyKey: "k1" } });
    const r = await gateway.callTool({ name: "issue_refund", arguments: { ...refund, amount: 99 }, meta: { idempotencyKey: "k1" } });
    expect(r.structuredContent?.code).toBe("KEY_REUSED_WITH_DIFFERENT_ARGS");
    expect(ledger.count()).toBe(1);
  });

  it("caches a tool error as terminal", async () => {
    const { gateway, ledger } = setup();
    const bad = { orderId: "A-1001", amount: -5 };
    const a = await gateway.callTool({ name: "issue_refund", arguments: bad, meta });
    const b = await gateway.callTool({ name: "issue_refund", arguments: bad, meta });
    expect(a.isError).toBe(true);
    expect(retryproofMeta(b)).toMatchObject({ state: "failed", replayed: true });
    expect(ledger.count()).toBe(0);
  });

  it("a holder whose lease lapsed before dispatch steps aside instead of sending (fencing)", async () => {
    const clock = new ManualClock();
    const ledger = new Ledger();
    const upstream = new InProcessUpstream(new UpstreamToolServer({ ledger, clock }));
    class RacyStore extends MemoryClaimStore {
      hook: (() => Promise<void>) | undefined;
      override async markDispatched(key: string, token: number, now: number): Promise<boolean> {
        const h = this.hook;
        this.hook = undefined;
        if (h) await h();
        return super.markDispatched(key, token, now);
      }
    }
    const store = new RacyStore();
    const slowHolder = new RetryproofGateway({ store, upstream, clock, leaseMs: LEASE_MS });
    const other = new RetryproofGateway({ store, upstream, clock, leaseMs: LEASE_MS });
    let otherResult: Awaited<ReturnType<RetryproofGateway["callTool"]>> | undefined;
    store.hook = async () => {
      clock.advance(LEASE_MS + 1);
      otherResult = await other.callTool({ name: "issue_refund", arguments: refund, meta });
    };
    const late = await slowHolder.callTool({ name: "issue_refund", arguments: refund, meta });
    expect(retryproofMeta(otherResult!)).toMatchObject({ state: "completed", replayed: false });
    expect(late.structuredContent?.code).toBe("CLAIM_LOST");
    expect(ledger.count()).toBe(1);
  });
  it("supports requiring intent keys before dispatch", async () => {
    const ledger = new Ledger();
    const upstream = new InProcessUpstream(new UpstreamToolServer({ ledger, clock: new ManualClock() }));
    const strict = new RetryproofGateway({ store: new MemoryClaimStore(), upstream, requireKey: true });
    const result = await strict.callTool({ name: "issue_refund", arguments: refund });
    expect(result.structuredContent?.code).toBe("KEY_REQUIRED");
    expect(ledger.count()).toBe(0);
  });

  it("keeps requests immutable while acquiring a claim", async () => {
    const { gateway, ledger } = setup();
    const args = { ...refund };
    const request = gateway.callTool({ name: "issue_refund", arguments: args, meta });
    args.amount = 999;
    await request;
    expect(ledger.all()[0]?.args.amount).toBe(25);
  });

  it.each(["unavailable", "provisional", "late reply"])("handles a %s lookup conservatively", async (mode) => {
    const store = new MemoryClaimStore();
    let calls = 0;
    const gateway = new RetryproofGateway({ store, upstream: {
      async callTool() { calls++; throw new Error("lost"); },
      async lookupByKey(_tool, key) {
        if (mode === "unavailable") throw new Error("provider down");
        if (mode === "late reply") await store.complete(key, 1, '{"content":[]}', "upstream", 1);
        return { status: "not_found", final: mode === "late reply" };
      },
    } });
    for (let i = 0; i < 2; i++) {
      const r = await gateway.callTool({ name: "issue_refund", arguments: refund, meta });
      expect(retryproofMeta(r)?.state).toBe(mode === "late reply" ? "completed" : "in_doubt");
    }
    expect(calls).toBe(1);
  });
});
