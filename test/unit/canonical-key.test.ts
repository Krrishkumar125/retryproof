import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/canonical";
import { deriveIdempotencyKey, requestFingerprint } from "../../src/core/key";

describe("canonicalJson", () => {
  it("ignores object key order at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: "s" } })).toBe(
      canonicalJson({ a: { c: "s", d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });
  it("keeps array order and drops undefined members", () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  it("rejects values JSON cannot represent", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: () => 1 })).toThrow();
  });
});

describe("deriveIdempotencyKey", () => {
  const args = { orderId: "A-1001", amount: 25 };
  it("prefers an explicit key, scoped to the tool", () => {
    const k = deriveIdempotencyKey({ toolName: "issue_refund", args, idempotencyKey: "abc", runId: "r", stepId: "s" });
    expect(k).toEqual({ key: "x:issue_refund:abc", source: "explicit" });
    expect(deriveIdempotencyKey({ toolName: "send_email", args, idempotencyKey: "abc" }).key).not.toBe(k.key);
  });
  it("derives the same key for reordered args and a different key per step", () => {
    const a = deriveIdempotencyKey({ toolName: "issue_refund", args, runId: "r", stepId: "s1" });
    const b = deriveIdempotencyKey({ toolName: "issue_refund", args: { amount: 25, orderId: "A-1001" }, runId: "r", stepId: "s1" });
    const c = deriveIdempotencyKey({ toolName: "issue_refund", args, runId: "r", stepId: "s2" });
    expect(a.source).toBe("derived");
    expect(a.key).toBe(b.key);
    expect(a.key).not.toBe(c.key);
    expect(a.key).toMatch(/^d:[0-9a-f]{64}$/);
  });
  it("returns no key without an explicit key or run and step ids", () => {
    expect(deriveIdempotencyKey({ toolName: "issue_refund", args })).toEqual({ key: null, source: "none" });
  });
  it("rejects empty or oversized explicit keys", () => {
    expect(() => deriveIdempotencyKey({ toolName: "t", args, idempotencyKey: "" })).toThrow();
    expect(() => deriveIdempotencyKey({ toolName: "t", args, idempotencyKey: "x".repeat(201) })).toThrow();
  });
  it("fingerprints tool plus canonical args", () => {
    expect(requestFingerprint("t", { a: 1, b: 2 })).toBe(requestFingerprint("t", { b: 2, a: 1 }));
    expect(requestFingerprint("t", { a: 1 })).not.toBe(requestFingerprint("u", { a: 1 }));
  });
});
