import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Ledger, type LedgerRow } from "./ledger";

/** Ledger persisted as JSON lines, so it survives a killed process. Used by the stdio demo. */
export class FileLedger extends Ledger {
  constructor(private readonly path: string) {
    super();
    mkdirSync(dirname(path), { recursive: true });
  }

  protected override persist(row: LedgerRow): void {
    appendFileSync(this.path, JSON.stringify(row) + "\n");
  }

  override all(): LedgerRow[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LedgerRow);
  }
}
