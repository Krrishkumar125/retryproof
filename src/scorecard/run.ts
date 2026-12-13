import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Redis } from "ioredis";
import { ManualClock } from "../core/clock";
import { RetryproofGateway } from "../gateway/gateway";
import { MemoryClaimStore } from "../store/memory-store";
import { RedisLuaClaimStore } from "../store/redis-lua-store";
import type { ClaimStore } from "../store/types";
import { InProcessUpstream } from "../upstream/clients";
import { Ledger } from "../upstream/ledger";
import { UpstreamToolServer } from "../upstream/tool-server";
import { runScorecard, summarize, type ScenarioResult } from "../scenarios/scenarios";

const root = resolve(import.meta.dirname, "../..");

async function overhead(makeStore: () => ClaimStore, n = 500): Promise<{ directMsPerCall: number; gatewayMsPerCall: number }> {
  const clock = new ManualClock();
  const direct = new UpstreamToolServer({ ledger: new Ledger(), clock });
  let t = performance.now();
  for (let i = 0; i < n; i++) await direct.callTool("create_ticket", { title: `t${i}` });
  const directMs = (performance.now() - t) / n;

  const upstream = new UpstreamToolServer({ ledger: new Ledger(), clock });
  const gateway = new RetryproofGateway({ store: makeStore(), upstream: new InProcessUpstream(upstream), clock });
  t = performance.now();
  for (let i = 0; i < n; i++) {
    await gateway.callTool({ name: "create_ticket", arguments: { title: `t${i}` }, meta: { runId: "bench", stepId: `s${i}` } });
  }
  const gatewayMs = (performance.now() - t) / n;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { directMsPerCall: r(directMs), gatewayMsPerCall: r(gatewayMs) };
}

function printTable(label: string, results: ScenarioResult[]): void {
  const s = summarize(results);
  console.log(`\n${label}: naive ${s.naivePass}/${s.total}, retryproof ${s.gatewayPass}/${s.total}`);
  for (const r of results) {
    const n = `${r.naive.rows} ${r.naive.pass ? "PASS" : "FAIL"}`;
    const g = `${r.gateway.rows} ${r.gateway.pass ? "PASS" : "FAIL"}`;
    console.log(`  ${String(r.id).padStart(2)} ${r.slug.padEnd(36)} expected ${r.expectedRows}  naive ${n.padEnd(7)} retryproof ${g.padEnd(7)} ${r.gateway.transitions.join(" | ")}`);
  }
}

async function main(): Promise<void> {
  const runs: { store: "memory" | "redis"; scenarios: ScenarioResult[]; summary: ReturnType<typeof summarize>; overhead: Awaited<ReturnType<typeof overhead>> }[] = [];

  const memoryResults = await runScorecard();
  runs.push({ store: "memory", scenarios: memoryResults, summary: summarize(memoryResults), overhead: await overhead(() => new MemoryClaimStore()) });
  printTable("memory store", memoryResults);

  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    const redis = new Redis(redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
    const nonce = `sc:${Date.now()}:`;
    try {
      const redisResults = await runScorecard({
        makeStore: (def) => new RedisLuaClaimStore(redis, { prefix: `retryproof:${nonce}${def.id}:`, retentionMs: 10 * 60 * 1000 }),
      });
      let benchN = 0;
      const bench = await overhead(() => new RedisLuaClaimStore(redis, { prefix: `retryproof:${nonce}bench${benchN++}:`, retentionMs: 10 * 60 * 1000 }));
      runs.push({ store: "redis", scenarios: redisResults, summary: summarize(redisResults), overhead: bench });
      printTable("redis lua store", redisResults);
    } finally {
      redis.disconnect();
    }
  } else {
    console.log("\nREDIS_URL not set: skipped the Redis Lua run (memory store uses the same state machine).");
  }

  const primary = runs[runs.length - 1]!;
  const output = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    primaryStore: primary.store,
    summary: primary.summary,
    scenarios: primary.scenarios,
    runs: runs.map((r) => ({ store: r.store, summary: r.summary, overhead: r.overhead, scenarios: r.scenarios })),
  };
  for (const target of ["results/scorecard.json", "dashboard/public/results.json"]) {
    const path = resolve(root, target);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(output, null, 2) + "\n");
  }
  console.log("\nwrote results/scorecard.json and dashboard/public/results.json");
  for (const r of runs) {
    console.log(`overhead (${r.store}): direct ${r.overhead.directMsPerCall} ms/call, through gateway ${r.overhead.gatewayMsPerCall} ms/call`);
  }
  const failed = runs.some((r) => r.summary.gatewayPass !== r.summary.total);
  if (failed) {
    console.error("Retryproof failed at least one scenario");
    process.exitCode = 1;
  }
}

await main();
