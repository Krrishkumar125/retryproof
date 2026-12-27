import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryClaimStore } from "../../src/store/memory-store";
import { RedisLuaClaimStore } from "../../src/store/redis-lua-store";
import type { ClaimStore } from "../../src/store/types";

// One contract, two implementations. The Redis half runs when REDIS_URL is set (CI starts a Redis service).
const redisUrl = process.env.REDIS_URL;
const redis = redisUrl ? new Redis(redisUrl) : undefined;
afterAll(() => redis?.disconnect());

let n = 0;
const factories: [string, (() => ClaimStore) | undefined][] = [
  ["memory", () => new MemoryClaimStore()],
  ["redis-lua", redis ? () => new RedisLuaClaimStore(redis, { prefix: `retryproof:test:${Date.now()}:${n++}:`, retentionMs: 60_000 }) : undefined],
];

const T0 = 1_000_000;
const input = (now = T0, fingerprint = "fp") => ({ fingerprint, tool: "issue_refund", leaseMs: 1_000, now });

for (const [name, make] of factories) {
  describe.skipIf(!make)(`ClaimStore contract: ${name}`, () => {
    const store = () => make!();

    it("first claim acquires with token 1, a second claim sees in_progress", async () => {
      const s = store();
      const a = await s.claim("k", input());
      expect(a.kind).toBe("acquired");
      expect(a.record.token).toBe(1);
      expect((await s.claim("k", input(T0 + 10))).kind).toBe("in_progress");
    });

    it("complete stores the result and later claims replay it", async () => {
      const s = store();
      await s.claim("k", input());
      expect(await s.markDispatched("k", 1, T0)).toBe(true);
      expect(await s.complete("k", 1, '{"content":[]}', "upstream", T0 + 5)).toBe(true);
      const again = await s.claim("k", input(T0 + 10));
      expect(again.kind).toBe("completed");
      expect(again.record.resultJson).toBe('{"content":[]}');
      expect(again.record.history.map((h) => h.state)).toEqual(["reserved", "completed"]);
    });

    it("expired lease before dispatch is safe to re-run with a new fencing token", async () => {
      const s = store();
      await s.claim("k", input());
      const b = await s.claim("k", input(T0 + 1_001));
      expect(b.kind).toBe("acquired");
      expect(b.record.token).toBe(2);
      expect(await s.complete("k", 1, "{}", "upstream", T0 + 1_002)).toBe(false);
      expect(await s.complete("k", 2, "{}", "upstream", T0 + 1_002)).toBe(true);
    });

    it("expired lease after dispatch becomes in_doubt, and stays there", async () => {
      const s = store();
      await s.claim("k", input());
      await s.markDispatched("k", 1, T0);
      expect((await s.claim("k", input(T0 + 1_001))).kind).toBe("in_doubt");
      expect((await s.claim("k", input(T0 + 9_999))).kind).toBe("in_doubt");
    });

    it("a late reply from the original holder completes an in_doubt record", async () => {
      const s = store();
      await s.claim("k", input());
      await s.markDispatched("k", 1, T0);
      await s.claim("k", input(T0 + 1_001));
      expect(await s.complete("k", 1, "{}", "upstream", T0 + 1_100)).toBe(true);
      expect((await s.get("k"))?.resolvedBy).toBe("late_reply");
    });

    it("retryable failure re-acquires, terminal failure does not", async () => {
      const s = store();
      await s.claim("r", input());
      await s.fail("r", 1, { code: "UPSTREAM_503", message: "x", retryable: true }, T0);
      const again = await s.claim("r", input(T0 + 1));
      expect(again.kind).toBe("acquired");
      expect(again.record.token).toBe(2);
      expect(again.record.error).toBeUndefined();

      await s.claim("t", input());
      await s.fail("t", 1, { code: "BAD", message: "x", retryable: false }, T0);
      expect((await s.claim("t", input(T0 + 1))).kind).toBe("failed_terminal");
    });

    it("rejects a key reused with a different fingerprint", async () => {
      const s = store();
      await s.claim("k", input());
      expect((await s.claim("k", input(T0, "other"))).kind).toBe("fingerprint_mismatch");
    });

    it("resolve handles mark_completed and allow_retry, only from in_doubt", async () => {
      const s = store();
      for (const k of ["a", "b"]) {
        await s.claim(k, input());
        await s.markInDoubt(k, 1, "test", T0);
      }
      const done = await s.resolve("a", { action: "mark_completed", by: "human", note: "checked", resultJson: '{"ok":1}', now: T0 + 1 });
      expect(done?.state).toBe("completed");
      expect(done?.note).toBe("checked");
      const retry = await s.resolve("b", { action: "allow_retry", by: "human", now: T0 + 1 });
      expect(retry?.state).toBe("failed");
      expect((await s.claim("b", input(T0 + 2))).kind).toBe("acquired");
      expect(await s.resolve("a", { action: "allow_retry", by: "human", now: T0 + 3 })).toBeNull();
    });

    it("exactly one of 25 concurrent claims acquires", async () => {
      const s = store();
      const outcomes = await Promise.all(Array.from({ length: 25 }, () => s.claim("hot", input())));
      expect(outcomes.filter((o) => o.kind === "acquired")).toHaveLength(1);
      expect(outcomes.filter((o) => o.kind === "in_progress")).toHaveLength(24);
    });

    it("requires an unexpired, undispatched reservation", async () => {
      const s = store();
      await s.claim("one", input());
      expect(await s.markDispatched("one", 1, T0 + 1000)).toBe(false);
      await s.claim("two", input());
      expect(await s.markDispatched("two", 1, T0)).toBe(true);
      expect(await s.markDispatched("two", 1, T0)).toBe(false);
    });

    it("rejects a stale review against a later attempt", async () => {
      const s = store();
      const decision = { action: "allow_retry", by: "human", expectedToken: 1, now: T0 } as const;
      await s.claim("review", input());
      await s.markInDoubt("review", 1, "unknown", T0);
      await s.resolve("review", decision);
      await s.claim("review", input());
      await s.markInDoubt("review", 2, "unknown", T0);
      expect(await s.resolve("review", decision)).toBeNull();
      expect((await s.get("review"))?.state).toBe("in_doubt");
    });

    it("lists records", async () => {
      const s = store();
      await s.claim("one", input());
      await s.claim("two", input());
      expect((await s.list()).map((r) => r.key).sort()).toEqual(["one", "two"]);
    });
  });
}

it.skipIf(!redis)("only applies retention to settled Redis claims", async () => {
  const prefix = "retryproof:ttl:" + Date.now() + ":";
  const s = new RedisLuaClaimStore(redis!, { prefix, retentionMs: 60000 });
  const key = prefix + "claim:k";
  await s.claim("k", input());
  expect(await redis!.pttl(key)).toBe(-1);
  await s.markDispatched("k", 1, T0);
  await s.markInDoubt("k", 1, "timeout", T0);
  expect(await redis!.pttl(key)).toBe(-1);
  await s.complete("k", 1, "{}", "upstream", T0);
  expect(await redis!.pttl(key)).toBeGreaterThan(0);
});
