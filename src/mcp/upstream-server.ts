import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { UpstreamRejectedError } from "../core/errors";
import { textResult } from "../core/types";
import type { UpstreamToolServer } from "../upstream/tool-server";
import { TOOL_SPECS } from "../upstream/tools";

/** Name of the reconcile hook tool. The gateway calls it and hides it from agents. */
export const LOOKUP_TOOL = "retryproof_lookup";

/** The demo tool provider as a real MCP server (refund, email, ticket, plus the lookup hook). */
export function createUpstreamMcpServer(upstream: UpstreamToolServer): Server {
  const server = new Server({ name: "retryproof-demo-upstream", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...TOOL_SPECS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      {
        name: LOOKUP_TOOL,
        description: "Reconcile hook: report whether an effect with this idempotency key exists.",
        inputSchema: {
          type: "object" as const,
          properties: { tool: { type: "string" }, idempotencyKey: { type: "string" } },
          required: ["tool", "idempotencyKey"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, _meta } = request.params;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (name === LOOKUP_TOOL) {
      const look = await upstream.lookupByKey(String(args.tool), String(args.idempotencyKey));
      return textResult(look.status, { ...look });
    }
    const key = typeof _meta?.idempotencyKey === "string" ? _meta.idempotencyKey : undefined;
    try {
      return await upstream.callTool(name, args, key);
    } catch (error) {
      if (error instanceof UpstreamRejectedError) {
        return textResult(error.message, { code: error.code, retryable: error.retryable, effect: "none" }, true);
      }
      throw error;
    }
  });
  return server;
}
