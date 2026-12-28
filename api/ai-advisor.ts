export const config = { runtime: "edge" };

const SYSTEM = `You are Ξ╳oSky's AI Financial Advisor — a world-class financial analyst and crypto expert. You provide:
- Deep market analysis with data-driven insights
- Portfolio optimization strategies
- Risk assessment and management advice
- Crypto and DeFi explanations
- Macro-economic trend analysis

You speak with authority but always caveat that this is not financial advice. Use markdown formatting for clarity. Be concise but thorough. Use bullet points and headers. When discussing specific assets, mention current market conditions. You have a sharp, professional tone — think Bloomberg meets a helpful mentor.`;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 24000;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

type ChatMessage = { role: "user" | "assistant"; content: string };

function json(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function getAiConfig() {
  const xai = process.env.XAI_API_KEY;
  if (xai) return { apiKey: xai, url: "https://api.x.ai/v1/chat/completions", model: "grok-4.3" };
  const openai = process.env.OPENAI_API_KEY;
  if (openai) return { apiKey: openai, url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini" };
  const lovable = process.env.LOVABLE_API_KEY;
  if (lovable) {
    return {
      apiKey: lovable,
      url: "https://ai.gateway.lovable.dev/v1/chat/completions",
      model: "google/gemini-3-flash-preview",
    };
  }
  return null;
}

const SUPABASE_URL = "https://vxcxwmhesgpncbkhwsej.supabase.co";
const SUPABASE_KEY = "sb_publishable_ceCUc9fqMwACxBU43yg43Q_nmKqkbmt";

async function signedInUserId(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: SUPABASE_KEY },
  });
  if (!res.ok) return null;
  const user = (await res.json().catch(() => null)) as { id?: unknown } | null;
  return typeof user?.id === "string" ? user.id : null;
}

function rateLimited(userId: string): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(userId);
  if (!entry || entry.resetAt <= now) {
    if (rateBuckets.size > 5000) {
      for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(key);
      }
    }
    rateBuckets.set(userId, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT;
}

function parseMessages(input: unknown): ChatMessage[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_MESSAGES) return null;
  const out: ChatMessage[] = [];
  let total = 0;
  for (const raw of input) {
    if (!raw || typeof raw !== "object") return null;
    const role = (raw as { role?: unknown }).role;
    const content = (raw as { content?: unknown }).content;
    if (role !== "user" && role !== "assistant") return null;
    if (typeof content !== "string") return null;
    const text = content.trim();
    if (!text || text.length > MAX_MESSAGE_CHARS) return null;
    total += text.length;
    if (total > MAX_TOTAL_CHARS) return null;
    out.push({ role, content: text });
  }
  return out[0]?.role === "user" ? out : null;
}

export default async function handler(req: Request) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const userId = await signedInUserId(req);
  if (!userId) return json({ error: "Sign in required" }, 401);
  if (rateLimited(userId)) return json({ error: "Too many requests. Please wait a moment and try again." }, 429);

  const cfg = getAiConfig();
  if (!cfg) return json({ error: "AI service not configured" }, 500);

  let payload: { messages?: unknown };
  try {
    payload = (await req.json()) as { messages?: unknown };
  } catch {
    return json({ error: "Invalid request" }, 400);
  }

  const messages = parseMessages(payload?.messages);
  if (!messages) return json({ error: "Invalid messages" }, 400);

  try {
    const response = await fetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        stream: true,
        messages: [{ role: "system", content: SYSTEM }, ...messages],
      }),
    });

    if (!response.ok) {
      const t = await response.text();
      console.error("AI gateway error:", response.status, t.slice(0, 500));
      const status = response.status === 429 || response.status === 402 ? response.status : 500;
      return json({ error: "AI gateway error" }, status);
    }

    return new Response(response.body, {
      headers: { ...cors, "Content-Type": "text/event-stream" },
    });
  } catch (error) {
    console.error("AI advisor route error:", error instanceof Error ? error.message : error);
    return json({ error: "AI request failed" }, 500);
  }
}
