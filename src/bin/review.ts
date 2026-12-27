import { Redis } from "ioredis";
import { RetryproofGateway } from "../gateway/gateway";
import { RedisLuaClaimStore } from "../store/redis-lua-store";

const [command, key, token, note] = process.argv.slice(2);
if (!process.env.REDIS_URL) throw new Error("Set REDIS_URL for the gateway you operate");
const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 });
const store = new RedisLuaClaimStore(redis, { prefix: process.env.RP_PREFIX, useServerTime: true });
const gateway = new RetryproofGateway({
  store,
  upstream: { async callTool() { throw new Error("Review never dispatches tools"); } },
});
try {
  if (command === "list") {
    const queue = await gateway.listInDoubt();
    console.log(JSON.stringify(queue.map(({ key, tool, token, attempts, updatedAt, history }) =>
      ({ key, tool, token, attempts, updatedAt, history })), null, 2));
  } else if ((command === "mark_completed" || command === "allow_retry") &&
    key && token && /^[1-9]\d*$/.test(token) && Number.isSafeInteger(Number(token)) && note?.trim()) {
    const result = await gateway.resolveInDoubt(key, command, note.trim(), Number(token));
    if (!result) throw new Error("Decision refused. Refresh the queue and check the attempt.");
    console.log(JSON.stringify({ key, state: result.state, token: result.token, note: result.note }));
  } else {
    throw new Error('Use list or <mark_completed|allow_retry> <key> <token> "evidence"');
  }
} finally {
  redis.disconnect();
}
