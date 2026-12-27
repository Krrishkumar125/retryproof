import type { Redis } from "ioredis";
import type {
  ClaimError,
  ClaimInput,
  ClaimOutcome,
  ClaimRecord,
  ClaimStore,
  ResolutionBy,
  ResolveInput,
} from "./types";
import { HISTORY_LIMIT } from "./types";

/*
 * Every transition is one Lua script, so Redis runs it atomically.
 * KEYS[1] = record key. ARGV[1] = now in ms, or "" to use Redis TIME.
 * Records are JSON via cjson. Tool output lives in resultJson as an opaque string.
 */
const PRELUDE = `
local now
if ARGV[1] == '' then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
else
  now = tonumber(ARGV[1])
end
local ttl = tonumber(ARGV[2])
local function push(r, state, reason)
  r.state = state
  r.updatedAt = now
  table.insert(r.history, { state = state, at = now, reason = reason })
  if #r.history > ${HISTORY_LIMIT} then table.remove(r.history, 1) end
end
local function save(r)
  -- Forgetting an unresolved dispatch would turn a duplicate into a first call.
  if r.state == 'reserved' or r.state == 'in_doubt' then
    redis.call('SET', KEYS[1], cjson.encode(r))
  else
    redis.call('SET', KEYS[1], cjson.encode(r), 'PX', ttl)
  end
end
`;

const CLAIM = PRELUDE + `
local lease = tonumber(ARGV[3])
local fp = ARGV[4]
local tool = ARGV[5]
local key = ARGV[6]
local raw = redis.call('GET', KEYS[1])
if not raw then
  local r = { key = key, fingerprint = fp, tool = tool, state = 'reserved', token = 1, dispatched = false,
    leaseUntil = now + lease, attempts = 1, createdAt = now, updatedAt = now, history = {} }
  push(r, 'reserved', 'first claim')
  save(r)
  return { 'acquired', cjson.encode(r) }
end
local r = cjson.decode(raw)
if r.fingerprint ~= fp then return { 'fingerprint_mismatch', raw } end
if r.state == 'completed' then return { 'completed', raw } end
if r.state == 'in_doubt' then return { 'in_doubt', raw } end
if r.state == 'failed' then
  if type(r.error) == 'table' and r.error.retryable == true then
    r.token = r.token + 1
    r.dispatched = false
    r.leaseUntil = now + lease
    r.attempts = r.attempts + 1
    r.error = nil
    push(r, 'reserved', 'retry after retryable failure')
    save(r)
    return { 'acquired', cjson.encode(r) }
  end
  return { 'failed_terminal', raw }
end
if now < r.leaseUntil then return { 'in_progress', raw } end
if r.dispatched ~= true then
  r.token = r.token + 1
  r.leaseUntil = now + lease
  r.attempts = r.attempts + 1
  push(r, 'reserved', 'lease expired before dispatch, safe to run again')
  save(r)
  return { 'acquired', cjson.encode(r) }
end
push(r, 'in_doubt', 'lease expired after dispatch, outcome unknown')
save(r)
return { 'in_doubt', cjson.encode(r) }
`;

const MARK_DISPATCHED = PRELUDE + `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local r = cjson.decode(raw)
if r.state ~= 'reserved' or r.token ~= tonumber(ARGV[3]) then return 0 end
if r.dispatched or now >= r.leaseUntil then return 0 end
r.dispatched = true
r.updatedAt = now
save(r)
return 1
`;

const COMPLETE = PRELUDE + `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local r = cjson.decode(raw)
if r.token ~= tonumber(ARGV[3]) then return 0 end
if r.state ~= 'reserved' and r.state ~= 'in_doubt' then return 0 end
r.resultJson = ARGV[4]
local reason = 'upstream replied'
if r.state == 'in_doubt' then
  r.resolvedBy = 'late_reply'
  reason = 'late reply proved the effect'
else
  r.resolvedBy = ARGV[5]
end
push(r, 'completed', reason)
save(r)
return 1
`;

const FAIL = PRELUDE + `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local r = cjson.decode(raw)
if r.state ~= 'reserved' or r.token ~= tonumber(ARGV[3]) then return 0 end
r.error = cjson.decode(ARGV[4])
local kind = 'terminal'
if r.error.retryable == true then kind = 'retryable' end
push(r, 'failed', kind .. ': ' .. r.error.code)
save(r)
return 1
`;

const MARK_IN_DOUBT = PRELUDE + `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local r = cjson.decode(raw)
if r.state ~= 'reserved' or r.token ~= tonumber(ARGV[3]) then return 0 end
push(r, 'in_doubt', ARGV[4])
save(r)
return 1
`;

const RESOLVE = PRELUDE + `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local r = cjson.decode(raw)
if r.state ~= 'in_doubt' then return false end
if ARGV[7] ~= '' and r.token ~= tonumber(ARGV[7]) then return false end
local action = ARGV[3]
local by = ARGV[4]
r.resolvedBy = by
if ARGV[5] ~= '' then r.note = ARGV[5] end
if action == 'mark_completed' then
  if ARGV[6] ~= '' then r.resultJson = ARGV[6] end
  push(r, 'completed', 'resolved by ' .. by .. ': executed')
else
  r.error = { code = 'RESOLVED_NOT_EXECUTED', message = 'resolved as not executed', retryable = true }
  push(r, 'failed', 'resolved by ' .. by .. ': retry allowed')
end
save(r)
return cjson.encode(r)
`;

const SCRIPTS = { CLAIM, MARK_DISPATCHED, COMPLETE, FAIL, MARK_IN_DOUBT, RESOLVE } as const;
type ScriptName = keyof typeof SCRIPTS;

export interface RedisStoreOptions {
  prefix?: string;
  /** How long completed and failed records live after their last write. Default 24 hours. */
  retentionMs?: number;
  /** Use Redis server TIME instead of the caller clock. The scorecard passes its clock for determinism. */
  useServerTime?: boolean;
}

/** Shared state machine across gateway processes. Loads scripts once, then calls EVALSHA. */
export class RedisLuaClaimStore implements ClaimStore {
  readonly kind = "redis" as const;
  private readonly prefix: string;
  private readonly retentionMs: number;
  private readonly useServerTime: boolean;
  private shas: Partial<Record<ScriptName, string>> = {};

  constructor(
    private readonly redis: Redis,
    options: RedisStoreOptions = {},
  ) {
    this.prefix = options.prefix ?? "retryproof:";
    this.retentionMs = options.retentionMs ?? 24 * 60 * 60 * 1000;
    if (!Number.isSafeInteger(this.retentionMs) || this.retentionMs <= 0) throw new RangeError("Invalid retentionMs");
    this.useServerTime = options.useServerTime ?? false;
  }

  private recordKey(key: string): string {
    return this.prefix + "claim:" + key;
  }

  private async run(name: ScriptName, key: string, now: number, args: (string | number)[]): Promise<unknown> {
    const keys = [this.recordKey(key)];
    const argv = [this.useServerTime ? "" : String(now), String(this.retentionMs), ...args.map(String)];
    let sha = this.shas[name];
    if (!sha) {
      sha = (await this.redis.script("LOAD", SCRIPTS[name])) as string;
      this.shas[name] = sha;
    }
    try {
      return await this.redis.evalsha(sha, keys.length, ...keys, ...argv);
    } catch (error) {
      if (error instanceof Error && error.message.includes("NOSCRIPT")) {
        delete this.shas[name];
        return this.redis.eval(SCRIPTS[name], keys.length, ...keys, ...argv);
      }
      throw error;
    }
  }

  async claim(key: string, input: ClaimInput): Promise<ClaimOutcome> {
    const reply = (await this.run("CLAIM", key, input.now, [input.leaseMs, input.fingerprint, input.tool, key])) as [
      ClaimOutcome["kind"],
      string,
    ];
    return { kind: reply[0], record: parseRecord(reply[1]) } as ClaimOutcome;
  }

  async markDispatched(key: string, token: number, now: number): Promise<boolean> {
    return (await this.run("MARK_DISPATCHED", key, now, [token])) === 1;
  }

  async complete(key: string, token: number, resultJson: string, by: ResolutionBy, now: number): Promise<boolean> {
    return (await this.run("COMPLETE", key, now, [token, resultJson, by])) === 1;
  }

  async fail(key: string, token: number, error: ClaimError, now: number): Promise<boolean> {
    return (await this.run("FAIL", key, now, [token, JSON.stringify(error)])) === 1;
  }

  async markInDoubt(key: string, token: number, reason: string, now: number): Promise<boolean> {
    return (await this.run("MARK_IN_DOUBT", key, now, [token, reason])) === 1;
  }

  async resolve(key: string, input: ResolveInput): Promise<ClaimRecord | null> {
    const reply = await this.run("RESOLVE", key, input.now, [
      input.action,
      input.by,
      input.note ?? "",
      input.resultJson ?? "",
      input.expectedToken ?? "",
    ]);
    return typeof reply === "string" ? parseRecord(reply) : null;
  }

  async get(key: string): Promise<ClaimRecord | null> {
    const raw = await this.redis.get(this.recordKey(key));
    return raw ? parseRecord(raw) : null;
  }

  async list(): Promise<ClaimRecord[]> {
    // No permanent set of expired keys. SCAN can repeat a key and is not a snapshot.
    const prefix = this.recordKey("").replace(/[\\*?\[\]]/g, "\\$&");
    const records = new Map<string, ClaimRecord>();
    let cursor = "0";
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", prefix + "*", "COUNT", 256);
      cursor = next;
      if (!keys.length) continue;
      for (const raw of await this.redis.mget(...keys)) {
        if (!raw) continue;
        const record = parseRecord(raw);
        records.set(record.key, record);
      }
    } while (cursor !== "0");
    return [...records.values()];
  }
}

function parseRecord(raw: string): ClaimRecord {
  const r = JSON.parse(raw) as ClaimRecord;
  // cjson encodes an empty Lua table as {}. History is never empty, but be strict anyway.
  if (!Array.isArray(r.history)) r.history = [];
  return r;
}
