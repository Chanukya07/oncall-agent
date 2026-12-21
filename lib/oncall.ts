// On-Call Agent: a commander agent takes a production error, a repro agent reproduces it in a
// sandbox, investigator subagents examine the suspect files in parallel, a fixer writes a patch,
// and a verifier proves the fix in the same sandbox before anything is reported as fixed.

import { type Box, type BoxFactory, clip } from "./box.ts";
import { type ChatFn, chatJson } from "./llm.ts";
import { SHOP_ENTRY, SHOP_FILES, runCheckout } from "./demo-shop.ts";
import { DEMO_INCIDENTS } from "./incidents.ts";

export type Role = "commander" | "repro" | "investigator" | "fixer" | "verifier";
export type AgentStatus = "queued" | "running" | "done" | "failed";

export type Incident = {
  source: "demo" | "repo";
  title: string;
  where: string;
  route?: string;
  request?: unknown;
  error: { name: string; message: string; stack: string };
};

export type Finding = {
  agent: string;
  file: string;
  line: number | null;
  isRootCause: boolean;
  rootCause: string;
  fixPlan: string;
  confidence: number;
};

export type Verification = {
  attempt: number;
  reproFixed: boolean;
  reproOutput: string;
  tests: { ran: boolean; passed: boolean; baselinePassed: boolean | null; summary: string; output: string };
  ok: boolean;
};

export type Report = {
  title: string;
  severity: string;
  summary: string;
  impact: string;
  rootCause: string;
  file: string;
  line: number | null;
  fix: string;
  prevention: string;
  diff: string;
  fixed: boolean;
  verification: Verification | null;
  seconds: number;
  modelCalls: number;
};

export type OnCallEvent =
  | { t: "agent"; id: string; role: Role; label: string; status: AgentStatus; note?: string }
  | { t: "log"; id: string; text: string }
  | { t: "incident"; incident: Incident }
  | { t: "repro"; reproduced: boolean; output: string }
  | { t: "triage"; severity: string; summary: string; suspects: { file: string; why: string }[] }
  | { t: "finding"; finding: Finding }
  | { t: "patch"; attempt: number; file: string; summary: string; diff: string }
  | { t: "verify"; verification: Verification }
  | { t: "report"; report: Report }
  | { t: "done"; fixed: boolean; seconds: number }
  | { t: "error"; message: string };

export type OnCallInput = { kind: "demo"; incidentId: string } | { kind: "repo"; repoUrl: string; errorText: string; hint?: string };

export type OnCallDeps = { box: BoxFactory; chat: ChatFn; emit: (e: OnCallEvent) => void };

const WORK = "__oncall__";
const CODE_FILE = /\.(m?js|cjs|ts|mts|cts|jsx|tsx)$/;
const SKIP = /(^|\/)(node_modules|dist|build|coverage|vendor|\.next|__oncall__)\//;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function parseRepoUrl(input: string): { owner: string; name: string; url: string } | null {
  const m = input.trim().match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/);
  if (!m) return null;
  return { owner: m[1], name: m[2], url: `https://github.com/${m[1]}/${m[2]}.git` };
}

function numbered(text: string, maxLines = 400) {
  const lines = text.split("\n");
  const shown = lines.slice(0, maxLines).map((l, i) => `${String(i + 1).padStart(3)}| ${l}`);
  if (lines.length > maxLines) shown.push(`…[${lines.length - maxLines} more lines]`);
  return shown.join("\n");
}

/** Files named in a stack trace that exist in the app, in stack order. */
export function stackFiles(stack: string, files: string[]): { file: string; line: number }[] {
  const out: { file: string; line: number }[] = [];
  const re = /([\w@./-]+\.(?:m?js|cjs|ts|mts|cts|jsx|tsx)):(\d+):\d+/g;
  for (const m of stack.matchAll(re)) {
    const hit = files.find((f) => m[1] === f || m[1].endsWith("/" + f));
    if (hit && !hit.startsWith(WORK) && !out.some((o) => o.file === hit)) out.push({ file: hit, line: Number(m[2]) });
  }
  return out;
}

/** Apply search/replace edits. Each search must match exactly once. */
export function applyEdits(content: string, edits: { search: string; replace: string }[]): { ok: true; content: string } | { ok: false; reason: string } {
  let out = content;
  for (const e of edits) {
    let search = e.search ?? "";
    let replace = e.replace ?? "";
    // Models sometimes copy the line-number gutter; strip it if every line has one.
    const gutter = /^\s*\d+\| ?/;
    if (search && search.split("\n").every((l) => gutter.test(l))) {
      search = search.split("\n").map((l) => l.replace(gutter, "")).join("\n");
      if (replace.split("\n").every((l) => gutter.test(l) || !l.trim())) replace = replace.split("\n").map((l) => l.replace(gutter, "")).join("\n");
    }
    if (!search.trim()) return { ok: false, reason: "an edit had an empty search block" };
    const count = out.split(search).length - 1;
    if (count !== 1) return { ok: false, reason: `a search block matched ${count} times, it must match exactly once:\n${search.slice(0, 300)}` };
    out = out.replace(search, () => replace);
  }
  return { ok: true, content: out };
}

export function reproHarness(entry: string, fn: string, input: unknown) {
  return `// Replays the failing request against the app's own code.
import { pathToFileURL } from "node:url";
import path from "node:path";
const mod = await import(pathToFileURL(path.resolve(${JSON.stringify(entry)})).href);
const fn = mod[${JSON.stringify(fn)}] ?? mod.default?.[${JSON.stringify(fn)}];
try {
  const out = await fn(${JSON.stringify(input)});
  console.log("RESULT " + JSON.stringify(out).slice(0, 600));
} catch (e) {
  if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError || e instanceof SyntaxError) {
    console.log("CRASH");
    console.log(e.stack);
    process.exit(1);
  }
  console.log("HANDLED " + (e && e.message));
}
`;
}

function crashed(r: { exitCode: number; output: string }) {
  return r.exitCode !== 0 && /CRASH/.test(r.output);
}

function testsSummary(output: string) {
  const pass = output.match(/^# pass (\d+)/m)?.[1] ?? output.match(/(\d+) passing/)?.[1] ?? output.match(/Tests:.*?(\d+) passed/)?.[1];
  const fail = output.match(/^# fail (\d+)/m)?.[1] ?? output.match(/(\d+) failing/)?.[1] ?? output.match(/Tests:.*?(\d+) failed/)?.[1];
  if (pass || fail) return `${pass ?? 0} passed, ${fail ?? 0} failed`;
  return "";
}

export async function runOnCall(input: OnCallInput, deps: OnCallDeps): Promise<Report | null> {
  const { emit } = deps;
  const t0 = Date.now();
  let calls = 0;
  const chat: ChatFn = async (o) => {
    calls++;
    return deps.chat(o);
  };
  const agent = (id: string, role: Role, label: string, status: AgentStatus, note?: string) => emit({ t: "agent", id, role, label, status, note });
  const log = (id: string, text: string) => emit({ t: "log", id, text });

  agent("commander", "commander", "Incident commander", "running", "Paged. Reading the incident.");

  // ---- 1. The incident ----
  let incident: Incident;
  let box: Box | null = null;
  let entry: { file: string; fn: string; input: unknown } | null = null;
  if (input.kind === "demo") {
    const d = DEMO_INCIDENTS.find((x) => x.id === input.incidentId);
    if (!d) throw new Error("Unknown demo incident");
    const live = runCheckout(d.order);
    if (live.ok) throw new Error("The demo store didn't fail for that order");
    incident = { source: "demo", title: d.title, where: "Demo store on this site", route: d.route, request: d.order, error: live.error };
    entry = { file: SHOP_ENTRY.file, fn: SHOP_ENTRY.fn, input: d.order };
  } else {
    const first = input.errorText.trim().split("\n")[0] ?? "";
    const m = first.match(/^(\w*Error)\b:?\s*(.*)$/);
    incident = {
      source: "repo",
      title: clip(first || "Production error", 120),
      where: input.repoUrl.replace(/^https?:\/\//, "").replace(/\.git$/, ""),
      error: { name: m?.[1] ?? "Error", message: m?.[2] ?? first, stack: clip(input.errorText, 4000) },
    };
  }
  emit({ t: "incident", incident });
  log("commander", `${incident.error.name}: ${clip(incident.error.message, 120)}`);

  try {
    // ---- 2. Sandbox with the code that failed ----
    agent("repro", "repro", "Repro agent", "running", "Starting a sandbox with the deployed code.");
    if (input.kind === "demo") {
      box = await deps.box({ type: "files", files: SHOP_FILES }, "oncall");
      log("repro", "Sandbox up with the store's code");
    } else {
      box = await deps.box({ type: "git", url: input.repoUrl }, "oncall");
      log("repro", "Repo cloned into a sandbox");
      const inst = await box.sh(
        `if [ -f package.json ] && grep -q '"dependencies"\\|"devDependencies"' package.json; then npm install --ignore-scripts --no-audit --no-fund --loglevel=error 2>&1 | tail -5; fi`,
        { timeoutMs: 150_000 },
      );
      log("repro", inst.exitCode === 0 ? "Dependencies installed" : "Install had errors, carrying on");
    }
    await box.sh(`mkdir -p ${WORK}`);
    await box.lockNetwork();
    log("repro", "Network locked, the code can't reach the internet");

    const listing = await box.sh(`git ls-files 2>/dev/null | head -2000`);
    const allFiles = listing.output.split("\n").map((s) => s.trim()).filter(Boolean);
    const codeFiles = allFiles.filter((f) => CODE_FILE.test(f) && !SKIP.test(f));
    const pkg = (await box.read("package.json")) ?? "";
    const testScript = (() => {
      try {
        const t = (JSON.parse(pkg) as { scripts?: { test?: string } }).scripts?.test ?? "";
        return t && !/no test specified/.test(t) ? t : "";
      } catch {
        return "";
      }
    })();

    // Baseline tests, so a later failure can be told apart from one that was already there.
    let baseline: boolean | null = null;
    if (testScript) {
      const b = await box.sh(`npm test 2>&1 | tail -40; exit \${PIPESTATUS[0]}`, { timeoutMs: 120_000 });
      baseline = b.exitCode === 0;
      log("repro", `Existing tests before any change: ${testsSummary(b.output) || (baseline ? "passing" : "failing")}`);
    }

    // ---- 3. Reproduce ----
    const reproPath = `${WORK}/repro.mjs`;
    let repro: { exitCode: number; output: string };
    if (entry) {
      await box.write(reproPath, reproHarness(entry.file, entry.fn, entry.input));
      log("repro", "Replaying the failing request against the code");
      repro = await box.sh(`node ${reproPath}`, { timeoutMs: 60_000 });
    } else {
      const hint = input.kind === "repo" ? input.hint ?? "" : "";
      const readme = clip((await box.read("README.md")) ?? "", 1500);
      const mentioned = stackFiles(incident.error.stack, codeFiles).slice(0, 2);
      const context = (await Promise.all(mentioned.map(async (m) => `--- ${m.file}\n${clip((await box!.read(m.file)) ?? "", 4000)}`))).join("\n\n");
      repro = { exitCode: 0, output: "" };
      let feedback = "";
      for (let attempt = 1; attempt <= 2; attempt++) {
        log("repro", attempt === 1 ? "Writing a script that triggers the error" : "First script didn't trigger it, trying again");
        const r = await chatJson<{ script: string }>(chat, {
          model: "repro",
          maxTokens: 1500,
          messages: [
            {
              role: "system",
              content:
                "You reproduce production errors. Write one Node.js ES module script that imports the app's own code with relative paths from the repo root and triggers the reported error. The script must catch the error and, if it is a TypeError, RangeError, ReferenceError or SyntaxError, print the word CRASH then e.stack and exit with code 1. If the call succeeds, print RESULT and exit 0. Use only Node built-ins and the repo's own files; there is no network. Reply with JSON: {\"script\": \"...\"}",
            },
            {
              role: "user",
              content: `Error report:\n${clip(incident.error.stack, 2500)}\n\nHow it happens (from the user): ${hint || "not given"}\n\npackage.json:\n${clip(pkg, 1200)}\n\nFiles:\n${codeFiles.slice(0, 150).join("\n")}\n\nREADME:\n${readme}\n\n${context}${feedback}`,
            },
          ],
        });
        await box.write(reproPath, r.script ?? "");
        repro = await box.sh(`node ${reproPath}`, { timeoutMs: 60_000 });
        if (crashed(repro)) break;
        feedback = `\n\nYour last script did not reproduce it. Its output:\n${clip(repro.output, 1500)}`;
      }
    }
    const reproduced = crashed(repro);
    emit({ t: "repro", reproduced, output: clip(repro.output, 3000) });
    if (!reproduced) {
      agent("repro", "repro", "Repro agent", "failed", "Couldn't reproduce the error in the sandbox.");
      agent("commander", "commander", "Incident commander", "done", "Stopped: no fix without a reproduction.");
      const report: Report = {
        title: incident.title,
        severity: "unknown",
        summary: "The error could not be reproduced in a sandbox, so no fix was attempted.",
        impact: "",
        rootCause: "",
        file: "",
        line: null,
        fix: "",
        prevention: "Add a failing request or test case to the report so the error can be replayed.",
        diff: "",
        fixed: false,
        verification: null,
        seconds: Math.round((Date.now() - t0) / 1000),
        modelCalls: calls,
      };
      emit({ t: "report", report });
      emit({ t: "done", fixed: false, seconds: report.seconds });
      return report;
    }
    agent("repro", "repro", "Repro agent", "done", "Reproduced: the same crash happens in the sandbox.");
    const stack = clip(repro.output.replace(/^CRASH\s*/m, ""), 2500);

    // ---- 4. Triage ----
    agent("commander", "commander", "Incident commander", "running", "Triaging and picking suspects.");
    const fromStack = stackFiles(stack, codeFiles).filter((f) => !TEST_FILE.test(f.file));
    let triage: { severity?: string; summary?: string; impact?: string; suspects?: { file: string; why: string }[] } = {};
    try {
      triage = await chatJson(chat, {
        model: "commander",
        maxTokens: 900,
        messages: [
          {
            role: "system",
            content:
              'You are the incident commander for a production error. Pick at most 2 files most likely to hold the root cause (the crash line is often a symptom; think about where the bad value comes from). Reply with JSON: {"severity":"SEV1|SEV2|SEV3","summary":"one plain sentence on what is broken for users","impact":"who is affected","suspects":[{"file":"path from the list","why":"short reason"}]}',
          },
          {
            role: "user",
            content: `Route: ${incident.route ?? "unknown"}\nRequest: ${clip(JSON.stringify(incident.request ?? null), 600)}\n\nStack from the sandbox:\n${stack}\n\nFiles in the app:\n${codeFiles.slice(0, 200).join("\n")}`,
          },
        ],
      });
    } catch (e) {
      log("commander", `Triage model failed, using the stack trace: ${clip((e as Error).message, 120)}`);
    }
    const suspects: { file: string; why: string }[] = [];
    for (const s of triage.suspects ?? []) {
      if (s?.file && codeFiles.includes(s.file) && !TEST_FILE.test(s.file) && !suspects.some((x) => x.file === s.file)) suspects.push({ file: s.file, why: s.why ?? "" });
    }
    for (const f of fromStack) if (suspects.length < 2 && !suspects.some((x) => x.file === f.file)) suspects.push({ file: f.file, why: `In the stack trace at line ${f.line}` });
    suspects.splice(2);
    if (!suspects.length) throw new Error("Couldn't find a source file to investigate in the stack trace");
    const severity = /^SEV[123]$/.test(triage.severity ?? "") ? triage.severity! : "SEV2";
    emit({ t: "triage", severity, summary: triage.summary ?? incident.error.message, suspects });
    log("commander", `${severity}. Sending ${suspects.length} investigator${suspects.length > 1 ? "s" : ""}: ${suspects.map((s) => s.file).join(", ")}`);

    // ---- 5. Investigators in parallel ----
    const contents = new Map<string, string>();
    for (const s of suspects) contents.set(s.file, (await box.read(s.file)) ?? "");
    const findings = (
      await Promise.all(
        suspects.map(async (s, i) => {
          const id = `inv-${i + 1}`;
          agent(id, "investigator", `Investigator ${i + 1}`, "running", s.file);
          try {
            const f = await chatJson<Partial<Finding>>(chat, {
              model: "investigator",
              maxTokens: 900,
              messages: [
                {
                  role: "system",
                  content:
                    'You investigate one file for the root cause of a production crash. Decide if the root cause is in THIS file. The line that throws is not always the cause: find where the bad value comes from. Reply with JSON: {"isRootCause": true|false, "line": number|null, "rootCause": "one or two plain sentences", "fixPlan": "the smallest correct fix, in words", "confidence": 0.0-1.0}',
                },
                {
                  role: "user",
                  content: `Crash:\n${stack}\n\nRequest: ${clip(JSON.stringify(incident.request ?? null), 500)}\n\nWhy you were sent: ${s.why}\n\nFile ${s.file}:\n${numbered(contents.get(s.file) ?? "")}`,
                },
              ],
            });
            const finding: Finding = {
              agent: id,
              file: s.file,
              line: typeof f.line === "number" ? f.line : null,
              isRootCause: Boolean(f.isRootCause),
              rootCause: String(f.rootCause ?? ""),
              fixPlan: String(f.fixPlan ?? ""),
              confidence: Math.max(0, Math.min(1, Number(f.confidence) || 0)),
            };
            emit({ t: "finding", finding });
            agent(id, "investigator", `Investigator ${i + 1}`, "done", finding.isRootCause ? `Root cause here (${Math.round(finding.confidence * 100)}% sure)` : "Not the root cause");
            return finding;
          } catch (e) {
            agent(id, "investigator", `Investigator ${i + 1}`, "failed", clip((e as Error).message, 140));
            return null;
          }
        }),
      )
    ).filter((f): f is Finding => f !== null);
    if (!findings.length) throw new Error("Every investigator failed. The free models may be busy, try again in a minute.");
    findings.sort((a, b) => Number(b.isRootCause) - Number(a.isRootCause) || b.confidence - a.confidence);
    const best = findings[0];
    log("commander", `Root cause: ${best.file}${best.line ? ` line ${best.line}` : ""}`);

    // ---- 6. Fix and verify, up to 2 attempts ----
    let verification: Verification | null = null;
    let diff = "";
    let fixSummary = "";
    let prevention = "";
    let fixFile = best.file;
    let feedback = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      agent("fixer", "fixer", "Fixer", "running", attempt === 1 ? "Writing the smallest fix." : "First fix didn't pass, revising.");
      await box.sh(`git checkout -- . 2>/dev/null; true`);
      for (const s of suspects) contents.set(s.file, (await box.read(s.file)) ?? "");
      let fix: { file?: string; edits?: { search: string; replace: string }[]; summary?: string; prevention?: string };
      try {
        fix = await chatJson(chat, {
          model: "fixer",
          maxTokens: 1500,
          messages: [
            {
              role: "system",
              content:
                'You fix production bugs with the smallest correct change. Keep the existing behavior for valid input and don\'t change tests. Bad input must never crash with a TypeError or RangeError. Reject it with a clear Error message (for example a missing product or an unknown region). Never paper over it with silent defaults like 0, an empty string or a guessed value, because that hides the bug and can charge the wrong amount. Guard every unsafe access on the crashing path, not only the line in the stack. Edits are search/replace blocks: "search" is copied exactly from the file WITHOUT the line-number gutter, matches exactly once, and is 1 to 8 lines. Reply with JSON: {"file":"path","edits":[{"search":"...","replace":"..."}],"summary":"what you changed, one sentence","prevention":"one sentence on how to stop this class of bug"}',
            },
            {
              role: "user",
              content:
                `Crash:\n${stack}\n\nRequest: ${clip(JSON.stringify(incident.request ?? null), 500)}\n\nFindings:\n${findings.map((f) => `- ${f.file}${f.line ? `:${f.line}` : ""} root cause=${f.isRootCause} (${f.confidence}): ${f.rootCause} Fix: ${f.fixPlan}`).join("\n")}\n\n` +
                suspects.map((s) => `File ${s.file}:\n${numbered(contents.get(s.file) ?? "")}`).join("\n\n") +
                feedback,
            },
          ],
        });
      } catch (e) {
        agent("fixer", "fixer", "Fixer", "failed", clip((e as Error).message, 140));
        if (attempt === 2) break;
        continue;
      }
      fixFile = fix.file && suspects.some((s) => s.file === fix.file) ? fix.file : best.file;
      const before = contents.get(fixFile) ?? "";
      const applied = applyEdits(before, Array.isArray(fix.edits) ? fix.edits : []);
      if (!applied.ok) {
        log("fixer", `Patch didn't apply: ${clip(applied.reason, 120)}`);
        feedback = `\n\nYour last patch could not be applied: ${applied.reason}. Copy the search text exactly from the file.`;
        agent("fixer", "fixer", "Fixer", "failed", "Patch didn't apply.");
        continue;
      }
      await box.write(fixFile, applied.content);
      diff = (await box.sh(`git diff -- ${JSON.stringify(fixFile)}`)).output;
      fixSummary = String(fix.summary ?? "");
      prevention = String(fix.prevention ?? "");
      emit({ t: "patch", attempt, file: fixFile, summary: fixSummary, diff });
      agent("fixer", "fixer", "Fixer", "done", fixSummary || "Patch written.");

      agent("verifier", "verifier", "Verifier", "running", "Replaying the failing request on the patched code.");
      const after = await box.sh(`node ${reproPath}`, { timeoutMs: 60_000 });
      const reproFixed = after.exitCode === 0 && !/CRASH/.test(after.output);
      log("verifier", reproFixed ? "The failing request no longer crashes" : "Still crashes");
      let tests: Verification["tests"] = { ran: false, passed: true, baselinePassed: baseline, summary: "No test suite", output: "" };
      if (testScript && reproFixed) {
        const t = await box.sh(`npm test 2>&1 | tail -40; exit \${PIPESTATUS[0]}`, { timeoutMs: 120_000 });
        tests = { ran: true, passed: t.exitCode === 0, baselinePassed: baseline, summary: testsSummary(t.output) || (t.exitCode === 0 ? "passing" : "failing"), output: clip(t.output, 2500) };
        log("verifier", `Existing tests: ${tests.summary}`);
      }
      const noRegression = !tests.ran || tests.passed || baseline === false;
      verification = { attempt, reproFixed, reproOutput: clip(after.output, 1500), tests, ok: reproFixed && noRegression };
      emit({ t: "verify", verification });
      if (verification.ok) {
        agent("verifier", "verifier", "Verifier", "done", "Fix verified.");
        break;
      }
      agent("verifier", "verifier", "Verifier", "failed", reproFixed ? "Fix broke existing tests." : "Request still crashes.");
      feedback = reproFixed
        ? `\n\nYour last patch stopped the crash but broke existing tests:\n${clip(tests.output, 1500)}`
        : `\n\nYour last patch did not stop the crash. Replay output:\n${clip(after.output, 1500)}`;
    }

    const fixed = Boolean(verification?.ok);
    if (!fixed) await box.sh(`git checkout -- . 2>/dev/null; true`);
    const report: Report = {
      title: incident.title,
      severity,
      summary: triage.summary ?? `${incident.error.name}: ${incident.error.message}`,
      impact: triage.impact ?? "",
      rootCause: best.rootCause,
      file: best.file,
      line: best.line,
      fix: fixed ? fixSummary : "",
      prevention,
      diff: fixed ? diff : "",
      fixed,
      verification,
      seconds: Math.round((Date.now() - t0) / 1000),
      modelCalls: calls,
    };
    agent("commander", "commander", "Incident commander", "done", fixed ? "Resolved: fix verified, patch ready." : "Escalated: no verified fix.");
    emit({ t: "report", report });
    emit({ t: "done", fixed, seconds: report.seconds });
    return report;
  } finally {
    await box?.close();
  }
}
