import { ConnectionLostError, ProcessKilledError } from "../core/errors";
import type { Trace } from "../core/trace";
import type { ToolCaller, ToolRequest, ToolResult } from "../core/types";
import type { RetryproofGateway } from "./gateway";

/**
 * Plays the role of a process supervisor. When the gateway is killed, the client sees a dropped
 * connection and the next call reaches a fresh gateway process that shares only the store.
 */
export class GatewayHost implements ToolCaller {
  gateway: RetryproofGateway;
  restarts = 0;

  constructor(
    private readonly spawn: () => RetryproofGateway,
    private readonly trace?: Trace,
  ) {
    this.gateway = spawn();
  }

  async callTool(request: ToolRequest): Promise<ToolResult> {
    try {
      return await this.gateway.callTool(request);
    } catch (error) {
      if (error instanceof ProcessKilledError) {
        this.restarts += 1;
        this.gateway = this.spawn();
        this.trace?.log("harness", "gateway process restarted with empty memory, same store");
        throw new ConnectionLostError("gateway connection lost");
      }
      throw error;
    }
  }
}
