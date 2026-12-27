import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ConnectionResetError, UpstreamRejectedError } from "../core/errors";
import type { TextContent, ToolResult } from "../core/types";
import type { UpstreamClient } from "../gateway/gateway";
import type { LookupResult } from "../upstream/tool-server";
import { LOOKUP_TOOL } from "./upstream-server";

/**
 * Gateway-side adapter for any MCP tool server reached through the official SDK client.
 * A JSON-RPC or transport failure after send means the outcome is unknown.
 * An isError result marked { retryable: true, effect: "none" } means nothing ran.
 */
export class McpUpstream implements UpstreamClient {
  private hasLookup: boolean | undefined;

  constructor(private readonly client: Client) {}

  async listTools() {
    const { tools } = await this.client.listTools();
    this.hasLookup = tools.some((t) => t.name === LOOKUP_TOOL);
    return tools.filter((t) => t.name !== LOOKUP_TOOL);
  }

  async callTool(input: { name: string; arguments: Record<string, unknown>; idempotencyKey?: string }): Promise<ToolResult> {
    let raw;
    try {
      raw = await this.client.callTool({
        name: input.name,
        arguments: input.arguments,
        ...(input.idempotencyKey ? { _meta: { idempotencyKey: input.idempotencyKey } } : {}),
      });
    } catch (error) {
      throw new ConnectionResetError(`upstream MCP call failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const result = normalize(raw);
    const sc = result.structuredContent;
    if (result.isError && sc?.retryable === true && sc?.effect === "none") {
      throw new UpstreamRejectedError(result.content[0]?.text ?? "rejected", String(sc.code ?? "UPSTREAM_REJECTED"), true);
    }
    return result;
  }

  async lookupByKey(tool: string, key: string): Promise<LookupResult> {
    if (this.hasLookup === undefined) await this.listTools();
    if (!this.hasLookup) return { status: "unsupported" };
    const raw = normalize(await this.client.callTool({ name: LOOKUP_TOOL, arguments: { tool, idempotencyKey: key } }));
    const sc = raw.structuredContent ?? {};
    if (raw.isError) return { status: "unsupported" };
    const receipt = sc.result as Partial<ToolResult> | undefined;
    if (sc.status === "found" && Array.isArray(receipt?.content) && !receipt.isError) {
      return { status: "found", result: receipt as ToolResult };
    }
    if (sc.status === "not_found") return { status: "not_found", final: sc.final === true };
    return { status: "unsupported" };
  }
}

function normalize(raw: unknown): ToolResult {
  const r = raw as { content?: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  const content: TextContent[] = (r.content ?? []).map((c) => {
    const block = c as { type?: string; text?: string };
    return { type: "text", text: block.type === "text" && typeof block.text === "string" ? block.text : JSON.stringify(c) };
  });
  const out: ToolResult = { content };
  if (r.structuredContent) out.structuredContent = r.structuredContent;
  if (r.isError) out.isError = true;
  return out;
}
