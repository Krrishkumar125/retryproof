export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string; description?: string }>;
    required: string[];
  };
  /** Whether the provider can answer "did an effect with this key happen?" (the reconcile hook). */
  supportsLookup: boolean;
}

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "issue_refund",
    description: "Refund an order. Moves money, so it must run once per intent.",
    inputSchema: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        amount: { type: "number", description: "Amount in major units, for example 25.00" },
        currency: { type: "string" },
      },
      required: ["orderId", "amount"],
    },
    supportsLookup: true,
  },
  {
    name: "send_email",
    description: "Send an email to a customer. The provider has no lookup by key.",
    inputSchema: {
      type: "object",
      properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
      required: ["to", "subject"],
    },
    supportsLookup: false,
  },
  {
    name: "create_ticket",
    description: "Open a support ticket.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, priority: { type: "string" } },
      required: ["title"],
    },
    supportsLookup: true,
  },
];

export function toolSpec(name: string): ToolSpec | undefined {
  return TOOL_SPECS.find((t) => t.name === name);
}
