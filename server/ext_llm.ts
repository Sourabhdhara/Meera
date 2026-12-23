/**
 * Optional zero-dependency Groq text LLM client.
 * Used as a free-tier offload for background text tasks (Memory Consolidation,
 * Session Diary, Study Board AI Planner) so Gemini keys stay dedicated to Live Voice, Qwen & Ben.
 * Strictly opt-in: returns null whenever disabled or unconfigured.
 */
import { registerSensitiveValues } from "./safety";

export type ExtLlmProvider = "none" | "groq";

export interface ExtLlmConfig {
  provider: ExtLlmProvider;
  apiKey: string;
  model: string;
}

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const GROQ_DEFAULT_MODEL = "openai/gpt-oss-20b";

export function normalizeExtLlmProvider(raw: any): ExtLlmProvider {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "groq") return "groq";
  return "none";
}

export function getExtLlmDefaultModel(provider: ExtLlmProvider): string {
  return provider === "groq" ? GROQ_DEFAULT_MODEL : "";
}

let cachedExtLlmConfig: ExtLlmConfig = { provider: "none", apiKey: "", model: "" };

export function setCachedExtLlmConfig(cfg: Partial<ExtLlmConfig>): void {
  const provider = normalizeExtLlmProvider(cfg.provider);
  if (provider === "none") {
    cachedExtLlmConfig = { provider: "none", apiKey: "", model: "" };
    return;
  }
  const apiKey = String(cfg.apiKey || "").trim();
  const model = String(cfg.model || "").trim() || getExtLlmDefaultModel(provider);
  if (apiKey) registerSensitiveValues([apiKey]);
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

  const primaryModel = cfg.model || GROQ_DEFAULT_MODEL;
  const fallbackModels = Array.from(new Set([primaryModel, "openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "llama-3.1-8b-instant"]));
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (opts.system && opts.system.trim()) {
    messages.push({ role: "system", content: opts.system.trim() });
  }
  messages.push({ role: "user", content: opts.prompt });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${cfg.apiKey}`
  };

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
      const res = await fetch(GROQ_CHAT_URL, {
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
    const res = await fetch(GROQ_MODELS_URL, {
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
  const candidates = Array.from(
    new Set([cfg.model || GROQ_DEFAULT_MODEL, ...(await discoverGroqChatModels(cfg.apiKey))])
  );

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

function normalizeSchemaTypes(node: any): any {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(normalizeSchemaTypes);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" && typeof v === "string") {
      out[k] = v.toLowerCase();
    } else if (k === "properties" && v && typeof v === "object") {
      const props: Record<string, any> = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = normalizeSchemaTypes(pv);
      out[k] = props;
    } else {
      out[k] = normalizeSchemaTypes(v);
    }
  }
  return out;
}

/**
 * Gemini-compatible tool-calling adapter backed by Groq (used by Ben fallback on RPM/RPD).
 * Converts Gemini contents + functionDeclarations -> OpenAI chat/tools -> Gemini-shaped response.
 */
export async function callExtLlmGeminiCompat(params: {
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
  timeoutMs?: number;
}): Promise<{ res: any; modelUsed: string } | null> {
  const cfg = cachedExtLlmConfig;
  if (!cfg || cfg.provider !== "groq" || !cfg.apiKey) return null;

  const messages: Array<Record<string, any>> = [];
  if (params.systemInstruction && params.systemInstruction.trim()) {
    messages.push({ role: "system", content: params.systemInstruction.trim() });
  }

  for (const item of params.contents || []) {
    const role = item?.role === "model" ? "assistant" : "user";
    const parts: any[] = Array.isArray(item?.parts) ? item.parts : [];
    const textParts: string[] = [];
    const toolCalls: any[] = [];
    const toolResponses: any[] = [];

    for (const p of parts) {
      if (typeof p?.text === "string" && p.text) textParts.push(p.text);
      else if (p?.functionCall) {
        toolCalls.push({
          id: `call_${Math.random().toString(36).slice(2, 10)}`,
          type: "function",
          function: {
            name: String(p.functionCall.name || ""),
            arguments: JSON.stringify(p.functionCall.args || {})
          }
        });
      } else if (p?.functionResponse) {
        toolResponses.push({
          name: String(p.functionResponse.name || "tool"),
          response: p.functionResponse.response
        });
      }
    }

    if (toolResponses.length > 0) {
      const compact = toolResponses
        .map((tr) => `[TOOL_RESULT ${tr.name}]: ${JSON.stringify(tr.response ?? {}).slice(0, 6000)}`)
        .join("\n");
      messages.push({ role: "user", content: compact });
    } else if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: textParts.join("\n") || null,
        tool_calls: toolCalls
      });
    } else if (textParts.length > 0) {
      messages.push({ role, content: textParts.join("\n") });
    }
  }

  const openaiTools = (params.tools || []).map((t: any) => ({
    type: "function",
    function: {
      name: String(t.name || ""),
      description: String(t.description || "").slice(0, 300),
      parameters: normalizeSchemaTypes(t.parameters || { type: "object", properties: {} })
    }
  }));

  const fallbackModels = Array.from(
    new Set(["openai/gpt-oss-120b", cfg.model || GROQ_DEFAULT_MODEL, "openai/gpt-oss-20b"])
  );

  for (const model of fallbackModels) {
    const body: Record<string, any> = {
      model,
      messages,
      temperature: 0.2
    };
    if (openaiTools.length > 0) {
      body.tools = openaiTools;
      body.tool_choice = "auto";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(8000, params.timeoutMs || 35000));
    try {
      const res = await fetch(GROQ_CHAT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        if (res.status === 404 || res.status === 429 || res.status === 413) continue;
        return null;
      }
      const json: any = await res.json();
      const msg = json?.choices?.[0]?.message;
      if (!msg) continue;
      const outText = typeof msg.content === "string" ? msg.content : "";
      const outParts: any[] = [];
      if (outText) outParts.push({ text: outText });
      const functionCalls: Array<{ name: string; args: Record<string, any> }> = [];
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        const fnName = String(tc?.function?.name || "");
        let parsedArgs: Record<string, any> = {};
        try {
          parsedArgs = JSON.parse(String(tc?.function?.arguments || "{}"));
        } catch {
          parsedArgs = {};
        }
        if (fnName) {
          functionCalls.push({ name: fnName, args: parsedArgs });
          outParts.push({ functionCall: { name: fnName, args: parsedArgs } });
        }
      }
      return {
        modelUsed: `groq/${model}`,
        res: {
          text: outText,
          functionCalls,
          candidates: [{ content: { role: "model", parts: outParts } }],
          usageMetadata: json?.usage ? { totalTokenCount: Number(json.usage.total_tokens) || 0 } : undefined
        }
      };
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
