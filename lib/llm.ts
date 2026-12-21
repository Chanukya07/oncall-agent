// LLM client for OpenAI-compatible chat APIs. Uses OpenRouter when OPENROUTER_API_KEY is set,
// otherwise Groq. JSON output, a fallback chain of free models, and a strict request budget.

export type Msg = { role: "system" | "user" | "assistant"; content: string };

export type ChatFn = (opts: {
  model: string;
  messages: Msg[];
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
}) => Promise<string>;

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Free models only, so a run never spends money. First that answers wins.
const DEFAULT_FREE_CHAIN = "nvidia/nemotron-3.5-super-vl:free,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free,nvidia/nemotron-3.5-lightning:free,recursive/flint-v1.1:free,z-ai/glm-5.3:free,openrouter/free";

export function provider(): "openrouter" | "groq" | null {
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  if (process.env.GROQ_API_KEY) return "groq";
  return null;
}

export function hasKey() {
  return provider() !== null;
}

/** Model that answered the most recent call (for the self-check). */
export let lastModel = "";

function freeChain(): string[] {
  return (process.env.OPENROUTER_MODELS || DEFAULT_FREE_CHAIN).split(",").map((s) => s.trim()).filter(Boolean);
}

type Attempt = { url: string; key: string; model: string; extra: "groq" | "openrouter" };

// ---- Request budget ----
// Free models allow a small number of requests a day, so every HTTP request counts.
// Rules: one pass over the chain, no blind retries, at most MAX_TRIES requests per
// chat call, busy models rest for a minute, and once the daily cap is hit we stop
// sending anything until midnight UTC.
const MAX_TRIES = Number(process.env.LLM_MAX_TRIES) || 3;
const DAILY_MAX = Number(process.env.LLM_DAILY_MAX) || 45; // per server instance, best effort
const restUntil = new Map<string, number>(); // model -> time it may be tried again
let preferred = ""; // last model that answered; tried first next time
let capUntil = 0; // daily cap hit: send nothing until then
let day = "";
let sentToday = 0;

function nextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function countRequest() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; sentToday = 0; }
  sentToday++;
}

/** Requests this server instance has sent today (for the self-check). */
export function requestsToday() {
  return new Date().toISOString().slice(0, 10) === day ? sentToday : 0;
}

const CAP_MSG = "The free model limit for today is used up. Try again tomorrow.";

async function callOnce(a: Attempt, opts: Parameters<ChatFn>[0], budget: { left: number }): Promise<{ ok: true; text: string } | { ok: false; status: number; body: string }> {
  let reasoning = a.model.includes("gpt-oss");
  let json = Boolean(opts.json);
  // Loops only to drop a parameter the model rejected; each loop is one request from the budget.
  while (budget.left > 0) {
    budget.left--;
    countRequest();
    const body: Record<string, unknown> = {
      model: a.model,
      messages: opts.messages,
      temperature: opts.temperature ?? 0.2,
    };
    if (a.extra === "groq") body.max_completion_tokens = opts.maxTokens ?? 1500;
    else body.max_tokens = opts.maxTokens ?? 1500;
    if (json) body.response_format = { type: "json_object" };
    if (reasoning) {
      if (a.extra === "groq") body.reasoning_effort = "low";
      else body.reasoning = { effort: "low", exclude: true };
    }
    const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${a.key}` };
    if (a.extra === "openrouter") headers["x-title"] = "On-Call Agent";
    let res: Response;
    try {
      res = await fetch(a.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    } catch (e) {
      return { ok: false, status: 0, body: (e as Error).message };
    }
    if (res.status === 400 || res.status === 404) {
      const text = await res.text();
      if (reasoning && /reasoning/i.test(text)) { reasoning = false; continue; }
      if (json && /response_format|json|parameters/i.test(text)) { json = false; continue; }
      return { ok: false, status: res.status, body: text };
    }
    if (!res.ok) return { ok: false, status: res.status, body: await res.text() };
    const data = (await res.json()) as { model?: string; error?: { message?: string; code?: number }; choices?: { message?: { content?: string } }[] };
    if (data.error) return { ok: false, status: data.error.code ?? 502, body: data.error.message ?? "error" };
    const text = data.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) return { ok: false, status: 502, body: "empty reply" };
    lastModel = data.model || a.model;
    return { ok: true, text };
  }
  return { ok: false, status: 0, body: "request budget used" };
}

function shortError(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string; metadata?: { raw?: string } } };
    const m = j.error?.metadata?.raw || j.error?.message;
    if (m) return m.slice(0, 120);
  } catch {}
  return body.slice(0, 120);
}

export const groqChat: ChatFn = async (opts) => {
  const p = provider();
  if (!p) throw new Error("No model key is set on this deployment");
  const now = Date.now();
  if (now < capUntil) throw new Error(CAP_MSG);
  if (requestsToday() >= DAILY_MAX) throw new Error(CAP_MSG);
  let attempts: Attempt[] =
    p === "openrouter"
      ? freeChain().map((model) => ({ url: OPENROUTER_URL, key: process.env.OPENROUTER_API_KEY!, model, extra: "openrouter" as const }))
      : [{ url: GROQ_URL, key: process.env.GROQ_API_KEY!, model: opts.model, extra: "groq" as const }];
  // Last model that worked goes first; resting models go last.
  attempts = [...attempts].sort((x, y) => Number(y.model === preferred) - Number(x.model === preferred));
  const ready = attempts.filter((a) => (restUntil.get(a.model) ?? 0) <= now);
  const resting = attempts.filter((a) => (restUntil.get(a.model) ?? 0) > now);
  const order = ready.length ? ready : resting.slice(0, 1);
  const budget = { left: MAX_TRIES };
  const errors: string[] = [];
  for (const a of order) {
    if (budget.left <= 0) break;
    const r = await callOnce(a, opts, budget);
    if (r.ok) { preferred = a.model; return r.text; }
    errors.push(`${a.model}: ${r.status} ${shortError(r.body)}`);
    if (/per-day|per day|free-models-per/i.test(r.body)) { capUntil = nextUtcMidnight(); throw new Error(CAP_MSG); }
    if (r.status === 401 || r.status === 402 || r.status === 403) throw new Error("The model key was refused. It may be wrong, revoked or out of credit.");
    // Busy or flaky: rest a minute. Gone or broken for us: rest an hour.
    restUntil.set(a.model, Date.now() + (r.status === 429 || r.status >= 500 || r.status === 0 ? 60_000 : 3_600_000));
    if (preferred === a.model) preferred = "";
  }
  throw new Error(`The free models are busy right now. Try again in a minute. (${errors.join(" | ").slice(0, 600)})`);
};

/** Parse a JSON object from model output, tolerating code fences or stray text. */
export function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1)) as T;
    throw new Error("Model did not return JSON");
  }
}

export async function chatJson<T>(chat: ChatFn, opts: Parameters<ChatFn>[0]): Promise<T> {
  const out = await chat({ ...opts, json: true });
  try {
    return parseJson<T>(out);
  } catch {
    // one repair attempt
    const again = await chat({
      ...opts,
      json: true,
      messages: [...opts.messages, { role: "assistant", content: out.slice(0, 2000) }, { role: "user", content: "That was not valid JSON. Reply with only the JSON object." }],
    });
    return parseJson<T>(again);
  }
}

export const MODELS = {
  lead: process.env.LEAD_MODEL || "openai/gpt-oss-120b",
  tester: (process.env.TESTER_MODELS || "openai/gpt-oss-20b,openai/gpt-oss-120b").split(",").map((s) => s.trim()).filter(Boolean),
  checker: process.env.CHECKER_MODEL || "openai/gpt-oss-120b",
};

/** Tiny live check of the model key. Guarded by CHECK_CODE so strangers can't spend the free budget. */
export async function selfCheck(code: string | null) {
  if (!process.env.CHECK_CODE || code !== process.env.CHECK_CODE) return null;
  const t0 = Date.now();
  try {
    const text = await groqChat({
      model: "openai/gpt-oss-20b",
      messages: [{ role: "user", content: 'Reply with only this JSON: {"ok": true}' }],
      json: true,
      maxTokens: 300,
    });
    return { ok: true, provider: provider(), model: lastModel, ms: Date.now() - t0, reply: text.slice(0, 80), requestsToday: requestsToday(), account: await accountInfo() };
  } catch (e) {
    return { ok: false, provider: provider(), ms: Date.now() - t0, error: (e as Error).message.slice(0, 1500), account: await accountInfo() };
  }
}

/** Key status from OpenRouter (credit and free-tier flags only, never the key itself). */
async function accountInfo() {
  if (provider() !== "openrouter") return null;
  try {
    const r = await fetch("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` }, signal: AbortSignal.timeout(10_000) });
    const j = (await r.json()) as { data?: Record<string, unknown> };
    const d = j.data ?? {};
    return { status: r.status, is_free_tier: d.is_free_tier, limit: d.limit, limit_remaining: d.limit_remaining, usage: d.usage, usage_daily: d.usage_daily, rate_limit: d.rate_limit };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
