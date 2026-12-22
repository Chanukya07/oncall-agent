"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentStatus, Finding, Incident, OnCallEvent, Report, Role, Verification } from "@/lib/oncall.ts";
import { DEMO_INCIDENTS } from "@/lib/incidents.ts";

type Timed = OnCallEvent & { at: number };
type Lane = { id: string; role: Role; label: string; status: AgentStatus; note?: string; logs: string[] };
type SavedRun = { file: string; incident: string; title: string; date: string; fixed: boolean; seconds: number };
type ShopError = { name: string; message: string; stack: string };

function reduce(events: Timed[]) {
  const lanes = new Map<string, Lane>();
  const findings: Finding[] = [];
  const patches: Extract<OnCallEvent, { t: "patch" }>[] = [];
  const verifications: Verification[] = [];
  let incident: Incident | null = null;
  let repro: Extract<OnCallEvent, { t: "repro" }> | null = null;
  let triage: Extract<OnCallEvent, { t: "triage" }> | null = null;
  let report: Report | null = null;
  let error: string | null = null;
  const t0 = events[0]?.at ?? 0;
  const timeline: { s: number; text: string }[] = [];
  for (const e of events) {
    const s = Math.round((e.at - t0) / 1000);
    if (e.t === "agent") {
      const prev = lanes.get(e.id);
      lanes.set(e.id, { id: e.id, role: e.role, label: e.label, status: e.status, note: e.note ?? prev?.note, logs: prev?.logs ?? [] });
      if (e.note && e.status !== "running") timeline.push({ s, text: `${e.label}: ${e.note}` });
    } else if (e.t === "log") {
      const l = lanes.get(e.id);
      if (l) l.logs = [...l.logs, e.text].slice(-5);
    } else if (e.t === "incident") {
      incident = e.incident;
      timeline.push({ s, text: `Paged: ${e.incident.error.name} on ${e.incident.route ?? e.incident.where}` });
    } else if (e.t === "repro") repro = e;
    else if (e.t === "triage") {
      triage = e;
      timeline.push({ s, text: `Triaged as ${e.severity}, ${e.suspects.length} investigator${e.suspects.length > 1 ? "s" : ""} sent` });
    } else if (e.t === "finding") findings.push(e.finding);
    else if (e.t === "patch") patches.push(e);
    else if (e.t === "verify") verifications.push(e.verification);
    else if (e.t === "report") report = e.report;
    else if (e.t === "error") error = e.message;
  }
  const order: Record<Role, number> = { commander: 0, repro: 1, investigator: 2, fixer: 3, verifier: 4 };
  return {
    lanes: [...lanes.values()].sort((a, b) => order[a.role] - order[b.role] || a.id.localeCompare(b.id)),
    incident,
    repro,
    triage,
    findings,
    patches,
    verifications,
    report,
    error,
    timeline,
  };
}

function Diff({ text }: { text: string }) {
  const lines = text.split("\n").filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l));
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <span key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}>
          {l + "\n"}
        </span>
      ))}
    </pre>
  );
}

function postmortem(r: Report, incident: Incident | null, timeline: { s: number; text: string }[]) {
  return `# Postmortem: ${r.title}

**Severity:** ${r.severity}
**Status:** ${r.fixed ? "Fix verified in a sandbox, patch ready" : "Not fixed, escalated to a human"}
**Time to ${r.fixed ? "verified fix" : "escalation"}:** ${r.seconds}s

## What happened
${r.summary}${r.impact ? `\n\nImpact: ${r.impact}` : ""}

${incident ? `\`\`\`\n${incident.error.stack}\n\`\`\`` : ""}

## Root cause
${r.rootCause || "Not found."} (${r.file}${r.line ? `, line ${r.line}` : ""})

## Fix
${r.fix || "None verified."}

${r.diff ? `\`\`\`diff\n${r.diff}\n\`\`\`` : ""}

## Verification
${r.verification ? `- Failing request replayed on the patched code: ${r.verification.reproFixed ? "no longer crashes" : "still crashes"}\n- Existing tests: ${r.verification.tests.ran ? r.verification.tests.summary : "none"}` : "Not run."}

## Prevention
${r.prevention || "-"}

## Timeline
${timeline.map((t) => `- +${t.s}s ${t.text}`).join("\n")}
`;
}

export default function Page() {
  const [live, setLive] = useState<boolean | null>(null);
  const [invite, setInvite] = useState("");
  const [events, setEvents] = useState<Timed[]>([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"live" | "replay" | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedRun[]>([]);
  const [orders, setOrders] = useState<Record<string, { status: number; error?: ShopError; body?: unknown } | "sending">>({});
  const [repo, setRepo] = useState("");
  const [repoError, setRepoError] = useState("");
  const [hint, setHint] = useState("");
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const stop = useRef(false);
  const runRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // A share link (/?invite=TOKEN) turns on live runs for this browser.
    const url = new URL(window.location.href);
    const fromLink = url.searchParams.get("invite");
    if (fromLink) {
      localStorage.setItem("oncall-invite", fromLink);
      url.searchParams.delete("invite");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    setInvite(fromLink || localStorage.getItem("oncall-invite") || "");
    fetch("/api/incident").then((r) => r.json()).then((d) => setLive(Boolean(d.live))).catch(() => setLive(false));
    fetch("/runs/index.json").then((r) => r.json()).then((d) => setSaved(d.runs ?? [])).catch(() => {});
  }, []);

  async function placeOrder(id: string) {
    const d = DEMO_INCIDENTS.find((x) => x.id === id)!;
    setOrders((o) => ({ ...o, [id]: "sending" }));
    const res = await fetch("/api/shop/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(d.order) });
    const body = await res.json().catch(() => ({}));
    setOrders((o) => ({ ...o, [id]: { status: res.status, error: body.error, body } }));
  }

  async function startLive(payload: Record<string, string>) {
    stop.current = true;
    setFormError(null);
    setEvents([]);
    setBusy(true);
    setMode("live");
    setTimeout(() => runRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
    try {
      const res = await fetch("/api/incident", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...payload, invite }) });
      if (!res.ok || !res.body) {
        const d = await res.json().catch(() => ({}));
        setFormError(d.error ?? `Request failed (${res.status})`);
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        const parsed = lines.filter((l) => l.trim()).map((l) => JSON.parse(l) as Timed);
        if (parsed.length) setEvents((prev) => [...prev, ...parsed]);
      }
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function replay(file: string) {
    stop.current = false;
    setFormError(null);
    setEvents([]);
    setMode("replay");
    setBusy(true);
    setTimeout(() => runRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
    try {
      const run = (await (await fetch(`/runs/${file}`)).json()) as { events: Timed[] };
      let last = run.events[0]?.at ?? 0;
      for (const e of run.events) {
        if (stop.current) break;
        const gap = Math.min((e.at - last) / 5, 900);
        last = e.at;
        if (gap > 0) await new Promise((r) => setTimeout(r, gap));
        setEvents((prev) => [...prev, e]);
      }
    } finally {
      setBusy(false);
    }
  }

  function downloadRun() {
    const blob = new Blob([JSON.stringify({ events }, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `oncall-run-${Date.now()}.json`;
    a.click();
  }

  function downloadPatch(diff: string) {
    const blob = new Blob([diff], { type: "text/x-diff" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "fix.patch";
    a.click();
  }

  const s = reduce(events);
  const savedFor = (id: string) => saved.find((r) => r.incident === id);

  return (
    <main>
      <h1>
        On-Call <span>Agent</span>
      </h1>
      <p className="lede">
        When a live app throws an error, a team of AI agents takes the page: one reproduces the crash in a sandbox, investigators check the suspect files in
        parallel, a fixer writes the smallest patch, and a verifier proves the fix before anyone is told it's fixed.
      </p>
      <div className="flow">
        <b>Error in production</b> → <b>Repro in a sandbox</b> → <b>Investigators in parallel</b> → <b>Fixer</b> → <b>Verifier</b> → <b>Postmortem</b>
      </div>

      <h2>1. Break the live demo store</h2>
      <p className="hint" style={{ marginTop: -4 }}>
        This site runs a small store with two real bugs. Place an order to make it fail for real, then page the agent.
      </p>
      <div className="orders">
        {DEMO_INCIDENTS.map((d) => {
          const o = orders[d.id];
          const sv = savedFor(d.id);
          return (
            <div className="box order" key={d.id}>
              <div className="role">{d.route}</div>
              <h3>{d.title}</h3>
              <p className="note">{d.customer}</p>
              <button className="ghost" onClick={() => placeOrder(d.id)} disabled={o === "sending"}>
                {o === "sending" ? "Placing order…" : "Place this order"}
              </button>
              {o && o !== "sending" && (
                <div className={o.status >= 500 ? "resp bad" : "resp"}>
                  <div className="meta">
                    HTTP {o.status} {o.status >= 500 ? "Internal Server Error" : ""}
                  </div>
                  {o.error ? <pre>{o.error.stack || `${o.error.name}: ${o.error.message}`}</pre> : <pre>{JSON.stringify(o.body, null, 1).slice(0, 400)}</pre>}
                </div>
              )}
              <div className="row" style={{ marginTop: 12 }}>
                {live && invite && (
                  <button onClick={() => startLive({ demo: d.id })} disabled={busy || !invite}>
                    Page the agent
                  </button>
                )}
                {sv && (
                  <button className={live ? "ghost" : ""} onClick={() => replay(sv.file)} disabled={busy}>
                    Replay a real run ({sv.seconds}s)
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {live && !invite && (
        <div className="hint">Live runs open from a share link, because sandboxes and model calls run on a free budget. Replays are open to everyone.</div>
      )}
      {live && invite && (
        <div className="row" style={{ marginTop: 12, alignItems: "center" }}>
          <span className="pill">Live runs on</span>
          <button
            className="ghost"
            onClick={() => {
              navigator.clipboard.writeText(`${window.location.origin}/?invite=${encodeURIComponent(invite)}`);
              setLinkCopied(true);
              setTimeout(() => setLinkCopied(false), 1500);
            }}
          >
            {linkCopied ? "Link copied" : "Copy share link"}
          </button>
        </div>
      )}
      {live === false && <div className="hint">Live runs are off on this deployment. The store still fails for real, and saved runs replay.</div>}

      <details className="own">
        <summary>2. Or bring your own public repo</summary>
        <div className="box" style={{ marginTop: 10 }}>
          <div className="row">
            <input className="repo" placeholder="https://github.com/owner/repo" value={repo} onChange={(e) => setRepo(e.target.value)} disabled={busy} />
          </div>
          <textarea placeholder="Paste the error and stack trace from your logs" value={repoError} onChange={(e) => setRepoError(e.target.value)} disabled={busy} rows={6} />
          <input className="repo wide" placeholder="Optional: how it happens, e.g. calling slugify('') from src/index.js" value={hint} onChange={(e) => setHint(e.target.value)} disabled={busy} />
          <div className="row" style={{ marginTop: 10 }}>
            <button onClick={() => startLive({ repo, error: repoError, hint })} disabled={busy || !live || !invite || !repo || !repoError}>
              Page the agent
            </button>
          </div>
          <div className="hint">JavaScript and TypeScript repos under 30 MB. The repro agent writes a script that triggers your error before anything is fixed.</div>
        </div>
      </details>

      {formError && <div className="err">{formError}</div>}

      <div ref={runRef} />
      {events.length > 0 && (
        <>
          <h2>
            {mode === "replay" ? "Replay of a real run" : "Live run"}
            {busy && <span className="live-dot" />}
          </h2>

          {s.incident && (
            <div className="box incident">
              <div className="role">
                Incident · {s.incident.where}
                {s.triage && <span className={`sev ${s.triage.severity}`}>{s.triage.severity}</span>}
              </div>
              <h3>{s.triage?.summary ?? s.incident.title}</h3>
              <pre>{s.incident.error.stack}</pre>
            </div>
          )}

          <div className="lanes">
            {s.lanes.map((l) => (
              <div key={l.id} className={`lane ${l.status}`}>
                <div className="role">{l.role}</div>
                <h3>
                  <span className={`dot ${l.status}`} />
                  {l.label}
                </h3>
                {l.note && <div className="note">{l.note}</div>}
                <ul className="logs">
                  {l.logs.map((x, i) => (
                    <li key={i}>› {x}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {s.findings.length > 0 && (
            <>
              <h2>Investigator findings</h2>
              {s.findings.map((f) => (
                <div key={f.agent} className={`finding ${f.isRootCause ? "root" : ""}`}>
                  <div className="meta">
                    {f.file}
                    {f.line ? `:${f.line}` : ""} · {f.isRootCause ? "root cause" : "not the root cause"} · {Math.round(f.confidence * 100)}% sure
                  </div>
                  <div>{f.rootCause}</div>
                  {f.fixPlan && <div className="meta">Fix idea: {f.fixPlan}</div>}
                </div>
              ))}
            </>
          )}

          {s.patches.length > 0 && (
            <>
              <h2>Patch{s.patches.length > 1 ? "es" : ""}</h2>
              {s.patches.map((p, i) => {
                const v = s.verifications.find((x) => x.attempt === p.attempt);
                return (
                  <div key={i} className="box" style={{ marginBottom: 12 }}>
                    <div className="meta">
                      Attempt {p.attempt} · {p.file}
                      {v && <span className={v.ok ? "pill ok" : "pill bad"}>{v.ok ? "verified" : "rejected by verifier"}</span>}
                    </div>
                    <div className="note">{p.summary}</div>
                    <Diff text={p.diff} />
                    {v && (
                      <div className="checks">
                        <div>{v.reproFixed ? "✓" : "✗"} Failing request replayed on the patched code {v.reproFixed ? "no longer crashes" : "still crashes"}</div>
                        <div>
                          {v.tests.ran ? (v.tests.passed ? "✓" : "✗") : "·"} Existing tests: {v.tests.ran ? v.tests.summary : "none in this repo"}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </>
          )}

          {s.report && (
            <>
              <h2>Postmortem</h2>
              <div className={`box report ${s.report.fixed ? "fixed" : "open"}`}>
                <div className="stats">
                  <div className="stat">
                    <b>{s.report.fixed ? "Fixed" : "Escalated"}</b>
                    <span>{s.report.fixed ? "verified in a sandbox" : "no verified fix"}</span>
                  </div>
                  <div className="stat">
                    <b>{s.report.seconds}s</b>
                    <span>page to {s.report.fixed ? "verified fix" : "escalation"}</span>
                  </div>
                  <div className="stat">
                    <b>{s.findings.length + 2}</b>
                    <span>agents involved</span>
                  </div>
                  <div className="stat">
                    <b>{s.report.modelCalls}</b>
                    <span>model calls</span>
                  </div>
                </div>
                <dl className="kv">
                  <dt>Root cause</dt>
                  <dd>
                    {s.report.rootCause || "Not found"} {s.report.file && `(${s.report.file}${s.report.line ? `:${s.report.line}` : ""})`}
                  </dd>
                  {s.report.fix && (
                    <>
                      <dt>Fix</dt>
                      <dd>{s.report.fix}</dd>
                    </>
                  )}
                  {s.report.prevention && (
                    <>
                      <dt>Prevention</dt>
                      <dd>{s.report.prevention}</dd>
                    </>
                  )}
                </dl>
                <h3 style={{ margin: "16px 0 6px", fontSize: 14 }}>Timeline</h3>
                <ul className="timeline">
                  {s.timeline.map((t, i) => (
                    <li key={i}>
                      <span>+{t.s}s</span> {t.text}
                    </li>
                  ))}
                </ul>
                <div className="row" style={{ marginTop: 14 }}>
                  {s.report.diff && (
                    <button onClick={() => downloadPatch(s.report!.diff)}>Download fix.patch</button>
                  )}
                  <button
                    className="ghost"
                    onClick={() => {
                      navigator.clipboard.writeText(postmortem(s.report!, s.incident, s.timeline));
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                  >
                    {copied ? "Copied" : "Copy postmortem (Markdown)"}
                  </button>
                  {mode === "live" && !busy && (
                    <button className="ghost" onClick={downloadRun}>
                      Save this run
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
          {s.error && <div className="err">Run stopped: {s.error}</div>}
        </>
      )}

      <footer>
        Built with Next.js, Vercel Sandbox (one Firecracker microVM per incident, network locked) and free models through OpenRouter. The agents only change
        code inside the sandbox; nothing is pushed to the store without a human.
      </footer>
    </main>
  );
}
