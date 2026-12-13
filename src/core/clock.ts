export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Deterministic clock. Lease expiry in the scorecard is driven by advancing it, not by waiting. */
export class ManualClock implements Clock {
  constructor(private t = Date.UTC(2026, 11, 13, 10, 0, 0)) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
