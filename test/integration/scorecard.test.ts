import { describe, expect, it } from "vitest";
import { runScorecard, SCENARIOS, summarize } from "../../src/scenarios/scenarios";

describe("12 scenario scorecard (memory store)", () => {
  it("Retryproof passes all 12 and the naive path fails the duplicate-effect cases", async () => {
    const results = await runScorecard();
    expect(results).toHaveLength(12);
    expect(SCENARIOS.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(summarize(results)).toEqual({ total: 12, naivePass: 4, gatewayPass: 12 });
    expect(results.map((r) => r.naive.rows)).toEqual([1, 2, 1, 2, 2, 5, 2, 2, 2, 2, 2, 1]);
    expect(results.map((r) => r.gateway.rows)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1]);
  });

  it("the intentional repeat runs twice on both paths (no over-dedup)", async () => {
    const results = await runScorecard();
    const repeat = results.find((r) => r.slug === "intentional_repeat_new_key")!;
    expect(repeat.naive.rows).toBe(2);
    expect(repeat.gateway.rows).toBe(2);
    expect(repeat.gateway.pass).toBe(true);
  });

  it("kill -9 scenario restarts the gateway and resolves through the reconcile hook", async () => {
    const results = await runScorecard();
    const kill = results.find((r) => r.slug === "crash_after_effect_before_reply")!;
    expect(kill.gateway.restarts).toBe(1);
    expect(kill.gateway.transitions[0]).toBe("reserved > in_doubt > completed");
  });
});
