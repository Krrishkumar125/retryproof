# Retryproof: lablab Agent Stack 48 submission copy

Track: Tools and Toolkits for AI Agents. Also entered for the Human+Tech angle (oversight and accountability).

Character counts were measured with code: title 37 (limit 5 to 50), short description 225 (limit 50 to 255), long description 1544 (limit 600 to 2000).

## Title

Retryproof: idempotent MCP tool calls

## Short description

A drop-in MCP gateway that stops agent retries from repeating side effects. Redis Lua claims, an honest in_doubt state with reconcile and human review, and a measured 12 scenario crash scorecard: naive 4/12, Retryproof 12/12.

## Long description

When an MCP tool call commits an effect and the reply is lost, the agent retries with a fresh request id and the tool runs again. MCP issue #3394 reproduces it: two refunds for one intent, 20 of 20 runs. The spec leaves retries to the application.

Retryproof is that application layer as a drop-in MCP proxy built on the official TypeScript SDK. It derives a key from _meta.idempotencyKey or from the run id, step id, tool and canonical arguments, then claims it atomically in Redis with one Lua script per transition (an in-memory twin runs the same state machine). Duplicates get the recorded result. A fencing token stops a holder whose lease lapsed from sending late.

The core idea is honesty. If the request left and no reply was recorded, the call is in_doubt. The gateway asks the tool's lookup-by-key hook. If the tool cannot answer, the agent is told not to blind-retry and a person resolves it, with the ledger as evidence and the decision kept on the record.

We measured it. Twelve deterministic fault scenarios (lost reply, crash before and after the effect, a real kill -9, duplicate delivery, five concurrent calls, timeout, lease expiry, human resolution, reordered args, transient 503, and an intentional repeat that must run twice) run against the same agent retry loop with and without the gateway. Code counts ledger rows. Naive: 4 of 12. Retryproof: 12 of 12 on both stores, at about 0.2 ms per call on local Redis. The live dashboard runs the real state machine in your browser, including a kill -9 you resolve yourself.

## Architecture explanation

An agent (any MCP client) sends tools/call to the Retryproof gateway instead of the tool server. The gateway is an MCP server and an MCP client at once, built on the official TypeScript SDK.

1. Key. Explicit _meta.idempotencyKey (scoped to the tool), otherwise SHA-256 of canonical JSON of [runId, stepId, tool, args]. Calls with neither are forwarded and labelled unprotected rather than guessed.
2. Claim. One atomic step in the claim store: Redis with one Lua script per transition via EVALSHA, or an in-memory store with the identical state machine for zero-dependency runs. States: reserved (lease plus fencing token), completed, failed (retryable or terminal), in_doubt.
3. Dispatch. The gateway marks the record dispatched under its token, then forwards once and passes the key to upstream in _meta.
4. Commit. The result is stored. Every duplicate, retry or concurrent call with the same key gets that result back, flagged replayed.
5. Unknown outcome. A transport error after dispatch, or a lease that expires after dispatch, makes the record in_doubt. The gateway calls the upstream reconcile hook (a retryproof_lookup tool) if present: found means completed without re-execution, not found means safe to retry. With no hook, the agent receives a structured IN_DOUBT error and the record waits in a human queue.

The upstream demo server exposes issue_refund, send_email and create_ticket, each writing one row to an append-only ledger. A fault-injecting transport and per-call upstream faults drive 12 deterministic scenarios. The scorecard runs each scenario through the same agent retry loop with and without the gateway and decides pass or fail by counting ledger rows. A React and Vite dashboard on GitHub Pages shows the measured results and runs the real state machine in the browser.

## Human+Tech: consent, oversight, accountability

Retryproof keeps people in charge of the moments software cannot know. The model only proposes tool calls; code decides whether an effect runs, so a confused or retrying agent cannot spend money twice on its own. When the outcome is genuinely unknown, the gateway refuses to guess and hands the decision to a person, with the ledger as evidence. That is consent at the point of risk: the second refund needs a human yes. Every resolution records who or what decided (upstream, reconcile hook, human, or a late reply) and the reviewer's note, so a wrong call is visible and attributable instead of silent. The live lab shows this on purpose: allow a retry on a refund that already happened and the ledger shows the second refund next to the decision that caused it. Adoption is realistic because nothing upstream has to change: teams wrap the MCP servers they already run, add a key to mutating calls, and optionally expose one lookup tool.

## Tags

MCP, Model Context Protocol, AI Agents, Idempotency, Reliability, Redis, Lua, TypeScript, Developer Tools, Human in the loop, Fault Injection, Agent Infrastructure

## Links

- Repository: https://github.com/Krrishkumar125/retryproof
- Live dashboard: https://krrishkumar125.github.io/retryproof/
- Problem reference: https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394
- Cover image: assets/cover-16x9.png
- Slides: assets/retryproof-slides.pdf

## Demo script (3:00)

Open the live dashboard before recording. Useful direct links: ?run=a, ?run=b, ?run=c, ?run=d, ?run=e.

1. 0:00 to 0:25. Hook. "A lost reply made this agent refund a customer twice." Click "a. Naive: lost reply". Point at the ledger: re_0001 and re_0002 for one intent. Mention MCP issue #3394.
2. 0:25 to 0:55. Same fault through Retryproof. Click "b. Retryproof: lost reply". Timeline: claim acquired, effect, commit, reply lost, retry gets the recorded result. Ledger: one refund.
3. 0:55 to 1:45. Click "c. kill -9 mid-call (simulated in browser)". In the browser the gateway crash is simulated: it stops after the refund and before the commit, then restarts with the same store. Say on camera that this part is simulated, and show the real two-process OS SIGKILL test in test/integration/kill9.test.ts in step 5. After restart the agent retries and gets IN_DOUBT, not a second refund. Show the human review queue. Click "Run reconcile hook": the upstream lookup finds re_0001, the record becomes completed, one refund. Optionally reload with ?run=c and click "Allow retry" to show the accountable failure case: two refunds, attributed to the human decision.
4. 1:45 to 2:20. Click "d. Intentional repeat": two refunds with two keys both run, so there is no over-dedup. Then "e. Run all 12 live": naive 4/12, Retryproof 12/12, computed in the browser.
5. 2:20 to 2:50. Terminal: npm run scorecard with REDIS_URL set, showing memory 12/12 and Redis Lua 12/12, then npm test passing including the real kill -9 test across two processes.
6. 2:50 to 3:00. Close on the repo and the one-line config change: point your MCP client at the gateway command and send an idempotency key.
