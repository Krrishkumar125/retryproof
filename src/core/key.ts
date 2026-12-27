import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { canonicalJson } from "./canonical";

export function sha256Hex(input: string): string {
  return bytesToHex(sha256(utf8ToBytes(input)));
}

export interface KeyInput {
  toolName: string;
  args: Record<string, unknown>;
  idempotencyKey?: string;
  runId?: string;
  stepId?: string;
}

export type KeyDerivation =
  | { key: string; source: "explicit" | "derived" }
  | { key: null; source: "none" };

export const MAX_EXPLICIT_KEY_LENGTH = 200;

/**
 * 1. An explicit _meta.idempotencyKey wins, scoped to the tool name.
 * 2. Otherwise SHA-256 of canonicalJson([runId, stepId, toolName, args]).
 * 3. With neither, there is nothing safe to dedupe on and the call is unprotected.
 *    Hashing args alone would merge intentional repeats, which is the over-dedup bug.
 */
export function deriveIdempotencyKey(input: KeyInput): KeyDerivation {
  if (input.idempotencyKey !== undefined) {
    const k = input.idempotencyKey;
    if (typeof k !== "string" || k.trim().length === 0 || k.length > MAX_EXPLICIT_KEY_LENGTH) {
      throw new TypeError(`idempotencyKey must be a string of 1 to ${MAX_EXPLICIT_KEY_LENGTH} characters`);
    }
    return { key: `x:${input.toolName}:${k}`, source: "explicit" };
  }
  if (input.runId && input.stepId) {
    return {
      key: "d:" + sha256Hex(canonicalJson([input.runId, input.stepId, input.toolName, input.args])),
      source: "derived",
    };
  }
  return { key: null, source: "none" };
}

/** Identifies what a key was first used for. Reusing a key with other args is rejected. */
export function requestFingerprint(toolName: string, args: Record<string, unknown>): string {
  return sha256Hex(canonicalJson([toolName, args]));
}
