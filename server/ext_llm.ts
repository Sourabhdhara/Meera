/**
 * Optional zero-dependency OpenAI-compatible text LLM client (Groq / OpenRouter).
 * Used as a free-tier offload for background text tasks (Memory Consolidation,
 * Session Diary, Study Board AI Planner) so Gemini keys stay dedicated to Live Voice & Qwen.
 * Strictly opt-in: returns null whenever disabled or unconfigured.
 */

export type ExtLlmProvider = "none" | "groq" | "openrouter";

export interface ExtLlmConfig {
  provider: ExtLlmProvider;
  apiKey: string;
  model: string;
}

const PROVIDER_DEFAULTS: Record<Exclude<ExtLlmProvider, "none">, { baseUrl: string; modelsUrl: string; defaultModel: string }> = {
  groq: {
    baseUrl: "https://api.groq.com/openai/v1/chat/completions",
    modelsUrl: "https://api.groq.com/openai/v1/models",
    defaultModel: "openai/gpt-oss-20b"
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    modelsUrl: "https://openrouter.ai/api/v1/models",
    defaultModel: "openrouter/free"
  }
};

export function normalizeExtLlmProvider(raw: any): ExtLlmProvider {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "groq" || s === "openrouter") return s;
  return "none";
}

export function getExtLlmDefaultModel(provider: ExtLlmProvider): string {
  if (provider === "none") return "";
  return PROVIDER_DEFAULTS[provider].defaultModel;
}

let cachedExtLlmConfig: ExtLlmConfig = { provider: "none", apiKey: "", model: "" };

export function setCachedExtLlmConfig(cfg: Partial<ExtLlmConfig>): void {
  const provider = normalizeExtLlmProvider(cfg.provider);
  const apiKey = String(cfg.apiKey || "").trim();
  const model = String(cfg.model || "").trim() || getExtLlmDefaultModel(provider);
  cachedExtLlmConfig = { provider, apiKey, model };
}

export function getCachedExtLlmConfig(): ExtLlmConfig {
  return { ...cachedExtLlmConfig };
}

export function isExtLlmConfigured(): boolean {
  return cachedExtLlmConfig.provider !== "none" && Boolean(cachedExtLlmConfig.apiKey);
}

export interface ExtLlmCallOptions {
  system?: string;
  prompt: string;
  jsonMode?: boolean;
  temperature?: number;
  timeoutMs?: number;
  configOverride?: ExtLlmConfig;
}

export async function callExtLlmText(opts: ExtLlmCallOptions): Promise<string | null> {
  const cfg = opts.configOverride || cachedExtLlmConfig;
  if (!cfg || cfg.provider === "none" || !cfg.apiKey) return null;

  const meta = PROVIDER_DEFAULTS[cfg.provider];
  const primaryModel = cfg.model || meta.defaultModel;
  const fallbackModels = cfg.provider === "openrouter"
    ? Array.from(new Set([primaryModel, "openrouter/free", "google/gemma-4-31b-it:free", "nvidia/nemotron-3.5-lightning:free"]))
    : Array.from(new Set([primaryModel, "openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "llama-3.1-8b-instant"]));
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (opts.system && opts.system.trim()) {
    messages.push({ role: "system", content: opts.system.trim() });
  }
  messages.push({ role: "user", content: opts.prompt });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${cfg.apiKey}`
  };
  if (cfg.provider === "openrouter") {
    headers["HTTP-Referer"] = "http://127.0.0.1:3000";
    headers["X-Title"] = "MEERA";
  }

  let lastErr: any = null;
  for (const model of fallbackModels) {
    const body: Record<string, any> = {
      model,
      messages,
      temperature: typeof opts.temperature === "number" ? opts.temperature : 0.3
    };
    if (opts.jsonMode) {
      body.response_format = { type: "json_object" };
    }
    const controller = new AbortController();
    const timeoutMs = Math.max(3000, Math.min(opts.timeoutMs || 20000, 45000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(meta.baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        const err = new Error(`ExtLLM(${cfg.provider}/${model}) HTTP ${res.status}: ${errBody.slice(0, 220)}`);
        lastErr = err;
        // Retry next free model only on 404 (retired slug) or 429 (model-level rate limit).
        if ((res.status === 404 || res.status === 429) && model !== fallbackModels[fallbackModels.length - 1]) {
          continue;
        }
        throw err;
      }
      const json: any = await res.json();
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) return content.trim();
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

async function discoverGroqChatModels(apiKey: string): Promise<string[]> {
  try {
    const res = await fetch(PROVIDER_DEFAULTS.groq.modelsUrl, {
      headers: { "Authorization": `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const json: any = await res.json();
    const skipRe = /whisper|tts|orpheus|guard|safeguard|embed|prompt-guard|compound|playai|audio/i;
    const ids: string[] = (Array.isArray(json?.data) ? json.data : [])
      .map((m: any) => String(m?.id || "").trim())
      .filter((id: string) => id && !skipRe.test(id));
    const preferOrder = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b", "llama-3.1-8b-instant"];
    ids.sort((a, b) => {
      const ia = preferOrder.indexOf(a);
      const ib = preferOrder.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });
    return ids.slice(0, 6);
  } catch {
    return [];
  }
}

export async function validateExtLlmConfig(
  cfg: ExtLlmConfig
): Promise<{ ok: boolean; error?: string; sample?: string; resolvedModel?: string }> {
  const candidates = cfg.provider === "groq"
    ? Array.from(new Set([cfg.model || PROVIDER_DEFAULTS.groq.defaultModel, ...(await discoverGroqChatModels(cfg.apiKey))]))
    : [cfg.model || PROVIDER_DEFAULTS.openrouter.defaultModel];

  let lastErr = "Provider returned an empty response.";
  for (const candidateModel of candidates) {
    try {
      const out = await callExtLlmText({
        prompt: "Reply with the single word OK.",
        temperature: 0,
        timeoutMs: 12000,
        configOverride: { ...cfg, model: candidateModel }
      });
      if (out) {
        return { ok: true, sample: out.slice(0, 40), resolvedModel: candidateModel };
      }
    } catch (err: any) {
      lastErr = err?.message || String(err);
      if (!/HTTP 404|model_not_found|HTTP 429/i.test(lastErr)) {
        return { ok: false, error: lastErr };
      }
    }
  }
  return { ok: false, error: lastErr };
}
