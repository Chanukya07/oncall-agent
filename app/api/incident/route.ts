import { vercelBox } from "@/lib/box.ts";
import { groqChat, hasKey, selfCheck } from "@/lib/llm.ts";
import { DEMO_INCIDENTS } from "@/lib/incidents.ts";
import { parseRepoUrl, runOnCall, type OnCallEvent, type OnCallInput } from "@/lib/oncall.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

const MAX_REPO_KB = 30_000;

export async function GET(req: Request) {
  const check = await selfCheck(new URL(req.url).searchParams.get("check"));
  if (check) return Response.json(check);
  return Response.json({ live: hasKey() && invites().length > 0 });
}

// Live runs open through share links (/?invite=TOKEN). Tokens live in INVITE_TOKENS, comma-separated.
function invites() {
  return (process.env.INVITE_TOKENS ?? "").split(",").map((t) => t.trim()).filter((t) => t.length >= 12);
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { invite?: string; demo?: string; repo?: string; error?: string; hint?: string };
  if (!hasKey() || invites().length === 0) {
    return Response.json({ error: "Live runs are off on this deployment. Saved runs still replay." }, { status: 503 });
  }
  if (!body.invite || !invites().includes(body.invite)) {
    return Response.json({ error: "Live runs open from a share link. Saved runs are open to everyone." }, { status: 401 });
  }

  let input: OnCallInput;
  if (body.demo) {
    if (!DEMO_INCIDENTS.some((d) => d.id === body.demo)) return Response.json({ error: "Unknown demo incident." }, { status: 400 });
    input = { kind: "demo", incidentId: body.demo };
  } else {
    const parsed = parseRepoUrl(body.repo ?? "");
    if (!parsed) return Response.json({ error: "Paste a public GitHub repo link, like https://github.com/owner/name" }, { status: 400 });
    const errorText = (body.error ?? "").trim();
    if (errorText.length < 10) return Response.json({ error: "Paste the error and stack trace from your logs." }, { status: 400 });
    const meta = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.name}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "oncall-agent-demo" },
    });
    if (meta.status === 404) return Response.json({ error: "That repo isn't public or doesn't exist." }, { status: 400 });
    if (meta.ok) {
      const info = (await meta.json()) as { private?: boolean; size?: number };
      if (info.private) return Response.json({ error: "Only public repos can be used." }, { status: 400 });
      if ((info.size ?? 0) > MAX_REPO_KB) return Response.json({ error: "That repo is too big for the free sandbox budget. Try one under 30 MB." }, { status: 400 });
    }
    input = { kind: "repo", repoUrl: parsed.url, errorText: errorText.slice(0, 6000), hint: (body.hint ?? "").slice(0, 1000) };
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: OnCallEvent) => controller.enqueue(encoder.encode(JSON.stringify({ ...e, at: Date.now() }) + "\n"));
      const ping = setInterval(() => controller.enqueue(encoder.encode("\n")), 15_000);
      try {
        await runOnCall(input, { box: vercelBox, chat: groqChat, emit });
      } catch (e) {
        emit({ t: "error", message: (e as Error).message });
      } finally {
        clearInterval(ping);
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
