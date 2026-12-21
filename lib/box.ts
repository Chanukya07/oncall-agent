// A "box" is an isolated place to run an app's code. In production it is a Vercel Sandbox
// (Firecracker microVM). The local test uses a temp-dir box with the same interface.

export type RunResult = { exitCode: number; output: string };

export interface Box {
  id: string;
  /** Run a shell command in the app directory. Output is stdout+stderr, truncated. */
  sh(command: string, opts?: { timeoutMs?: number }): Promise<RunResult>;
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  /** Block all outbound network, so code under test can't phone home. */
  lockNetwork(): Promise<void>;
  close(): Promise<void>;
}

export type BoxSource = { type: "git"; url: string } | { type: "files"; files: Record<string, string> };
export type BoxFactory = (source: BoxSource, label: string) => Promise<Box>;

export function clip(s: string, n: number) {
  return s.length <= n ? s : s.slice(0, n / 2) + `\n…[${s.length - n} chars cut]…\n` + s.slice(-n / 2);
}

export const vercelBox: BoxFactory = async (source, label) => {
  const { Sandbox } = await import("@vercel/sandbox");
  const sandbox = await Sandbox.create({
    ...(source.type === "git" ? { source: { type: "git" as const, url: source.url, depth: 1 } } : {}),
    resources: { vcpus: 1 },
    timeout: 8 * 60 * 1000,
    persistent: false,
    tags: { app: "oncall-agent", agent: label.slice(0, 40) },
  });
  let dir = sandbox.cwd;
  const run = async (command: string, cwd: string, timeoutMs = 90_000, max = 12_000): Promise<RunResult> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const done = await sandbox.runCommand({ cmd: "bash", args: ["-lc", command], cwd, signal: ctrl.signal });
      const output = await done.output("both");
      return { exitCode: done.exitCode, output: clip(output, max) };
    } catch (e) {
      if (ctrl.signal.aborted) return { exitCode: 124, output: "Command timed out" };
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
  if (source.type === "git") {
    // The repo is cloned into a folder under the working directory, so find it once.
    const find = await run('if [ -d .git ]; then pwd; else g=$(ls -d */.git 2>/dev/null | head -1); if [ -n "$g" ]; then cd "${g%/.git}" && pwd; else pwd; fi; fi', sandbox.cwd);
    dir = find.output.trim().split("\n").pop() || sandbox.cwd;
  } else {
    dir = `${sandbox.cwd}/app`;
    await sandbox.writeFiles(Object.entries(source.files).map(([p, c]) => ({ path: `${dir}/${p}`, content: Buffer.from(c) })));
    await run("git init -q && git add -A && git -c user.name=shop -c user.email=shop@example.com commit -qm deployed", dir);
  }
  return {
    id: sandbox.name,
    sh: (command, opts) => run(command, dir, opts?.timeoutMs),
    async read(path) {
      const r = await run(`f='${path.replace(/'/g, `'\\''`)}'; [ -f "$f" ] && [ $(wc -c < "$f") -le 150000 ] && cat -- "$f"`, dir, 20_000, 200_000);
      return r.exitCode === 0 ? r.output : null;
    },
    async write(path, content) {
      await sandbox.writeFiles([{ path: path.startsWith("/") ? path : `${dir}/${path}`, content: Buffer.from(content) }]);
    },
    async lockNetwork() {
      await sandbox.updateNetworkPolicy("deny-all");
    },
    async close() {
      try {
        await sandbox.delete({ deleteOrphanSnapshots: true });
      } catch {
        try {
          await sandbox.stop();
        } catch {}
      }
    },
  };
};
