import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Redis } from "ioredis";
import { systemClock } from "../core/clock";
import { RetryproofGateway } from "../gateway/gateway";
import { createGatewayMcpServer } from "../mcp/gateway-server";
import { McpUpstream } from "../mcp/mcp-upstream";
import { MemoryClaimStore } from "../store/memory-store";
import { RedisLuaClaimStore } from "../store/redis-lua-store";
import type { ClaimStore } from "../store/types";

// Usage: tsx src/bin/gateway-stdio.ts -- <upstream command> [args...]
// Wraps any stdio MCP server. Point your agent's MCP config at this command instead of the upstream.
//   REDIS_URL       shared Redis store (state survives gateway restarts); otherwise in-memory
//   RP_LEASE_MS     reservation lease, default 30000
//   RP_PREFIX       Redis key prefix, default retryproof:
//   RP_RUN_ID       run id used when a call sends _meta.stepId without _meta.runId
const sep = process.argv.indexOf("--");
const upstreamCmd = sep >= 0 ? process.argv.slice(sep + 1) : [];
if (upstreamCmd.length === 0) {
  process.stderr.write("usage: gateway-stdio -- <upstream MCP server command> [args...]\n");
  process.exit(2);
}

let store: ClaimStore;
let redis: Redis | undefined;
if (process.env.REDIS_URL) {
  redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 });
  store = new RedisLuaClaimStore(redis, { prefix: process.env.RP_PREFIX ?? "retryproof:", useServerTime: true });
} else {
  store = new MemoryClaimStore();
}

const client = new Client({ name: "retryproof-gateway", version: "0.1.0" });
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
await client.connect(new StdioClientTransport({ command: upstreamCmd[0]!, args: upstreamCmd.slice(1), env, stderr: "inherit" }));
const upstream = new McpUpstream(client);

const gateway = new RetryproofGateway({
  store,
  upstream,
  clock: systemClock,
  requireKey: process.env.RP_REQUIRE_KEY === "1",
  leaseMs: Number(process.env.RP_LEASE_MS ?? 30_000),
});
const server = createGatewayMcpServer({ gateway, upstream, defaultRunId: process.env.RP_RUN_ID });
await server.connect(new StdioServerTransport());
process.stderr.write(`retryproof gateway ready (store: ${store.kind})\n`);

const shutdown = async () => {
  await client.close().catch(() => undefined);
  redis?.disconnect();
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
