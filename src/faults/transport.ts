import { sleep } from "../core/clock";
import { ReplyLostError, TimeoutError } from "../core/errors";
import type { Trace } from "../core/trace";
import type { ToolCaller, ToolRequest, ToolResult } from "../core/types";

export type TransportFault = "none" | "drop_reply" | "timeout" | "duplicate";

/**
 * Sits between the agent and whatever serves its tools/call. plan[i] applies to delivery i + 1.
 * drop_reply: the call runs, the reply is lost.
 * timeout:    the client gives up after timeoutMs of real time, the call keeps running in the background.
 * duplicate:  the network delivers the same request twice.
 */
export class FaultTransport implements ToolCaller {
  deliveries = 0;
  private readonly pending: Promise<unknown>[] = [];

  constructor(
    private readonly inner: ToolCaller,
    private readonly plan: TransportFault[] = [],
    private readonly trace?: Trace,
    private readonly timeoutMs = 20,
  ) {}

  async callTool(request: ToolRequest): Promise<ToolResult> {
    const n = ++this.deliveries;
    const fault = this.plan[n - 1] ?? "none";
    switch (fault) {
      case "none":
        return this.inner.callTool(request);
      case "drop_reply": {
        await this.inner.callTool(request);
        this.trace?.log("transport", `delivery #${n}: reply lost on the way back`);
        throw new ReplyLostError("reply lost");
      }
      case "timeout": {
        const inFlight = this.inner.callTool(request);
        this.pending.push(inFlight.catch(() => undefined));
        await Promise.race([inFlight.catch(() => undefined), sleep(this.timeoutMs)]);
        this.trace?.log("transport", `delivery #${n}: client timeout, request still running upstream`);
        throw new TimeoutError("client timeout");
      }
      case "duplicate": {
        const first = await this.inner.callTool(request);
        this.trace?.log("transport", `delivery #${n}: network delivered the same request twice`);
        await this.inner.callTool(request).catch(() => undefined);
        return first;
      }
    }
  }

  /** Wait for every background call the client abandoned. */
  async drain(): Promise<void> {
    await Promise.all(this.pending);
  }
}
