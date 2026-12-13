export type Actor = "agent" | "transport" | "gateway" | "upstream" | "human" | "harness";

export interface TraceEvent {
  seq: number;
  actor: Actor;
  message: string;
}

/** Ordered narrative of what happened in a run. The dashboard renders it as a timeline. */
export class Trace {
  readonly events: TraceEvent[] = [];
  constructor(private readonly onEvent?: (event: TraceEvent) => void) {}

  log(actor: Actor, message: string): void {
    const event = { seq: this.events.length + 1, actor, message };
    this.events.push(event);
    this.onEvent?.(event);
  }
}
