import type { ToolCaller, ToolRequest, ToolResult } from "../core/types";
import type { UpstreamClient } from "../gateway/gateway";
import type { LookupResult, UpstreamToolServer } from "./tool-server";

/** Gateway-side adapter for the in-process upstream. Forwards the idempotency key. */
export class InProcessUpstream implements UpstreamClient {
  constructor(private readonly server: UpstreamToolServer) {}
  callTool(input: { name: string; arguments: Record<string, unknown>; idempotencyKey?: string }): Promise<ToolResult> {
    return this.server.callTool(input.name, input.arguments, input.idempotencyKey);
  }
  lookupByKey(tool: string, key: string): Promise<LookupResult> {
    return this.server.lookupByKey(tool, key);
  }
}

/** The baseline: the agent's call goes straight to the tool. Every delivery executes. */
export class NaiveCaller implements ToolCaller {
  constructor(private readonly server: UpstreamToolServer) {}
  callTool(request: ToolRequest): Promise<ToolResult> {
    return this.server.callTool(request.name, request.arguments);
  }
}
