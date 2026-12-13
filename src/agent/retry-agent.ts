import type { ManualClock } from "../core/clock";
import type { Trace } from "../core/trace";
import type { ToolCaller } from "../core/types";
import { TOOL_SPECS } from "../upstream/tools";
import { runStep, type RetryPolicy, type StepOutcome } from "./policy";

export interface PlannedCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface LlmConfig {
  apiKey: string;
  /** Any OpenAI-compatible chat completions endpoint. Default: Groq. */
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

export interface AgentRun {
  planner: "llm" | "deterministic";
  calls: { tool: string; args: Record<string, unknown>; outcome: StepOutcome }[];
}

export const DEMO_TASK =
  "Order A-1001 was charged twice. Refund 25 USD for order A-1001, then email customer@example.com that the refund is on the way.";

/** Used when no API key is configured. Clearly labelled as deterministic in every output. */
export function planDeterministic(): PlannedCall[] {
  return [
    { tool: "issue_refund", args: { orderId: "A-1001", amount: 25, currency: "USD" } },
    {
      tool: "send_email",
      args: { to: "customer@example.com", subject: "Your refund is on the way", body: "We refunded 25 USD for order A-1001." },
    },
  ];
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

/**
 * The model proposes tool calls. Code owns retries: every retry of a proposed call reuses the same
 * runId and stepId, so the gateway sees one intent no matter how many deliveries it takes.
 */
export async function runRetryAgent(options: {
  task: string;
  caller: ToolCaller;
  clock: ManualClock;
  runId: string;
  trace?: Trace;
  llm?: LlmConfig;
  policy?: RetryPolicy;
  maxTurns?: number;
}): Promise<AgentRun> {
  const policy = options.policy ?? { maxAttempts: 3, backoffMs: 200 };
  const env = { clock: options.clock, ...(options.trace ? { trace: options.trace } : {}) };
  const calls: AgentRun["calls"] = [];

  if (!options.llm) {
    options.trace?.log("agent", "planner: deterministic policy agent (no GROQ_API_KEY set)");
    for (const [i, call] of planDeterministic().entries()) {
      const outcome = await runStep(options.caller, { ...call, runId: options.runId, stepId: `step-${i + 1}` }, policy, env);
      calls.push({ ...call, outcome });
      if (outcome.status !== "success") break;
    }
    return { planner: "deterministic", calls };
  }

  const llm = options.llm;
  const doFetch = llm.fetchImpl ?? fetch;
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a support operations agent. Use the tools to complete the task. Call each tool once per intent. If a tool says IN_DOUBT, stop and report that a human must review it.",
    },
    { role: "user", content: options.task },
  ];
  const tools = TOOL_SPECS.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
  options.trace?.log("agent", `planner: ${llm.model ?? "llama-3.3-70b-versatile"} via OpenAI-compatible tool calling`);

  let step = 0;
  for (let turn = 0; turn < (options.maxTurns ?? 4); turn++) {
    const response = await doFetch(`${llm.baseUrl ?? "https://api.groq.com/openai/v1"}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({ model: llm.model ?? "llama-3.3-70b-versatile", messages, tools, tool_choice: "auto", temperature: 0 }),
    });
    if (!response.ok) throw new Error(`LLM request failed with HTTP ${response.status}`);
    const body = (await response.json()) as { choices?: { message?: ChatMessage }[] };
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error("LLM response had no message");
    messages.push({ role: "assistant", content: message.content ?? null, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) });
    if (!message.tool_calls || message.tool_calls.length === 0) break;

    for (const tc of message.tool_calls) {
      step += 1;
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      const outcome = await runStep(options.caller, { tool: tc.function.name, args, runId: options.runId, stepId: `step-${step}` }, policy, env);
      calls.push({ tool: tc.function.name, args, outcome });
      const content =
        outcome.status === "failed" ? `ERROR: ${outcome.error}` : (outcome.result.content[0]?.text ?? outcome.status);
      messages.push({ role: "tool", tool_call_id: tc.id, content });
    }
  }
  return { planner: "llm", calls };
}
