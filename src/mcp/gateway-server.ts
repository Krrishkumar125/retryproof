import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RetryproofGateway } from "../gateway/gateway";
import { LOOKUP_TOOL } from "./upstream-server";
import type { McpUpstream } from "./mcp-upstream";

/**
 * Retryproof as an MCP server. Agents connect to it exactly as they would to the upstream.
 * Pass _meta.idempotencyKey, or _meta.runId and _meta.stepId, on tools/call to get protection.
 */
export function createGatewayMcpServer(options: { gateway: RetryproofGateway; upstream: McpUpstream; defaultRunId?: string }): Server {
  const server = new Server({ name: "retryproof-gateway", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await options.upstream.listTools() }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === LOOKUP_TOOL) throw new Error("Reserved reconciliation tool");
    const meta = request.params._meta ?? {};
    for (const value of [meta.idempotencyKey, meta.runId, meta.stepId]) {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        throw new TypeError("Invalid idempotency metadata");
      }
    }
    const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
    const idempotencyKey = str(meta.idempotencyKey);
    const stepId = str(meta.stepId);
    const runId = str(meta.runId) ?? (stepId ? options.defaultRunId : undefined);
    const result = await options.gateway.callTool({
      name: request.params.name,
      arguments: (request.params.arguments ?? {}) as Record<string, unknown>,
      meta: {
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(runId ? { runId } : {}),
        ...(stepId ? { stepId } : {}),
      },
    });
    return { ...result };
  });
  return server;
}
