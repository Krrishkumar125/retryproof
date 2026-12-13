import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Real processes, real Redis, real SIGKILL. Runs when REDIS_URL is set.
const redisUrl = process.env.REDIS_URL;
const root = resolve(import.meta.dirname, "../..");
const tsx = join(root, "node_modules/.bin/tsx");

function spawnGateway(env: Record<string, string>) {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) base[k] = v;
  const transport = new StdioClientTransport({
    command: tsx,
    args: ["src/bin/gateway-stdio.ts", "--", tsx, "src/bin/upstream-stdio.ts"],
    cwd: root,
    env: { ...base, ...env },
    stderr: "ignore",
  });
  return transport;
}

const rows = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!redisUrl)("kill -9 the gateway process mid-call (stdio + Redis)", () => {
  it("restarted gateway finds the record in doubt, reconciles, and the refund stays at one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retryproof-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const env = { REDIS_URL: redisUrl!, RP_PREFIX: `retryproof:kill9:${Date.now()}:`, LEDGER_PATH: ledgerPath, RP_LEASE_MS: "1000" };
    const call = { name: "issue_refund", arguments: { orderId: "A-1001", amount: 25, currency: "USD" }, _meta: { idempotencyKey: "kill9-refund" } };

    const t1 = spawnGateway({ ...env, RP_REPLY_DELAY_MS: "4000" });
    const c1 = new Client({ name: "agent", version: "0.0.0" });
    await c1.connect(t1);
    const pending = c1.callTool(call).catch((e: unknown) => e);
    for (let i = 0; i < 100 && rows(ledgerPath) === 0; i++) await wait(100);
    expect(rows(ledgerPath)).toBe(1);
    process.kill(t1.pid!, "SIGKILL");
    expect(await pending).toBeInstanceOf(Error);
    await wait(1_300);

    const t2 = spawnGateway({ ...env, RP_REPLY_DELAY_MS: "0" });
    const c2 = new Client({ name: "agent", version: "0.0.0" });
    await c2.connect(t2);
    const retry = await c2.callTool(call);
    const meta = (retry._meta as { retryproof?: { state?: string; resolvedBy?: string } }).retryproof;
    expect(retry.isError).toBeFalsy();
    expect(meta).toMatchObject({ state: "completed", resolvedBy: "reconcile" });
    const replay = await c2.callTool(call);
    expect((replay._meta as { retryproof?: { replayed?: boolean } }).retryproof?.replayed).toBe(true);
    expect(rows(ledgerPath)).toBe(1);
    await c2.close();
  }, 40_000);
});
