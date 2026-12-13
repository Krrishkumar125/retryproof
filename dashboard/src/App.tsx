import { useEffect, useRef, useState } from "react";
import type { TraceEvent } from "../../src/core/trace";
import { runScenarioMode, runScorecard, SCENARIOS, summarize, type ScenarioResult } from "../../src/scenarios/scenarios";
import { KillLab } from "../../src/sim/kill-lab";
import type { ClaimRecord } from "../../src/store/types";
import type { LedgerRow } from "../../src/upstream/ledger";

const REPO = "https://github.com/Krrishkumar125/retryproof";
const ISSUE = "https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394";

interface ResultsFile {
  generatedAt: string;
  node: string;
  primaryStore: string;
  summary: { total: number; naivePass: number; gatewayPass: number };
  scenarios: ScenarioResult[];
  runs: { store: string; summary: { total: number; naivePass: number; gatewayPass: number }; overhead: { directMsPerCall: number; gatewayMsPerCall: number } }[];
}

export function App() {
  const [results, setResults] = useState<ResultsFile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    fetch("./results.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setResults)
      .catch((e: Error) => setLoadError(e.message));
  }, []);

  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-inner">
          <a className="brand" href="#top">
            <span className="logo">✓</span> Retryproof
          </a>
          <nav>
            <a href="#scorecard">Scorecard</a>
            <a href="#lab">Live lab</a>
            <a href="#how">How it works</a>
            <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </nav>
        </div>
      </header>
      <main id="top">
        <Hero results={results} />
        <Scorecard results={results} error={loadError} />
        <Lab />
        <How />
      </main>
      <footer className="wrap footer">
        MIT licensed. Synthetic data only: no real customers, payments or emails. Problem reference:{" "}
        <a href={ISSUE} target="_blank" rel="noreferrer">MCP issue #3394</a>.
      </footer>
    </>
  );
}

function Hero({ results }: { results: ResultsFile | null }) {
  const s = results?.summary;
  const redis = results?.runs.find((r) => r.store === "redis");
  const mem = results?.runs.find((r) => r.store === "memory");
  return (
    <section className="hero wrap">
      <p className="eyebrow">Tools and Toolkits for AI Agents</p>
      <h1>A lost reply should not refund a customer twice.</h1>
      <p className="lede">
        MCP <code>tools/call</code> has no idempotency semantics. When a reply is lost, agents retry with a fresh request id and the
        refund runs again. Retryproof sits in front of any MCP tool server: every retry of one intent reaches the tool once, and when the
        outcome is genuinely unknown it says <b>in doubt</b> and hands the call to a person instead of guessing.
      </p>
      <div className="stats">
        <Stat label="Naive agent loop" value={s ? `${s.naivePass}/${s.total}` : "..."} tone="bad" sub="scenarios with the correct number of effects" />
        <Stat label="Through Retryproof" value={s ? `${s.gatewayPass}/${s.total}` : "..."} tone="good" sub={`measured on the ${results?.primaryStore ?? ""} store`} />
        <Stat
          label="Added latency per call"
          value={redis ? `${(redis.overhead.gatewayMsPerCall - redis.overhead.directMsPerCall).toFixed(2)} ms` : mem ? `${(mem.overhead.gatewayMsPerCall - mem.overhead.directMsPerCall).toFixed(3)} ms` : "..."}
          tone="neutral"
          sub={redis ? "local Redis, Lua claim + commit" : "in-memory store"}
        />
      </div>
      <div className="cta">
        <a className="btn primary" href="#lab">Break it yourself</a>
        <a className="btn" href={REPO} target="_blank" rel="noreferrer">Read the code</a>
      </div>
    </section>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: "good" | "bad" | "neutral" }) {
  return (
    <div className={`stat ${tone}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      <div className="stat-sub">{sub}</div>
    </div>
  );
}

function Chip({ pass, rows }: { pass: boolean; rows: number }) {
  return (
    <span className={`chip ${pass ? "pass" : "fail"}`}>
      {rows} {rows === 1 ? "effect" : "effects"} · {pass ? "PASS" : "FAIL"}
    </span>
  );
}

function ScoreTable({ rows }: { rows: ScenarioResult[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Scenario</th>
            <th>Expected</th>
            <th>Naive</th>
            <th>Retryproof</th>
            <th>Gateway state transitions</th>
            <th className="num">ms</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="muted">{r.id}</td>
              <td>
                <div className="sc-title">{r.title}</div>
                <div className="sc-story">{r.story}</div>
              </td>
              <td className="num">{r.expectedRows}</td>
              <td><Chip pass={r.naive.pass} rows={r.naive.rows} /></td>
              <td><Chip pass={r.gateway.pass} rows={r.gateway.rows} /></td>
              <td className="mono small">{r.gateway.transitions.join(" | ")}</td>
              <td className="num muted">{r.gateway.latencyMs.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Scorecard({ results, error }: { results: ResultsFile | null; error: string | null }) {
  return (
    <section id="scorecard" className="wrap section">
      <h2>Measured scorecard</h2>
      <p className="muted">
        Twelve deterministic fault scenarios, each run against the same agent retry loop twice: straight to the tools, then through
        Retryproof. Pass or fail is decided by code counting rows in the upstream side-effect ledger, never by a model.
        {results && (
          <>
            {" "}Generated {new Date(results.generatedAt).toLocaleString()} on Node {results.node}, stores:{" "}
            {results.runs.map((r) => `${r.store} ${r.summary.gatewayPass}/${r.summary.total}`).join(", ")}.
          </>
        )}
      </p>
      {error && <p className="error">Could not load results.json ({error}). Run npm run scorecard.</p>}
      {results && <ScoreTable rows={results.scenarios} />}
    </section>
  );
}

type LabView = {
  title: string;
  events: TraceEvent[];
  ledger: LedgerRow[];
  records: ClaimRecord[];
  verdict?: { ok: boolean; text: string };
};

function Lab() {
  const [view, setView] = useState<LabView | null>(null);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<ScenarioResult[] | null>(null);
  const [inDoubt, setInDoubt] = useState(false);
  const labRef = useRef<KillLab | null>(null);

  async function scenario(slug: string, mode: "naive" | "gateway", title: string) {
    setBusy(true);
    setLive(null);
    setInDoubt(false);
    const def = SCENARIOS.find((s) => s.slug === slug)!;
    const run = await runScenarioMode(def, mode);
    setView({
      title,
      events: run.trace.events,
      ledger: run.ledger,
      records: run.records,
      verdict: { ok: run.result.pass, text: run.result.pass ? `PASS: ${run.result.rows} effect(s), expected ${def.expectedRows}` : `FAIL: ${run.result.failure}` },
    });
    setBusy(false);
  }

  async function syncKill(title: string, verdict?: LabView["verdict"]) {
    const lab = labRef.current!;
    const records = await lab.records();
    setInDoubt(records.some((r) => r.state === "in_doubt"));
    setView({ title, events: [...lab.trace.events], ledger: lab.rows(), records, ...(verdict ? { verdict } : {}) });
  }

  async function startKill() {
    setBusy(true);
    setLive(null);
    labRef.current = new KillLab();
    await labRef.current.start();
    await syncKill("kill -9 mid-call: waiting for a human");
    setBusy(false);
  }

  async function decide(kind: "reconcile" | "confirm" | "retry") {
    const lab = labRef.current;
    if (!lab) return;
    setBusy(true);
    if (kind === "reconcile") await lab.runReconcile();
    if (kind === "confirm") await lab.confirmExecuted("Reviewer saw re_0001 in the payment provider");
    if (kind === "retry") await lab.allowRetry("Reviewer assumed the refund failed");
    const n = lab.rows().length;
    await syncKill(
      "kill -9 mid-call: resolved",
      n === 1
        ? { ok: true, text: "One refund. The decision and who made it are kept on the record." }
        : { ok: false, text: `${n} refunds. The human allowed a retry although the ledger already had the refund. The record keeps who decided, so this is accountable, not silent.` },
    );
    setBusy(false);
  }

  async function runAll() {
    setBusy(true);
    setInDoubt(false);
    setView(null);
    const res = await runScorecard();
    setLive(res);
    setBusy(false);
  }

  // ?run=a|b|c|d|e starts a lab action on load (handy for demos); with run=c, &decide=reconcile|confirm|retry continues it.
  const autorun = useRef(false);
  useEffect(() => {
    if (autorun.current) return;
    autorun.current = true;
    const params = new URLSearchParams(window.location.search);
    const run = params.get("run");
    if (!run) return;
    document.getElementById("lab")?.scrollIntoView();
    const go = async () => {
      if (run === "a") await scenario("reply_lost_after_effect", "naive", "Naive: lost reply");
      if (run === "b") await scenario("reply_lost_after_effect", "gateway", "Retryproof: lost reply");
      if (run === "d") await scenario("intentional_repeat_new_key", "gateway", "Intentional repeat, new key");
      if (run === "e") await runAll();
      if (run === "c") {
        await startKill();
        const d = params.get("decide");
        if (d === "reconcile" || d === "confirm" || d === "retry") await decide(d);
      }
      document.getElementById("lab")?.scrollIntoView();
    };
    void go();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const s = live ? summarize(live) : null;
  return (
    <section id="lab" className="wrap section">
      <h2>Live lab</h2>
      <p className="muted">
        Runs in your browser with the real gateway state machine (the in-memory store, same transitions as the Redis Lua scripts). Nothing
        is replayed from a recording.
      </p>
      <div className="lab-buttons">
        <button disabled={busy} className="btn bad" onClick={() => scenario("reply_lost_after_effect", "naive", "Naive: lost reply")}>
          a. Naive: lost reply
        </button>
        <button disabled={busy} className="btn good" onClick={() => scenario("reply_lost_after_effect", "gateway", "Retryproof: lost reply")}>
          b. Retryproof: lost reply
        </button>
        <button disabled={busy} className="btn warn" onClick={startKill}>
          c. kill -9 mid-call (simulated in browser)
        </button>
        <button disabled={busy} className="btn" onClick={() => scenario("intentional_repeat_new_key", "gateway", "Intentional repeat, new key")}>
          d. Intentional repeat
        </button>
        <button disabled={busy} className="btn primary" onClick={runAll}>
          e. Run all 12 live
        </button>
      </div>
      <p className="muted small" style={{ marginTop: -6 }}>
        In the browser, the kill is simulated: the gateway stops after the upstream effect and before its commit, then restarts
        with the same store. The real two-process OS SIGKILL test is in <code>test/integration/kill9.test.ts</code>.
      </p>

      {inDoubt && (
        <div className="queue">
          <div>
            <div className="queue-title">Human review queue: 1 call in doubt</div>
            <div className="muted small">
              The gateway died after the refund request went out and before it recorded the reply. Retrying blind could pay twice.
              Check the ledger on the right, then decide.
            </div>
          </div>
          <div className="queue-actions">
            <button disabled={busy} className="btn good" onClick={() => decide("reconcile")}>Run reconcile hook</button>
            <button disabled={busy} className="btn" onClick={() => decide("confirm")}>Confirm executed</button>
            <button disabled={busy} className="btn bad" onClick={() => decide("retry")}>Allow retry</button>
          </div>
        </div>
      )}

      {view && (
        <div className="lab-grid">
          <div className="panel">
            <div className="panel-head">
              <span>{view.title}</span>
              {view.verdict && <span className={`chip ${view.verdict.ok ? "pass" : "fail"}`}>{view.verdict.ok ? "PASS" : "FAIL"}</span>}
            </div>
            {view.verdict && <div className={`verdict ${view.verdict.ok ? "ok" : "no"}`}>{view.verdict.text}</div>}
            <ol className="timeline">
              {view.events.map((e) => (
                <li key={e.seq} className={`ev ${e.actor}`}>
                  <span className="actor">{e.actor}</span>
                  <span className="msg">{e.message}</span>
                </li>
              ))}
            </ol>
          </div>
          <div className="side">
            <div className="panel">
              <div className="panel-head"><span>Upstream ledger (ground truth)</span><span className="muted">{view.ledger.length} {view.ledger.length === 1 ? "row" : "rows"}</span></div>
              {view.ledger.length === 0 ? (
                <div className="muted small pad">No effects.</div>
              ) : (
                <table className="mini">
                  <tbody>
                    {view.ledger.map((r) => (
                      <tr key={r.seq}>
                        <td className="mono">{r.effectId}</td>
                        <td>{r.tool}</td>
                        <td className="mono small">{JSON.stringify(r.args)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="panel">
              <div className="panel-head"><span>Idempotency records</span><span className="muted">{view.records.length}</span></div>
              {view.records.length === 0 ? (
                <div className="muted small pad">Naive path: nothing is recorded.</div>
              ) : (
                view.records.map((r) => (
                  <div key={r.key} className="record">
                    <div className="mono small">{r.key.slice(0, 30)}{r.key.length > 30 ? "..." : ""}</div>
                    <div>
                      <span className={`state ${r.state}`}>{r.state}</span>
                      <span className="muted small"> token {r.token}, attempts {r.attempts}{r.resolvedBy ? `, resolved by ${r.resolvedBy}` : ""}</span>
                    </div>
                    <div className="mono small muted">{r.history.map((h) => h.state).join(" > ")}</div>
                    {r.note && <div className="small">Note: {r.note}</div>}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {live && s && (
        <div className="panel">
          <div className="panel-head">
            <span>Live run in this browser</span>
            <span className="muted">naive {s.naivePass}/{s.total}, Retryproof {s.gatewayPass}/{s.total}</span>
          </div>
          <ScoreTable rows={live} />
        </div>
      )}
    </section>
  );
}

function How() {
  return (
    <section id="how" className="wrap section">
      <h2>How it works</h2>
      <div className="flow">
        {[
          ["Agent", "Any MCP client. Retries on timeout like every framework does."],
          ["Retryproof gateway", "Derives a key, claims it atomically, forwards once, records the result."],
          ["Claim store", "Redis Lua scripts (shared across processes) or an in-memory twin."],
          ["Tool server", "Unchanged MCP server. Optional lookup-by-key hook for reconcile."],
        ].map(([t, d], i) => (
          <div key={t} className="flow-step">
            <div className="flow-n">{i + 1}</div>
            <div className="flow-t">{t}</div>
            <div className="flow-d">{d}</div>
          </div>
        ))}
      </div>
      <div className="cols">
        <div className="panel pad">
          <h3>Key</h3>
          <p className="small">
            <code>_meta.idempotencyKey</code> if the agent sends one. Otherwise SHA-256 of canonical JSON of
            <code> [runId, stepId, tool, args]</code>, so reordered argument keys still match. With neither, the call is forwarded and
            labelled <code>unprotected</code>: hashing args alone would merge intentional repeats.
          </p>
        </div>
        <div className="panel pad">
          <h3>States</h3>
          <p className="small">
            <span className="state reserved">reserved</span> with a lease and a fencing token, then{" "}
            <span className="state completed">completed</span> (duplicates get the recorded result),{" "}
            <span className="state failed">failed</span> (retryable or terminal), or <span className="state in_doubt">in_doubt</span> when
            the request left but no reply was recorded.
          </p>
        </div>
        <div className="panel pad">
          <h3>People stay in charge</h3>
          <p className="small">
            In doubt is never retried blind. The reconcile hook asks the tool if the effect exists. If the tool cannot answer, a reviewer
            confirms or allows a retry, and the record keeps who decided and why.
          </p>
        </div>
      </div>
    </section>
  );
}
