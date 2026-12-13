export interface LedgerRow {
  seq: number;
  tool: string;
  effectId: string;
  args: Record<string, unknown>;
  /** Idempotency key the caller attached, if any. Lets the upstream answer lookups. */
  effectKey?: string;
  at: number;
}

/**
 * Append-only record of external side effects: refunds paid, emails sent, tickets opened.
 * It is the ground truth. The scorecard decides pass or fail by counting rows here.
 */
export class Ledger {
  protected rows: LedgerRow[] = [];

  append(row: Omit<LedgerRow, "seq">): LedgerRow {
    const full = { ...row, seq: this.all().length + 1 };
    this.persist(full);
    return full;
  }

  protected persist(row: LedgerRow): void {
    this.rows.push(row);
  }

  all(): LedgerRow[] {
    return [...this.rows];
  }

  count(tool?: string): number {
    return this.all().filter((r) => tool === undefined || r.tool === tool).length;
  }

  findByKey(tool: string, key: string): LedgerRow | undefined {
    return this.all().find((r) => r.tool === tool && r.effectKey === key);
  }
}
