import { describe, expect, it } from "vitest";
import { KillLab } from "../../src/sim/kill-lab";

describe("dashboard kill -9 lab", () => {
  it("parks the record in doubt, then the reconcile hook completes it with one refund", async () => {
    const lab = new KillLab();
    expect((await lab.start()).status).toBe("in_doubt");
    expect((await lab.records())[0]?.state).toBe("in_doubt");
    expect((await lab.runReconcile()).status).toBe("success");
    expect(lab.rows()).toHaveLength(1);
  });

  it("human confirm keeps one refund", async () => {
    const lab = new KillLab();
    await lab.start();
    expect((await lab.confirmExecuted("seen in provider dashboard")).status).toBe("success");
    expect(lab.rows()).toHaveLength(1);
    expect((await lab.records())[0]?.resolvedBy).toBe("human");
  });

  it("a wrong human allow_retry is possible and visible: the ledger shows two refunds", async () => {
    const lab = new KillLab();
    await lab.start();
    await lab.allowRetry("assumed it failed");
    expect(lab.rows()).toHaveLength(2);
  });
});
