# Retryproof

**An idempotent gateway for MCP `tools/call`, with a measured crash scorecard.**
A lost reply should not refund a customer twice.

[![CI](https://github.com/Krrishkumar125/retryproof/actions/workflows/ci.yml/badge.svg)](https://github.com/Krrishkumar125/retryproof/actions/workflows/ci.yml)

- Live dashboard and in-browser lab: https://krrishkumar125.github.io/retryproof/
- Track: Tools and Toolkits for AI Agents (lablab Agent Stack 48)

## The problem

MCP `tools/call` has no idempotency semantics. When a mutating tool commits its effect and the reply is lost, the client sees a timeout and retries with a fresh JSON-RPC id. The tool runs again. [MCP issue #3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394) reproduces this deterministically: "2 external effects for 1 logical operation", 20 of 20 runs. The issue notes that this is spec-permitted behavior and that dedup at the application layer fixes it.

Retryproof is that layer, packaged as a drop-in MCP proxy, and measured against twelve failure modes instead of one.

## Measured scorecard

Same agent retry loop, same injected faults, run twice: straight to the tools ("naive") and through Retryproof. A scenario passes when the upstream side-effect ledger has exactly the expected number of rows. Code counts the rows. No model judges anything.

| # | Scenario | Expected effects | Naive | Retryproof | Gateway state transitions |
|---|---|---|---|---|---|
| 1 | happy_path_refund | 1 | 1 PASS | 1 PASS | reserved > completed |
| 2 | reply_lost_after_effect | 1 | 2 FAIL | 1 PASS | reserved > completed |
| 3 | crash_before_effect | 1 | 1 PASS | 1 PASS | reserved > in_doubt > failed > reserved > completed |
| 4 | crash_after_effect_before_reply (kill -9) | 1 | 2 FAIL | 1 PASS | reserved > in_doubt > completed (reconcile) |
| 5 | duplicate_delivery_sequential | 1 | 2 FAIL | 1 PASS | reserved > completed |
| 6 | concurrent_identical_calls (5 at once) | 1 | 5 FAIL | 1 PASS | reserved > completed |
| 7 | timeout_then_retry_email | 1 | 2 FAIL | 1 PASS | reserved > completed |
| 8 | lease_expiry_in_doubt_no_reconcile | 1 | 2 FAIL | 1 PASS | reserved > in_doubt > completed (late reply) |
| 9 | human_resolve_in_doubt | 1 | 2 FAIL | 1 PASS | reserved > in_doubt > completed (human) |
| 10 | intentional_repeat_new_key | 2 | 2 PASS | 2 PASS | two keys, each reserved > completed |
| 11 | args_key_order_canonicalization | 1 | 2 FAIL | 1 PASS | reserved > completed |
| 12 | retryable_upstream_error_recovery | 1 | 1 PASS | 1 PASS | reserved > failed > reserved > completed |
| | **Total** | | **4/12** | **12/12** | |

Measured on both stores: in-memory 12/12 and Redis Lua 12/12 (Redis 8 on localhost). Overhead in the same run: about 0.02 ms per call with the memory store and about 0.2 ms per call with local Redis (three EVALSHA round trips: claim, mark dispatched, commit). Raw output: [`results/scorecard.json`](results/scorecard.json). CI regenerates it on every push and the Pages build re-runs the scorecard.

Scenario 10 is the guard against the opposite bug. Two refunds made on purpose, with two different keys, must both run. A gateway that hashed only the arguments would merge them.

## Run it

```bash
npm install
npm run scorecard
```

That runs all 12 scenarios on the memory store and writes `results/scorecard.json` and `dashboard/public/results.json`. To also run them on the Redis Lua store:

```bash
REDIS_URL=redis://localhost:6379/0 npm run scorecard
```

Other commands:

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests. Redis contract tests and the kill -9 test run when `REDIS_URL` is set |
| `npm run agent` | Agent loop with a lost reply, naive vs gateway. Uses a live model if `GROQ_API_KEY` is set, otherwise a deterministic planner (labelled as such) |
| `npm run dashboard:build` | Builds the static dashboard (`dashboard/dist`) |

## Wrap any MCP server

Retryproof is an MCP server that proxies another MCP server. Point your agent at the gateway command instead of the tool server:

```json
{
  "mcpServers": {
    "payments": {
      "command": "npx",
      "args": ["tsx", "<path-to-retryproof>/src/bin/gateway-stdio.ts", "--", "node", "your-payments-mcp-server.js"],
      "env": { "REDIS_URL": "redis://localhost:6379/0" }
    }
  }
}
```

Then send a stable key with each mutating call:

```json
{ "method": "tools/call",
  "params": { "name": "issue_refund",
              "arguments": { "orderId": "A-1001", "amount": 25 },
              "_meta": { "idempotencyKey": "A-1001-refund-1" } } }
```

Or send `_meta.runId` and `_meta.stepId` and let the gateway derive the key. Every result carries `_meta.retryproof` with the key, the state and whether it was replayed. A call with neither is forwarded unchanged and labelled `unprotected`.

## Run a recovery drill

Open the fault lab and select a scenario to run the direct and protected paths. Select either result to filter its events or inspect receipt arguments. The download includes both traces. **Simulate crash** uses an in-memory gateway with automatic recovery off. Try checking the provider, then repeat with a manual decision. The real process crash test runs in CI with Redis.

## Operating the gateway

- Set `RP_REQUIRE_KEY=1` for clients that must always supply intent metadata. Without this flag, calls with no usable intent remain unprotected. A step alone needs an explicit `RP_RUN_ID`. The gateway no longer assumes a shared run called `default`.
- Use a unique `RP_PREFIX` per trust boundary and the same Redis database for all replicas. Give reviewers access only on a trusted operator machine. Keys and notes can contain customer data.
- A provider that returns `{status:"not_found"}` may be reporting an operation still in flight. Only add `final:true` when the original attempt **cannot commit later**. Failed, provisional and unsupported lookups leave the record in doubt. A definitive receipt can still settle the original attempt.
- The queue lists records already in doubt. An expired, dispatched reservation enters this state on the next same-key claim. Inspect the provider first. Copy both the key and attempt token from the list. Resolution declines stale attempts and requires a note.

```sh
# Set REDIS_URL and, if customized, RP_PREFIX in the operator environment first.
npm run review -- list
npm run review -- mark_completed 'x:issue_refund:order-42' 1 'Provider receipt re_42 verified'
# Only when the original cannot execute, use allow_retry instead of mark_completed.
```

The review command never calls the tool. Allowing a retry authorizes a **future** call. A mistaken decision can duplicate an effect. The list uses a paginated Redis scan, so it is a point-in-time aid for operators and may be expensive on large databases.

## Architecture

```
agent (any MCP client, retries on timeout)
   |  tools/call + _meta.idempotencyKey or runId/stepId
   v
fault transport (tests only: drop reply, timeout, duplicate)
   v
Retryproof gateway  (MCP server + MCP client, official TypeScript SDK)
   |  1. key = explicit key, or SHA-256(canonicalJson([runId, stepId, tool, args]))
   |  2. claim(key)  -------------------->  claim store
   |                                          Redis: one Lua script per transition (EVALSHA)
   |                                          memory: same state machine, single event loop
   |  3. mark dispatched (fenced by token)
   |  4. forward once, commit result, replay it to every duplicate
   |  5. unknown outcome -> in_doubt -> reconcile hook or human queue
   v
upstream MCP tool server (unchanged): issue_refund, send_email, create_ticket
   |  optional reconcile hook: retryproof_lookup(tool, idempotencyKey)
   v
side-effect ledger (append-only ground truth the scorecard counts)
```

### State machine

| From | Event | To |
|---|---|---|
| (none) | claim | reserved (lease, fencing token 1) |
| reserved | upstream replied | completed (result stored, duplicates replay it) |
| reserved | upstream said "rejected, nothing ran" (for example 503) | failed, retryable |
| reserved | tool returned an error | failed, terminal (cached) |
| reserved | transport error after dispatch | in_doubt |
| reserved, lease expired, not dispatched | claim | reserved again (new token, safe) |
| reserved, lease expired, dispatched | claim | in_doubt |
| failed (retryable) | claim | reserved (new token) |
| in_doubt | reconcile finds the effect | completed, no re-execution |
| in_doubt | reconcile finds nothing | failed, retryable |
| in_doubt | late reply from the original holder | completed |
| in_doubt | human confirms | completed (who and why kept on the record) |
| in_doubt | human allows retry | failed, retryable |

Two details that matter:

- **Fencing.** Every acquire bumps a token. `markDispatched` and `complete` only succeed with the current token. A holder whose lease lapsed before it sent anything steps aside instead of sending (`CLAIM_LOST`). The scorecard found this race on the Redis store during development, and a unit test now pins it.
- **In doubt is honest.** When the request left and no reply was recorded, nobody knows whether the refund happened. Retryproof does not guess. If the tool exposes a lookup by key, the gateway asks. If it does not, the agent gets a structured `IN_DOUBT` error that says "do not blind-retry", and the record waits for a person.

## Tests

Set `REDIS_URL` to exercise the shared store and process crash. After building the dashboard, use `npx playwright install chromium` and `npx playwright test` to check mobile and desktop flows.

- Canonical JSON and key derivation.
- One store contract run against both the memory store and the Redis Lua store: transitions, fencing, lease expiry before and after dispatch, late replies, resolution, 25 concurrent claims with exactly one winner.
- Gateway behavior: replay, unprotected passthrough, IN_DOUBT shape, human allow_retry, reconcile, key reuse with different args, terminal tool errors, the lost-fence race.
- Agent loop with a scripted OpenAI-compatible endpoint (proves the live-model path end to end without a key).
- MCP over the official SDK: agent client to gateway server to upstream server, including reconcile through the lookup tool.
- **A real kill -9**: two OS processes over stdio, Redis store, a file ledger. The gateway is SIGKILLed after the refund is written and before it commits. A fresh gateway finds the record in doubt, reconciles through the upstream lookup tool, and the ledger still has one refund.
- The full 12 scenario scorecard.

Without `REDIS_URL` the Redis tests are skipped and the rest run. CI starts a Redis service so nothing is skipped there.

## Project layout

```
src/core/        canonical JSON, key derivation, errors, clock, trace
src/store/       ClaimStore contract, memory store, Redis Lua store
src/gateway/     RetryproofGateway, process host used for kill -9 restarts
src/upstream/    demo tools, ledger, file ledger, in-process clients
src/faults/      fault-injecting transport
src/agent/       retry policy, live-model agent loop, demo
src/mcp/         MCP gateway server, MCP upstream adapter, demo upstream server
src/scenarios/   the 12 scenarios and the scorecard runner
src/scorecard/   CLI that writes results JSON
src/sim/         interactive kill -9 lab used by the dashboard
src/bin/         stdio binaries for the gateway and the demo upstream
dashboard/       React + Vite static site (GitHub Pages)
test/            unit and integration tests
```

## People stay in charge

The model proposes tool calls. Code decides whether an effect runs. When the outcome is unknown, Retryproof hands the call to a person with the ledger as evidence, and records the decision, the reviewer's note and how it was resolved (upstream, reconcile, human or late reply). A wrong human call is possible and visible: the live lab lets you "allow retry" on a refund that already happened and shows the second refund in the ledger, attributed to that decision.

## Limits and honest caveats

- **Not exactly-once.** Nothing is. Retryproof gives at-most-once execution per key plus an explicit in-doubt state, which turns silent duplicates into visible decisions.
- **Reconcile needs the tool's help.** "Not found" from a lookup is only safe if the original request can no longer land later. Production tools should either dedupe on the key themselves or enforce a request deadline. Tools without lookup always go to a human.
- **Keys are the caller's job.** With no `idempotencyKey` and no run and step ids the call is forwarded unprotected rather than guessed.
- **Clock.** The scorecard drives lease expiry with a deterministic clock and passes it into the Lua scripts. The stdio gateway uses Redis server time instead.
- **Demo tools are fakes.** The refund, email and ticket tools write to an in-process or file ledger with synthetic data. No real payments, emails or customers.
- **Live model path.** The scorecard uses a deterministic retry policy so results are reproducible. The live-model agent path is exercised in tests with a scripted OpenAI-compatible endpoint. Running it against a real model needs your own `GROQ_API_KEY` (or any OpenAI-compatible endpoint).
- **Prior art.** Idempotency keys are an old idea (payments APIs have used them for years) and other MCP dedup proxies may exist. The contribution here is the in-doubt state with reconcile and human resolution, and a scorecard that measures it.
- **Single Redis.** No cluster or failover handling. New completed and failed records expire after 24 hours by default. Keep retries inside that window. Reservations and in-doubt calls persist until resolved. Monitor capacity and avoid eviction. Old records retain any existing TTL until rewritten. Drain or review older pending calls before upgrading. The previous Redis index set is no longer read or updated.

## Built with

TypeScript, Node 20+, the official MCP TypeScript SDK (`@modelcontextprotocol/sdk`), ioredis, @noble/hashes, Vitest, React and Vite. All open-source dependencies installed from npm.

## License

MIT
