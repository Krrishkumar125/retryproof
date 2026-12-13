import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { systemClock } from "../core/clock";
import { createUpstreamMcpServer } from "../mcp/upstream-server";
import { FileLedger } from "../upstream/file-ledger";
import { Ledger } from "../upstream/ledger";
import { UpstreamToolServer } from "../upstream/tool-server";

// Demo tool provider over stdio.
//   LEDGER_PATH=path        persist effects as JSON lines (needed to survive kill -9)
//   RP_REPLY_DELAY_MS=1500  write the effect, then wait before replying (a window to kill the gateway)
const ledger = process.env.LEDGER_PATH ? new FileLedger(process.env.LEDGER_PATH) : new Ledger();
const upstream = new UpstreamToolServer({ ledger, clock: systemClock });
const delay = Number(process.env.RP_REPLY_DELAY_MS ?? 0);
if (delay > 0) upstream.setFaultPlan(Array.from({ length: 1000 }, () => ({ kind: "reply_delay" as const, ms: delay })));

const server = createUpstreamMcpServer(upstream);
await server.connect(new StdioServerTransport());
process.stderr.write("retryproof demo upstream ready on stdio\n");
