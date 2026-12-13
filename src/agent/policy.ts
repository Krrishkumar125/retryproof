import type { ManualClock } from "../core/clock";
import { sleep } from "../core/clock";
import { isTransientError } from "../core/errors";
import type { Trace } from "../core/trace";
import type { ToolCaller, ToolResult } from "../core/types";

export interface AgentStep {
  tool: string;
  args: Record<string, unknown>;
  runId: string;
  stepId: string;
  idempotencyKey?: string;
  /** Lets a scenario change argument key order on retries. */
  argsForAttempt?: (attempt: number) => Record<string, unknown>;
}

export type StepOutcome =
  | { status: "success"; attempts: number; result: ToolResult }
  | { status: "in_doubt"; attempts: number; result: ToolResult }
  | { status: "failed"; attempts: number; error: string };

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

/**
 * The retry loop every agent framework ships: on timeout, lost reply or transient error, try again.
 * The one addition: an IN_DOUBT answer stops the loop, because retrying blind could repeat an effect.
 * Backoff advances the manual clock, which is how lease expiry happens in the scorecard.
 */
export async function runStep(
  caller: ToolCaller,
  step: AgentStep,
  policy: RetryPolicy,
  env: { clock: ManualClock; trace?: Trace },
): Promise<StepOutcome> {
  let lastError = "no attempt";
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const args = step.argsForAttempt?.(attempt) ?? step.args;
    env.trace?.log("agent", `attempt ${attempt}: tools/call ${step.tool} ${JSON.stringify(args)}`);
    try {
      const result = await caller.callTool({
        name: step.tool,
        arguments: args,
        meta: {
          runId: step.runId,
          stepId: step.stepId,
          ...(step.idempotencyKey ? { idempotencyKey: step.idempotencyKey } : {}),
        },
      });
      if (!result.isError) {
        env.trace?.log("agent", `attempt ${attempt}: success, ${result.content[0]?.text ?? ""}`);
        return { status: "success", attempts: attempt, result };
      }
      const code = String(result.structuredContent?.code ?? "TOOL_ERROR");
      if (code === "IN_DOUBT") {
        env.trace?.log("agent", `attempt ${attempt}: IN_DOUBT, stopping and handing to a human`);
        return { status: "in_doubt", attempts: attempt, result };
      }
      lastError = code;
      if (result.structuredContent?.retryable !== true) {
        env.trace?.log("agent", `attempt ${attempt}: non-retryable error ${code}`);
        return { status: "failed", attempts: attempt, error: code };
      }
      env.trace?.log("agent", `attempt ${attempt}: retryable error ${code}`);
    } catch (error) {
      lastError = error instanceof Error ? error.name : String(error);
      if (!isTransientError(error)) throw error;
      env.trace?.log("agent", `attempt ${attempt}: ${lastError}, will retry`);
    }
    if (attempt < policy.maxAttempts) {
      env.clock.advance(policy.backoffMs);
      await sleep(1);
    }
  }
  return { status: "failed", attempts: policy.maxAttempts, error: lastError };
}
