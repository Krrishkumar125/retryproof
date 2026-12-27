import { useEffect, useRef, useState } from "react";
import { runScenarioMode, runScorecard, SCENARIOS, summarize, type ScenarioResult, type ModeRun } from "../../src/scenarios/scenarios";
import { KillLab } from "../../src/sim/kill-lab";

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


function download(name: string, evidence: unknown) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], { type: "application/json" }));
  link.download = "retryproof-" + name + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

type Evidence = Pick<ModeRun, "ledger" | "records"> & { events: ModeRun["trace"]["events"] };
type Comparison = { slug: string; naive: ModeRun; gateway: ModeRun };
const snapshot = (run: ModeRun) => ({ ledger: run.ledger, records: run.records, events: run.trace.events });

function Details({ data }: { data: Evidence }) {
  const [actor, setActor] = useState("");
  return <div className="details">
    <section>
      <div className="line"><h3>Event trace</h3>
        <select aria-label="Filter events" value={actor} onChange={e => setActor(e.target.value)}>
          <option value="">All actors</option>
          {[...new Set(data.events.map(e => e.actor))].map(a => <option key={a}>{a}</option>)}
        </select>
      </div>
      <ol>{data.events.filter(e => !actor || e.actor === actor).map(e =>
        <li key={e.seq}><small>{String(e.seq).padStart(2, "0")}</small><b className={e.actor}>{e.actor}</b><span>{e.message}</span></li>)}</ol>
    </section>
    <aside>
      <h3>Effect ledger · {data.ledger.length}</h3>
      {!data.ledger.length && <p>No writes</p>}
      {data.ledger.map(row => <details key={row.seq}><summary>{row.effectId} · {row.tool}</summary><pre>{JSON.stringify(row.args, null, 2)}</pre></details>)}
      <h3>Claims · {data.records.length}</h3>
      {!data.records.length && <p>No idempotency records</p>}
      {data.records.map(r => <details key={r.key} open>
        <summary>{r.state} · attempt {r.attempts}</summary>
        <code>{r.key}</code>
        {r.history.map((h,i) => <p key={i}><strong>{h.state}</strong> · {h.reason}</p>)}
        {r.note && <p>{r.note}</p>}
      </details>)}
    </aside>
  </div>;
}

function Path({ label, run, selected, onClick }: { label: string; run: ModeRun; selected: boolean; onClick: () => void }) {
  const r = run.result;
  return <button className={"path " + (r.pass ? "pass" : "fail")} aria-pressed={selected} onClick={onClick}>
    <span className="line"><strong>{label}</strong><b className="badge">{r.pass ? "✓ PASS" : "× FAIL"}</b></span>
    <span className="effect">{r.rows} <span>{r.rows === 1 ? "effect" : "effects"}</span></span>
    <span className="rail">{run.ledger.map(l => <code key={l.seq}>{l.effectId}</code>)}</span>
    <span className="line"><span>{r.attempts} attempts · {r.restarts} restarts</span><strong>{selected ? "Viewing trace" : "Inspect →"}</strong></span>
  </button>;
}

export function App() {
  const [results, setResults] = useState<ResultsFile | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pair, setPair] = useState<Comparison>();
  const [side, setSide] = useState<"gateway" | "naive">("gateway");
  const [slug, setSlug] = useState("reply_lost_after_effect");
  const [lab, setLab] = useState<KillLab>();
  const [review, setReview] = useState<Evidence>();
  const [note, setNote] = useState("");
  const [live, setLive] = useState<ScenarioResult[]>();
  const [query, setQuery] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const started = useRef(false);
  const def = SCENARIOS.find(s => s.slug === slug)!;
  const rows = live ?? results?.scenarios ?? [];
  const stats = rows.length ? summarize(rows) : null;
  const benchmark = results?.runs.find(r => r.store === "redis") ?? results?.runs[0];
  const filtered = rows.filter(r => (!failedOnly || !r.naive.pass || !r.gateway.pass) &&
    [r.title, r.story, r.slug, ...r.gateway.transitions].join(" ").toLowerCase().includes(query.trim().toLowerCase()));

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : "Run interrupted"); }
    finally { setBusy(false); }
  }
  async function compare(key: string, path: "gateway" | "naive" = "gateway") {
    const scenario = SCENARIOS.find(s => s.slug === key);
    if (!scenario) return;
    setReview(undefined);
    setPair(undefined);
    setSlug(key);
    setSide(path);
    const naive = await runScenarioMode(scenario, "naive");
    const gateway = await runScenarioMode(scenario, "gateway");
    setPair({ slug: key, naive, gateway });
  }
  async function crash(decision?: string | null) {
    const session = new KillLab();
    setNote("");
    setLab(session);
    setPair(undefined);
    await session.start();
    if (decision === "reconcile" || decision === "confirm" || decision === "retry") {
      await decide(session, decision, "Scripted demo decision");
    } else await refresh(session);
  }
  async function refresh(session: KillLab) {
    setReview({ records: await session.records(), ledger: session.rows(), events: [...session.trace.events] });
  }
  async function decide(session: KillLab, kind: string, why: string) {
    if (kind === "reconcile") await session.runReconcile();
    else if (kind === "confirm") await session.confirmExecuted(why);
    else await session.allowRetry(why);
    await refresh(session);
  }
  async function suite() { setLive(await runScorecard()); }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    fetch("./results.json").then(r => r.ok ? r.json() : Promise.reject()).then(setResults).catch(() => setLoadError(true));
    const params = new URLSearchParams(window.location.search);
    const id = params.get("run");
    void run(async () => {
      if (id === "c") return crash(params.get("decide"));
      await compare(id === "d" ? "intentional_repeat_new_key" : slug, id === "a" ? "naive" : "gateway");
      if (id === "e") { await suite(); location.hash = "scorecard"; }
    });
  }, []);
  const pending = review?.records.some(r => r.state === "in_doubt");
  return <>
    <header><div className="wrap line">
      <a className="brand" href="#top"><svg width="32" height="36" viewBox="0 0 32 36" fill="none" aria-hidden="true"><path d="M16 2 30 7v10q0 10-14 17Q2 27 2 17V7Z" fill="#54e8bd"/><path d="m9 17 5 5 10-11" stroke="#09242b" strokeWidth="3"/></svg> Retryproof</a>
      <nav><a href="#lab">Lab</a><a href="#scorecard">Scorecard</a><a href="#how">Guide</a><a href={REPO}>GitHub ↗</a></nav>
    </div></header>
    <main id="top">
      <section className="hero"><div className="wrap heroGrid">
        <div><small>MCP / RELIABILITY LAB</small><h1>One intent. <em>One effect.</em></h1>
        <p>Lose a reply mid-refund. Compare what gets written when the agent retries directly and through the gateway.</p></div>
        <div className="meters">
          <small>{live ? "BROWSER RUN" : "SAVED SCORECARD"} · SCENARIOS PASSED</small>
          {stats && (["naive","gateway"] as const).map(k => <div className="meter" key={k}>
            {k === "naive" ? "Direct" : "Retryproof"}<div>{rows.map(r => <span key={r.id} title={r.title} className={r[k].pass ? "yes" : "no"}/>)}</div><b>{k === "naive" ? stats.naivePass : stats.gatewayPass}/{stats.total}</b></div>)}
          {!stats && <p>{loadError ? "No saved results. Run the suite below." : "Loading…"}</p>}
        </div>
      </div></section>
      <section id="lab" className="wrap section">
        <div className="line"><h2>Fault lab</h2><small>● IN MEMORY · SYNTHETIC DATA</small></div>
        <div className="toolbar">
          <select disabled={busy} value={slug} onChange={e => void run(() => compare(e.target.value))} aria-label="Scenario">
            {SCENARIOS.map(s => <option key={s.slug} value={s.slug}>{String(s.id).padStart(2,"0")} / {s.title}</option>)}
          </select>
          <button disabled={busy} className="primary" onClick={() => void run(() => compare(slug))}>↻ Compare paths</button>
          <button disabled={busy} onClick={() => void run(() => crash())}>Simulate crash</button>
        </div>
        {busy && <p role="status">Running in this browser…</p>}
        {error && <p role="alert">{error}</p>}
        {pair && <>
          <p>{def.story} <strong>Expected · {def.expectedRows} {def.expectedRows === 1 ? "effect" : "effects"}</strong></p>
          <div className="paths">
            <Path run={pair.naive} label="Direct retry" selected={side === "naive"} onClick={() => setSide("naive")}/>
            <Path run={pair.gateway} label="Retryproof" selected={side === "gateway"} onClick={() => setSide("gateway")}/>
          </div>
          <Details key={pair.slug + side} data={snapshot(pair[side])}/>
          <button onClick={() => download(slug, { scenario: slug, expected: def.expectedRows, ...pair })}>Download both traces ↓</button>
        </>}
        {review && lab && <div>
          <div className="queue">
            <h3>{pending ? "In doubt · refund needs review" : review.ledger.length === 1 ? "Resolved · one refund" : "Duplicate refund · review the decision"}</h3>
            <p>The simulated process stopped after sending the refund. Inspect the ledger before making a decision. A retry here will issue a second refund.</p>
            {pending && <>
              <input placeholder="Evidence for a manual decision" aria-label="Review note" maxLength={240} value={note} onChange={e => setNote(e.target.value)}/>
              <div className="toolbar">{["reconcile","confirm","retry"].map((k,i) => <button key={k} className={i === 0 ? "primary" : i === 2 ? "danger" : ""} disabled={busy || (i > 0 && !note.trim())} onClick={() => void run(() => decide(lab,k,note.trim()))}>{["Check provider","Confirm executed","Force retry"][i]}</button>)}</div>
            </>}
          </div>
          <Details key="review" data={review}/>
          <button onClick={() => download("review",review)}>Download review ↓</button>
        </div>}
      </section>
      <section id="scorecard" className="wrap section">
        <div className="line"><h2>Scenario scorecard</h2>
          <button className="primary" disabled={busy} onClick={() => void run(suite)}>Run all {SCENARIOS.length} live</button>
        </div>
        <p>{live ? "Live results from this browser." : results ? "Saved run · " + new Date(results.generatedAt).toLocaleString() + " · Node " + results.node + " · " + results.primaryStore : "Run the suite to generate results."} Each check counts ledger writes and verifies the expected gateway behaviour.</p>
        {benchmark && <p>Saved benchmark · {benchmark.store} · {(benchmark.overhead.gatewayMsPerCall - benchmark.overhead.directMsPerCall).toFixed(3)} ms added per call. <a href="./results.json" download>Raw measurements ↓</a></p>}
        <div className="toolbar">
          <input type="search" placeholder="Find a scenario or state" aria-label="Find a scenario" value={query} onChange={e => setQuery(e.target.value)}/>
          <button aria-pressed={failedOnly} onClick={() => setFailedOnly(!failedOnly)}>Failures only</button>
          {live && <><button onClick={() => download("suite", live)}>Export run ↓</button><button onClick={() => setLive(undefined)}>Show saved</button></>}
        </div>
        <div className="matrix">
          <div className="grid"><strong>Replay scenario</strong><strong>Target</strong><strong>Direct</strong><strong>Gateway</strong></div>
          {filtered.map(r => <button disabled={busy} className="grid" key={r.slug} onClick={() => {
            void run(() => compare(r.slug));
            document.getElementById("lab")?.scrollIntoView();
          }}>
            <span>{r.id}. {r.title} ↗</span><span>{r.expectedRows}</span>
            {[r.naive,r.gateway].map((v,i) => <b key={i} className={v.pass ? "pass" : "fail"}>{v.rows} {v.pass ? "✓" : "×"}</b>)}
          </button>)}
          {!filtered.length && <p>No matching scenarios</p>}
        </div>
      </section>
      <How/>
    </main>
    <footer className="wrap section">Synthetic data only · <a href={ISSUE}>MCP issue #3394 ↗</a> · <a href={REPO}>Source and OS crash test ↗</a></footer>
  </>;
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
            <code> [runId, stepId, tool, args]</code>, so reordered argument keys still match. With neither, the default forwards the call and it is
            labelled <code>unprotected</code>: set RP_REQUIRE_KEY=1 to reject it.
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
            In doubt is never retried blind. A lookup must confirm the effect or definitively rule it out. If the tool cannot answer, a reviewer
            confirms or allows a retry, and the record keeps who decided and why.
          </p>
        </div>
      </div>
    </section>
  );
}
