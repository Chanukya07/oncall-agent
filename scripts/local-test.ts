// Runs the full On-Call pipeline on both demo incidents with a local temp-dir box and a
// scripted model, so the sandbox plumbing (repro, patch, verify, diff) is checked without
// spending any model calls. Run: npm test

import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Box, BoxFactory } from "../lib/box.ts";
import type { ChatFn } from "../lib/llm.ts";
import { runOnCall, type OnCallEvent } from "../lib/oncall.ts";

const localBox: BoxFactory = async (source) => {
  if (source.type !== "files") throw new Error("local test only supports files");
  const dir = mkdtempSync(path.join(tmpdir(), "oncall-"));
  for (const [p, c] of Object.entries(source.files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  execFileSync("bash", ["-c", "git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init"], { cwd: dir });
  const box: Box = {
    id: dir,
    sh: (command, opts) =>
      new Promise((resolve) => {
        execFile("bash", ["-c", command], { cwd: dir, timeout: opts?.timeoutMs ?? 60_000 }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? ((err as { code?: number }).code ?? 1) : 0, output: stdout + stderr });
        });
      }),
    read: async (p) => (existsSync(path.join(dir, p)) ? readFileSync(path.join(dir, p), "utf8") : null),
    write: async (p, c) => {
      mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      writeFileSync(path.join(dir, p), c);
    },
    lockNetwork: async () => {},
    close: async () => rmSync(dir, { recursive: true, force: true }),
  };
  return box;
};

// Canned answers per role, keyed by which incident is running.
const SCRIPT: Record<string, Record<string, unknown>> = {
  "removed-product": {
    commander: { severity: "SEV2", summary: "Saved carts with a discontinued product can't check out.", impact: "Customers with old carts", suspects: [{ file: "src/cart.js", why: "crash line" }, { file: "src/catalog.js", why: "lookup returns undefined" }] },
    investigator: { isRootCause: true, line: 7, rootCause: "priceCart assumes every product exists.", fixPlan: "Skip unknown products.", confidence: 0.9 },
    fixer: {
      file: "src/cart.js",
      edits: [
        {
          search: "  const lines = items.map((item) => {\n    const product = getProduct(item.id);",
          replace: "  const known = items.filter((item) => getProduct(item.id));\n  const lines = known.map((item) => {\n    const product = getProduct(item.id);",
        },
      ],
      summary: "Skip items whose product was discontinued.",
      prevention: "Validate cart items against the catalog when a product is removed.",
    },
  },
  "boston-zip": {
    commander: { severity: "SEV2", summary: "Orders to ZIP codes starting with 0 fail.", impact: "New England customers", suspects: [{ file: "src/delivery.js", why: "crash line" }] },
    investigator: { isRootCause: true, line: 4, rootCause: "REGIONS has no entry for ZIP codes starting with 0.", fixPlan: "Add region 0.", confidence: 0.95 },
    fixer: {
      file: "src/delivery.js",
      // First attempt uses a gutter-prefixed search to check gutter stripping.
      edits: [{ search: "  4| const REGIONS = { 1: 2, 2: 2,", replace: "  4| const REGIONS = { 0: 2, 1: 2, 2: 2," }],
      summary: "Add shipping days for ZIP codes starting with 0.",
      prevention: "Default to the longest shipping time for unknown regions.",
    },
  },
};

let current = "";
const fakeChat: ChatFn = async ({ model }) => JSON.stringify(SCRIPT[current][model] ?? {});

let failures = 0;
for (const id of Object.keys(SCRIPT)) {
  current = id;
  const events: OnCallEvent[] = [];
  const report = await runOnCall({ kind: "demo", incidentId: id }, { box: localBox, chat: fakeChat, emit: (e) => events.push(e) });
  const repro = events.find((e) => e.t === "repro");
  const ok = report?.fixed && repro && repro.t === "repro" && repro.reproduced && report.verification?.tests.passed && report.diff.includes("+");
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: reproduced=${repro && repro.t === "repro" && repro.reproduced} fixed=${report?.fixed} tests=${report?.verification?.tests.summary} calls=${report?.modelCalls}`);
  if (!ok) console.log(JSON.stringify(events, null, 1).slice(0, 4000));
  else console.log(report!.diff.split("\n").filter((l) => /^[+-][^+-]/.test(l)).join("\n"));
}
process.exit(failures ? 1 : 0);
