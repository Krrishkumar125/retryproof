/** A text content block, the only content kind the demo tools produce. */
export interface TextContent {
  type: "text";
  text: string;
}

/** Shape of an MCP tools/call result, narrowed to what Retryproof needs. */
export interface ToolResult {
  content: TextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** Idempotency inputs an agent can pass in tools/call params._meta. */
export interface CallMeta {
  idempotencyKey?: string;
  runId?: string;
  stepId?: string;
}

/** One tools/call as the agent issues it. */
export interface ToolRequest {
  name: string;
  arguments: Record<string, unknown>;
  meta?: CallMeta;
}

/** Anything that can serve a tools/call: the naive path, the gateway, a fault wrapper. */
export interface ToolCaller {
  callTool(request: ToolRequest): Promise<ToolResult>;
}

export function textResult(text: string, structuredContent?: Record<string, unknown>, isError = false): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text }] };
  if (structuredContent) result.structuredContent = structuredContent;
  if (isError) result.isError = true;
  return result;
}
