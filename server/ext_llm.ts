/**
 * Optional zero-dependency external LLM clients:
 * 1) Groq (`ext_llm`): fast free text offload for Memory Consolidation, Session Diary & Study Board Planner (+ Ben fallback).
 * 2) NVIDIA NIM Nemotron (`ben_llm`): dedicated free 40 RPM brain strictly for Ben Engineer (Slot 3).
 * Both are opt-in and keep Gemini keys dedicated to Live Voice & Qwen.
 */
import { registerSensitiveValues } from "./safety";

export type ExtLlmProvider = "none" | "groq";
export type BenLlmProvider = "none" | "nvidia";

export interface ExtLlmConfig {
  provider: ExtLlmProvider;
  apiKey: string;
  model: string;
}

export interface BenLlmConfig {
  provider: BenLlmProvider;
  apiKey: string;
  model: string;
  primary: boolean;
}

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const GROQ_DEFAULT_MODEL = "qwen/qwen3.8-27b";
const GROQ_FALLBACK_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const GROQ_FAST_WA_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"];

const modelCooldownUntil = new Map<string, number>();
let nvidiaVisionCooldownUntil = 0;
let nvidiaVisionCooldownReason = "";

function isModelCoolingDown(key: string): boolean {
  const until = modelCooldownUntil.get(key) || 0;
  if (until && Date.now() < until) return true;
  if (until) modelCooldownUntil.delete(key);
  return false;
}

function markModelCooldown(key: string, res: Response, errBody: string): void {
  const remReq = res.headers.get("x-ratelimit-remaining-requests");
  const isDailyExhausted = remReq === "0" || /per day|tokens per day|requests per day/i.test(errBody);
  const retryAfterSec = Number(res.headers.get("retry-after") || "0");
  const ttlMs = isDailyExhausted
    ? 5 * 60 * 1000
    : retryAfterSec > 0
      ? Math.min(retryAfterSec * 1000, 120_000)
      : 60_000;
  modelCooldownUntil.set(key, Date.now() + ttlMs);
}

const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_MODELS_URL = "https://integrate.api.nvidia.com/v1/models";
const NVIDIA_DEFAULT_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const NVIDIA_FALLBACK_MODELS = [
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-bolt-e4b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
];

export function normalizeExtLlmProvider(raw: any): ExtLlmProvider {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "groq") return "groq";
  return "none";
}

export function normalizeBenLlmProvider(raw: any): BenLlmProvider {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "nvidia" || s === "nim" || s === "nemotron") return "nvidia";
  return "none";
}

export function getExtLlmDefaultModel(provider: ExtLlmProvider): string {
  return provider === "groq" ? GROQ_DEFAULT_MODEL : "";
}

export function getBenLlmDefaultModel(provider: BenLlmProvider): string {
  return provider === "nvidia" ? NVIDIA_DEFAULT_MODEL : "";
}

let cachedExtLlmConfig: ExtLlmConfig = { provider: "none", apiKey: "", model: "" };
let cachedBenLlmConfig: BenLlmConfig = { provider: "none", apiKey: "", model: "", primary: true };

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

export function setCachedBenLlmConfig(cfg: Partial<BenLlmConfig>): void {
  const provider = normalizeBenLlmProvider(cfg.provider);
  if (provider === "none") {
    cachedBenLlmConfig = { provider: "none", apiKey: "", model: "", primary: true };
    return;
  }
  const apiKey = String(cfg.apiKey || "").trim();
  const model = String(cfg.model || "").trim() || getBenLlmDefaultModel(provider);
  const primary = cfg.primary !== undefined ? Boolean(cfg.primary) : true;
  if (apiKey) registerSensitiveValues([apiKey]);
  cachedBenLlmConfig = { provider, apiKey, model, primary };
}

export function getCachedBenLlmConfig(): BenLlmConfig {
  return { ...cachedBenLlmConfig };
}

export function isBenLlmConfigured(): boolean {
  return cachedBenLlmConfig.provider !== "none" && Boolean(cachedBenLlmConfig.apiKey);
}

export function isBenLlmPrimary(): boolean {
  return isBenLlmConfigured() && cachedBenLlmConfig.primary;
}

export interface ExtLlmCallOptions {
  system?: string;
  prompt: string;
  jsonMode?: boolean;
  temperature?: number;
  timeoutMs?: number;
  configOverride?: ExtLlmConfig;
}

async function callOpenAiText(opts: {
  chatUrl: string;
  apiKey: string;
  models: string[];
  providerLabel: string;
  system?: string;
  prompt: string;
  jsonMode?: boolean;
  temperature?: number;
  timeoutMs?: number;
  extraBody?: Record<string, any>;
}): Promise<string | null> {
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (opts.system && opts.system.trim()) {
    messages.push({ role: "system", content: opts.system.trim() });
  }
  messages.push({ role: "user", content: opts.prompt });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${opts.apiKey}`
  };

  let lastErr: any = null;
  for (const model of opts.models) {
    const cdKey = `${opts.providerLabel}:${model}`;
    if (opts.models.length > 1 && isModelCoolingDown(cdKey)) continue;
    const body: Record<string, any> = {
      model,
      messages,
      temperature: typeof opts.temperature === "number" ? opts.temperature : 0.3,
      ...(opts.extraBody || {})
    };
    if (opts.jsonMode) {
      body.response_format = { type: "json_object" };
    }
    const controller = new AbortController();
    const timeoutMs = Math.max(3000, Math.min(opts.timeoutMs || 25000, 45000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res = await fetch(opts.chatUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok && res.status === 400 && opts.jsonMode) {
        delete body.response_format;
        res = await fetch(opts.chatUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal
        });
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        if (res.status === 429) markModelCooldown(cdKey, res, errBody);
        const err = new Error(`${opts.providerLabel}(${model}) HTTP ${res.status}: ${errBody.slice(0, 220)}`);
        lastErr = err;
        if ((res.status === 404 || res.status === 410 || res.status === 429) && model !== opts.models[opts.models.length - 1]) {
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

export async function callExtLlmText(opts: ExtLlmCallOptions): Promise<string | null> {
  const cfg = opts.configOverride || cachedExtLlmConfig;
  if (!cfg || cfg.provider !== "groq" || !cfg.apiKey) return null;
  const primaryModel = cfg.model || GROQ_DEFAULT_MODEL;
  const models = Array.from(new Set([primaryModel, ...GROQ_FALLBACK_MODELS]));
  return callOpenAiText({
    chatUrl: GROQ_CHAT_URL,
    apiKey: cfg.apiKey,
    models,
    providerLabel: "ExtLLM(groq)",
    system: opts.system,
    prompt: opts.prompt,
    jsonMode: opts.jsonMode,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs
  });
}

async function discoverChatModels(modelsUrl: string, apiKey: string, preferOrder: string[], filterRe?: RegExp): Promise<string[]> {
  try {
    const res = await fetch(modelsUrl, {
      headers: { "Authorization": `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const json: any = await res.json();
    const skipRe = /whisper|tts|orpheus|guard|safety-guard|safeguard|embed|prompt-guard|compound|playai|audio|rerank|reward|decision-8b|parse|ocr|vision-only|kosmos|deplot|paligemma/i;
    let ids: string[] = (Array.isArray(json?.data) ? json.data : [])
      .map((m: any) => String(m?.id || "").trim())
      .filter((id: string) => id && !skipRe.test(id));
    if (filterRe) {
      const matched = ids.filter((id) => filterRe.test(id));
      if (matched.length > 0) ids = matched;
    }
    ids.sort((a, b) => {
      const ia = preferOrder.indexOf(a);
      const ib = preferOrder.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });
    return ids.slice(0, 8);
  } catch {
    return [];
  }
}

export async function validateExtLlmConfig(
  cfg: ExtLlmConfig
): Promise<{ ok: boolean; error?: string; sample?: string; resolvedModel?: string }> {
  const candidates = Array.from(
    new Set([cfg.model || GROQ_DEFAULT_MODEL, ...(await discoverChatModels(GROQ_MODELS_URL, cfg.apiKey, GROQ_FALLBACK_MODELS))])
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
      if (!/HTTP 404|HTTP 410|model_not_found|end of life|not found|HTTP 429/i.test(lastErr)) {
        return { ok: false, error: lastErr };
      }
    }
  }
  return { ok: false, error: lastErr };
}

export async function validateBenLlmConfig(
  cfg: BenLlmConfig
): Promise<{ ok: boolean; error?: string; sample?: string; resolvedModel?: string }> {
  const discovered = await discoverChatModels(NVIDIA_MODELS_URL, cfg.apiKey, NVIDIA_FALLBACK_MODELS, /nemotron/i);
  const candidates = Array.from(
    new Set([cfg.model || NVIDIA_DEFAULT_MODEL, ...discovered, ...NVIDIA_FALLBACK_MODELS].filter(Boolean))
  );

  let lastErr = "NVIDIA NIM returned an empty response.";
  for (const candidateModel of candidates) {
    try {
      const out = await callOpenAiText({
        chatUrl: NVIDIA_CHAT_URL,
        apiKey: cfg.apiKey,
        models: [candidateModel],
        providerLabel: "BenLLM(nvidia)",
        prompt: "Reply with the single word OK.",
        temperature: 0,
        timeoutMs: 15000
      });
      if (out) {
        return { ok: true, sample: out.slice(0, 40), resolvedModel: candidateModel };
      }
    } catch (err: any) {
      lastErr = err?.message || String(err);
      if (!/HTTP 404|HTTP 410|model_not_found|end of life|not found|HTTP 429/i.test(lastErr)) {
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

async function callOpenAiGeminiCompat(params: {
  chatUrl: string;
  apiKey: string;
  providerPrefix: string;
  models: string[];
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
  timeoutMs?: number;
  onError?: (msg: string) => void;
}): Promise<{ res: any; modelUsed: string } | null> {
  const messages: Array<Record<string, any>> = [];
  if (params.systemInstruction && params.systemInstruction.trim()) {
    messages.push({ role: "system", content: params.systemInstruction.trim() });
  }

  const pendingCallIdsByName = new Map<string, string[]>();
  for (const item of params.contents || []) {
    const role = item?.role === "model" ? "assistant" : "user";
    const parts: any[] = Array.isArray(item?.parts) ? item.parts : [];
    const textParts: string[] = [];
    const toolCalls: any[] = [];
    const toolResponses: any[] = [];

    for (const p of parts) {
      if (typeof p?.text === "string" && p.text) textParts.push(p.text);
      else if (p?.functionCall) {
        const name = String(p.functionCall.name || "");
        const id = `call_${Math.random().toString(36).slice(2, 10)}`;
        const q = pendingCallIdsByName.get(name) || [];
        q.push(id);
        pendingCallIdsByName.set(name, q);
        toolCalls.push({
          id,
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(p.functionCall.args || {})
          }
        });
      } else if (p?.functionResponse) {
        const name = String(p.functionResponse.name || "tool");
        const q = pendingCallIdsByName.get(name);
        const callId = q && q.length > 0 ? q.shift()! : "";
        toolResponses.push({
          callId,
          name,
          response: p.functionResponse.response
        });
      }
    }

    if (toolResponses.length > 0) {
      for (const tr of toolResponses) {
        if (tr.callId) {
          messages.push({
            role: "tool",
            tool_call_id: tr.callId,
            content: JSON.stringify(tr.response ?? {}).slice(0, 6000)
          });
        } else {
          messages.push({
            role: "user",
            content: `[TOOL_RESULT ${tr.name}]: ${JSON.stringify(tr.response ?? {}).slice(0, 6000)}`
          });
        }
      }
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

  const errs: string[] = [];
  for (const model of params.models) {
    const cdKey = `${params.providerPrefix}:${model}`;
    if (isModelCoolingDown(cdKey)) {
      errs.push(`${model}=cooldown`);
      continue;
    }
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
    const timer = setTimeout(() => controller.abort(), Math.max(8000, params.timeoutMs || 45000));
    try {
      const res = await fetch(params.chatUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${params.apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        if (res.status === 429) markModelCooldown(cdKey, res, errBody);
        errs.push(`${model}=HTTP ${res.status}: ${errBody.slice(0, 120).replace(/\s+/g, " ")}`);
        if (res.status === 404 || res.status === 410 || res.status === 429 || res.status === 413 || res.status === 400) continue;
        break;
      }
      const json: any = await res.json();
      const msg = json?.choices?.[0]?.message;
      if (!msg) {
        errs.push(`${model}=empty_message`);
        continue;
      }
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
      const label = params.providerPrefix === "nvidia" && model.startsWith("nvidia/") ? model : `${params.providerPrefix}/${model}`;
      return {
        modelUsed: label,
        res: {
          text: outText,
          functionCalls,
          candidates: [{ content: { role: "model", parts: outParts } }],
          usageMetadata: json?.usage ? { totalTokenCount: Number(json.usage.total_tokens) || 0 } : undefined
        }
      };
    } catch (e: any) {
      errs.push(`${model}=${e?.message || e}`);
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  if (errs.length > 0 && params.onError) {
    params.onError(errs.join(" | ").slice(0, 320));
  }
  return null;
}

/**
 * Gemini-compatible tool-calling adapter backed by Groq (Qwen primary + fast fallback).
 */
export async function callExtLlmGeminiCompat(params: {
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
  timeoutMs?: number;
  onError?: (msg: string) => void;
}): Promise<{ res: any; modelUsed: string } | null> {
  const cfg = cachedExtLlmConfig;
  if (!cfg || cfg.provider !== "groq" || !cfg.apiKey) return null;
  const preferred = cfg.model && cfg.model !== "llama-3.1-8b-instant" ? cfg.model : GROQ_DEFAULT_MODEL;
  const models = Array.from(new Set([...GROQ_FAST_WA_MODELS, preferred])).filter((m) => m !== "openai/gpt-oss-120b");
  return callOpenAiGeminiCompat({
    chatUrl: GROQ_CHAT_URL,
    apiKey: cfg.apiKey,
    providerPrefix: "groq",
    models,
    contents: params.contents,
    systemInstruction: params.systemInstruction,
    tools: params.tools,
    timeoutMs: params.timeoutMs,
    onError: params.onError
  });
}

/**
 * Vision-Language call backed by NVIDIA NIM Nemotron VL (single key, zero Gemini quota).
 * Fail-fast circuit breaker skips 60s when NVIDIA's content safety screening returns 503.
 */
export async function callBenNvidiaVision(opts: {
  prompt: string;
  imgBuf: Buffer;
  mimeType: string;
  timeoutMs?: number;
}): Promise<string | null> {
  const cfg = cachedBenLlmConfig;
  if (!cfg || cfg.provider !== "nvidia" || !cfg.apiKey) return null;
  if (Date.now() < nvidiaVisionCooldownUntil) {
    throw new Error(`NVIDIA_VL_COOLDOWN: ${nvidiaVisionCooldownReason || "temporarily unavailable"}`);
  }
  const vlModel = cfg.model && /super-vl|vl-/i.test(cfg.model) ? cfg.model : NVIDIA_DEFAULT_MODEL;
  const dataUri = `data:${opts.mimeType || "image/jpeg"};base64,${opts.imgBuf.toString("base64")}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(4000, Math.min(opts.timeoutMs || 10000, 12000)));
  try {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: vlModel,
        temperature: 0.1,
        max_tokens: 700,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: opts.prompt },
              { type: "image_url", image_url: { url: dataUri } }
            ]
          }
        ]
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const msg = `BenVision(${vlModel}) HTTP ${res.status}: ${errBody.slice(0, 180).replace(/\s+/g, " ")}`;
      if (res.status === 503 || res.status === 429 || /content safety screening/i.test(errBody)) {
        nvidiaVisionCooldownUntil = Date.now() + 60_000;
        nvidiaVisionCooldownReason = msg;
      }
      throw new Error(msg);
    }
    nvidiaVisionCooldownUntil = 0;
    nvidiaVisionCooldownReason = "";
    const json: any = await res.json();
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gemini-compatible tool-calling adapter backed by NVIDIA NIM Nemotron (dedicated exclusively to Ben Engineer).
 */
export async function callBenNvidiaCompat(params: {
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
  timeoutMs?: number;
}): Promise<{ res: any; modelUsed: string } | null> {
  const cfg = cachedBenLlmConfig;
  if (!cfg || cfg.provider !== "nvidia" || !cfg.apiKey) return null;
  const models = Array.from(new Set([cfg.model || NVIDIA_DEFAULT_MODEL, ...NVIDIA_FALLBACK_MODELS].filter(Boolean)));
  return callOpenAiGeminiCompat({
    chatUrl: NVIDIA_CHAT_URL,
    apiKey: cfg.apiKey,
    providerPrefix: "nvidia",
    models,
    contents: params.contents,
    systemInstruction: params.systemInstruction,
    tools: params.tools,
    timeoutMs: params.timeoutMs || 70000
  });
}

const NVIDIA_QWEN_FALLBACK_MODELS = [
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b"
];

/**
 * Fast NVIDIA NIM text/tool-calling fallback for Brain 2 (Qwen) when Groq hits RPM/RPD limits.
 * Verified live: qwen/qwen4-35b-a3b (~1.3s), nemotron-3.5-super-vl-120b-a12b (~1.8s).
 */
export async function callQwenNvidiaFallbackCompat(params: {
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
  timeoutMs?: number;
  onError?: (msg: string) => void;
}): Promise<{ res: any; modelUsed: string } | null> {
  const cfg = cachedBenLlmConfig;
  if (!cfg || cfg.provider !== "nvidia" || !cfg.apiKey) return null;
  return callOpenAiGeminiCompat({
    chatUrl: NVIDIA_CHAT_URL,
    apiKey: cfg.apiKey,
    providerPrefix: "nvidia",
    models: NVIDIA_QWEN_FALLBACK_MODELS,
    contents: params.contents,
    systemInstruction: params.systemInstruction,
    tools: params.tools,
    timeoutMs: params.timeoutMs || 20000,
    onError: params.onError
  });
}

const NVIDIA_DISTILL_MODELS = [
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "qwen/qwen4-35b-a3b"
];

/**
 * Fast non-thinking NVIDIA NIM JSON/text call (used by Procedure Distiller fallback).
 * Live verified: nemotron-3.5-super-vl-120b-a12b ~2.3s with enable_thinking=false.
 */
export async function callQwenNvidiaText(opts: {
  system?: string;
  prompt: string;
  jsonMode?: boolean;
  temperature?: number;
  timeoutMs?: number;
}): Promise<string | null> {
  const cfg = cachedBenLlmConfig;
  if (!cfg || cfg.provider !== "nvidia" || !cfg.apiKey) return null;
  return callOpenAiText({
    chatUrl: NVIDIA_CHAT_URL,
    apiKey: cfg.apiKey,
    models: NVIDIA_DISTILL_MODELS,
    providerLabel: "NvidiaText",
    system: opts.system,
    prompt: opts.prompt,
    jsonMode: opts.jsonMode,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs || 20000,
    extraBody: { chat_template_kwargs: { enable_thinking: false } }
  });
}
