/**
 * MEERA Procedure Memory v2.2 — Async Background Distiller & Dedup Engine
 *
 * - Runs AFTER Pilot finishes & replies to user (never blocks Gemini Live Voice).
 * - Uses Groq (`callExtLlmText`, jsonMode=true) first, with optional Gemini reserve fallback.
 * - Enforces ALL v2.2 validation gates BEFORE writing to meera.db:
 *   1. Always saves as `draft` (never writes `verified` directly).
 *   2. Gate 1 — Trace-Snapshot Dry-Run: every step's `act.target` selector MUST have
 *      existed in the recorded UIA snapshot captured at that exact step.
 *   3. Gate 2 — Pattern Self-Test: every `intent_example` MUST match `param_patterns`
 *      and extract all required parameters.
 *   4. Gate 3 — Strict Verify: `ui_changed: true` alone is rejected.
 *   5. Deduplication (`sim >= 0.82` same scope): merges in-place into existing version-agnostic
 *      `id` row (incrementing `version` and `updated_at`) instead of spawning duplicates.
 */

import path from "path";
import fs from "fs";
import { DATA_DIR } from "./server_paths";
import { callExtLlmText, callQwenNvidiaText, isBenLlmConfigured, isExtLlmConfigured } from "./ext_llm";
import {
  computeStepId,
  dbGetProcedureStepStats,
  dbListLearnedProcedures,
  dbUpsertLearnedProcedure,
  normalizeProcedureId,
  type ProcedureScope
} from "./server_db";
import { cosineSimilarity, generateEmbedding, getEmbeddingModelId } from "./server_memory";
import {
  THRESHOLD_REPLAY,
  extractParamsFailClosed,
  hydrateProcedureRow,
  serializeProcedureRow,
  validateDraftAgainstSnapshots,
  type LearnedProcedure,
  type ProcedureParamDef,
  type ProcedureStep,
  type StepTraceSnapshot
} from "./procedures";

export interface PilotTracePayload {
  goal: string;
  history: string[];
  snapshots: StepTraceSnapshot[];
  windowTitle: string;
  stepsExecuted: number;
}

export interface DistillOptions {
  apiKey?: string;
  locale?: string;
  scope?: ProcedureScope;
  /** Optional custom LLM caller (used in unit tests or Gemini reserve fallback). */
  llmGenerate?: (prompt: string, system: string) => Promise<string | null>;
  /** Optional custom embedder (used in unit tests). */
  embedFn?: (text: string) => Promise<number[] | null>;
  onLog?: (event: string, data?: Record<string, unknown>) => void;
}

export interface DistillResult {
  ok: boolean;
  action: "inserted_draft" | "merged_existing" | "rejected" | "skipped";
  procedureId?: string;
  version?: number;
  errors?: string[];
  reason?: string;
}

export function getProcedureScriptsDir(): string {
  const dir = path.join(DATA_DIR, "skills", "scripts");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function buildCompactSnapshotDigest(snapshots: StepTraceSnapshot[]): string {
  const priorityRe = /button|edit|listitem|hyperlink|menuitem|tabitem|combobox/i;
  return (snapshots || [])
    .slice(0, 12)
    .map((s) => {
      const filtered = (s.elements || []).filter((e) => e.is_enabled && (e.name?.trim() || e.auto_id?.trim()));
      const sorted = [
        ...filtered.filter((e) => priorityRe.test(e.type || "")),
        ...filtered.filter((e) => !priorityRe.test(e.type || ""))
      ];
      const topEls = sorted
        .slice(0, 40)
        .map((e) => `${e.type}(name=${JSON.stringify((e.name || "").slice(0, 90))}${e.auto_id ? `,id=${JSON.stringify(e.auto_id.slice(0, 64))}` : ""})`)
        .join(", ");
      const txts = (s.texts || []).slice(0, 10).map((t) => JSON.stringify(t.slice(0, 48))).join(", ");
      return `Step ${s.stepIndex} [win=${JSON.stringify((s.windowTitle || "").slice(0, 48))}]:\n  ELS: ${topEls || "(none)"}\n  TEXTS: ${txts || "(none)"}`;
    })
    .join("\n");
}

function extractJsonObject(raw: string): any | null {
  const txt = String(raw || "").trim();
  if (!txt) return null;
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const m = candidate.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

const DISTILL_SYSTEM_PROMPT =
  "You are MEERA's Procedure Distiller. Convert a successful Windows UI Pilot trace into a clean, reusable, parameterized JSON procedure draft.\n" +
  "STRICT RULES:\n" +
  "1. NEVER invent or hallucinate selectors. Every act.target selector MUST match an element actually shown in that step's recorded ELS snapshot (use exact full name/auto_id from ELS, or name_contains like 'Install' / '{{app_name}}' — NEVER truncated text!).\n" +
  "2. NEVER include fixed pixel coordinates (x, y, cx, cy). Use semantic targets (auto_id, name, name_contains, name_regex, type).\n" +
  "3. Parameterize dynamic values (e.g. app names, search queries) using {{param_name}} placeholders. NEVER hardcode the sample app's literal name, subtitle, or rating text (e.g. 'Spotify - Music and Podcasts. Average rating...') in skip_if, verify, or act.target — for dynamic search/product cards ALWAYS use name_contains: '{{param_name}}'.\n" +
  "4. Provide BOTH English and Hinglish regexes in param_patterns using named capture groups (?<param_name>.+?), and ensure EVERY string in intent_examples matches at least one regex in param_patterns.\n" +
  "5. Every step MUST have a strict verify predicate (text_visible, any_text_visible, text_gone, window_title_contains, element_enabled, or uia_exists). NEVER use ui_changed alone. For download/install steps, use any_text_visible: ['Downloading','Installing','Queued','Cancel','Open'] with timeout_ms: 15000.\n" +
  "6. For hotkey steps, ALWAYS set act.keys (e.g. 'win', 'enter', 'ctrl+f'). Keep id version-agnostic snake_case (e.g. 'proc_install_app', NO '_v1' or '_v2' suffix).\n" +
  "7. Output strict JSON only matching the requested schema.";

export function buildDistillerPrompt(trace: PilotTracePayload, scope: ProcedureScope, locale: string): string {
  const hist = (trace.history || []).slice(0, 15).map((h, i) => `${i + 1}. ${h}`).join("\n");
  const snapDigest = buildCompactSnapshotDigest(trace.snapshots || []);
  return (
    `SCOPE: ${scope} | LOCALE: ${locale}\n` +
    `GOAL: ${trace.goal}\n` +
    `FINAL WINDOW: ${trace.windowTitle}\n` +
    `EXECUTED HISTORY:\n${hist || "(none)"}\n\n` +
    `RECORDED UIA SNAPSHOTS PER STEP:\n${snapDigest}\n\n` +
    `Return ONLY valid JSON:\n` +
    `{\n` +
    `  "id": "proc_<short_snake_case>",\n` +
    `  "name": "<short human name>",\n` +
    `  "summary": "<1 concise sentence>",\n` +
    `  "intent_examples": ["Open Microsoft Store and search for Instagram and install it", "Install Spotify from Microsoft Store", "Instagram install karo"],\n` +
    `  "param_patterns": ["(?:open|launch).+?(?:search for|find)\\\\s+(?<app_name>.+?)\\\\s+and\\\\s+install", "^(?:install|download)\\\\s+(?<app_name>.+?)(?:\\\\s+from|$)", "^(?<app_name>.+?)\\\\s+(?:install|download)\\\\s+karo$"],\n` +
    `  "params": { "<param>": { "type": "string", "required": true } },\n` +
    `  "steps": [\n` +
    `    {\n` +
    `      "expect": { "window_title_contains": "..." },\n` +
    `      "skip_if": { "any_text_visible": ["..."] },\n` +
    `      "act": { "type": "click_uia|double_click_uia|type_uia|hotkey|focus_or_launch|focus_window|launch_app|scroll", "target": { "name": "...", "name_contains": "...", "type": "..." }, "text": "...", "keys": "win|enter|..." },\n` +
    `      "verify": { "any_text_visible": ["..."], "timeout_ms": 8000, "abort_check_ms": 250 },\n` +
    `      "on_verify_true": "next|done",\n` +
    `      "on_verify_false": "fail_to_pilot",\n` +
    `      "safety": "none|goal_must_allow:<verb>|destructive"\n` +
    `    }\n` +
    `  ],\n` +
    `  "pitfalls": ["<0-3 concrete gotchas observed>"]\n` +
    `}`
  );
}

function normalizeDraftSteps(rawSteps: any[]): ProcedureStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const out: ProcedureStep[] = [];
  for (const s of rawSteps.slice(0, 12)) {
    if (!s || typeof s !== "object" || !s.act || typeof s.act.type !== "string") continue;
    const expect = s.expect && typeof s.expect === "object" ? s.expect : { any: true };
    const act = s.act;
    const target = "target" in act ? act.target : null;
    const verify = s.verify && typeof s.verify === "object" ? s.verify : {};
    out.push({
      step_id: computeStepId(expect, act.type, target),
      expect,
      ...(s.skip_if && typeof s.skip_if === "object" ? { skip_if: s.skip_if } : {}),
      act,
      verify: {
        ...verify,
        abort_check_ms: Math.max(100, Math.min(500, Number(verify.abort_check_ms) || 250))
      },
      on_verify_true: s.on_verify_true === "done" ? "done" : "next",
      on_verify_false: "fail_to_pilot",
      ...(typeof s.safety === "string" && s.safety.trim() ? { safety: s.safety.trim() } : {})
    });
  }
  return out;
}

/**
 * Distills a completed Pilot trace into a validated `draft` procedure in meera.db,
 * or merges in-place if a semantically equivalent procedure (`sim >= 0.82`) exists.
 */
export async function distillAndSaveProcedureTrace(
  trace: PilotTracePayload,
  opts: DistillOptions = {}
): Promise<DistillResult> {
  const scope: ProcedureScope = opts.scope || "pilot";
  const locale = opts.locale || "hi-IN";

  if (!trace || !trace.goal?.trim() || !Array.isArray(trace.snapshots) || trace.snapshots.length === 0) {
    return { ok: false, action: "skipped", reason: "empty_trace" };
  }

  // Helper: prefer fast non-thinking NVIDIA Nemotron (~2.3s) for Distiller JSON; fallback to Groq.
  const invokeLlm = async (promptText: string): Promise<string | null> => {
    if (opts.llmGenerate) {
      return await opts.llmGenerate(promptText, DISTILL_SYSTEM_PROMPT);
    }
    if (isBenLlmConfigured()) {
      try {
        const nvRaw = await callQwenNvidiaText({
          system: DISTILL_SYSTEM_PROMPT,
          prompt: promptText,
          jsonMode: true,
          temperature: 0.1,
          timeoutMs: 20000
        });
        if (nvRaw) return nvRaw;
      } catch (nvErr: any) {
        opts.onLog?.("PROCEDURE_DISTILL_NVIDIA_FALLBACK", { error: String(nvErr?.message || nvErr).slice(0, 140) });
      }
    }
    if (isExtLlmConfigured()) {
      return await callExtLlmText({
        system: DISTILL_SYSTEM_PROMPT,
        prompt: promptText,
        jsonMode: true,
        temperature: 0.1,
        timeoutMs: 12000
      });
    }
    return null;
  };

  // Up to 3 attempts: initial distill + up to 2 self-repair retries using exact v2.2 validator errors.
  const basePrompt = buildDistillerPrompt(trace, scope, locale);
  let prompt = basePrompt;
  let parsed: any = null;
  let intentExamples: string[] = [];
  let paramPatterns: string[] = [];
  let paramsSchema: Record<string, ProcedureParamDef> = {};
  let steps: ProcedureStep[] = [];
  let pitfalls: string[] = [];
  let lastRejectErrors: string[] = [];

  for (let attempt = 0; attempt < 3; attempt++) {
    let raw: string | null = null;
    try {
      raw = await invokeLlm(prompt);
    } catch (err: any) {
      opts.onLog?.("PROCEDURE_DISTILL_LLM_ERROR", { attempt: attempt + 1, error: err?.message || String(err) });
      return { ok: false, action: "skipped", reason: err?.message || "llm_error" };
    }
    if (!raw) {
      opts.onLog?.("PROCEDURE_DISTILL_SKIPPED", { attempt: attempt + 1, reason: "no_llm_response" });
      return { ok: false, action: "skipped", reason: "no_llm_response" };
    }

    const candidate = extractJsonObject(raw);
    if (!candidate || typeof candidate !== "object") {
      lastRejectErrors = ["Distiller output was not valid JSON."];
      if (attempt < 2) {
        prompt = `${basePrompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION:\n- ${lastRejectErrors.join("\n- ")}\nReturn ONLY valid JSON matching the schema.`;
        continue;
      }
      opts.onLog?.("PROCEDURE_DISTILL_REJECTED", { goal: trace.goal.slice(0, 80), errors: lastRejectErrors });
      return { ok: false, action: "rejected", errors: lastRejectErrors };
    }

    parsed = candidate;
    intentExamples = Array.isArray(parsed.intent_examples)
      ? parsed.intent_examples.map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 8)
      : [];
    paramPatterns = Array.isArray(parsed.param_patterns)
      ? parsed.param_patterns.map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 8)
      : [];
    paramsSchema = parsed.params && typeof parsed.params === "object" ? parsed.params : {};
    steps = normalizeDraftSteps(parsed.steps);
    pitfalls = Array.isArray(parsed.pitfalls)
      ? parsed.pitfalls.map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 8)
      : [];

    const hasRequiredParams = Object.values(paramsSchema).some((p) => p && p.required !== false);
    const extractedFromGoal = extractParamsFailClosed(trace.goal, paramPatterns, paramsSchema);
    const boundParams = extractedFromGoal || {};
    // Keep only intent_examples that strictly match param_patterns (never discard a whole valid procedure for 1 stray phrase).
    if (hasRequiredParams && paramPatterns.length > 0 && intentExamples.length > 0) {
      const matchedExamples = intentExamples.filter((ex) => extractParamsFailClosed(ex, paramPatterns, paramsSchema) !== null);
      if (matchedExamples.length > 0) {
        intentExamples = matchedExamples;
      }
    }
    const validation = validateDraftAgainstSnapshots(
      { intent_examples: intentExamples, param_patterns: paramPatterns, params: paramsSchema, steps },
      trace.snapshots,
      boundParams
    );
    if (hasRequiredParams && !extractedFromGoal) {
      validation.ok = false;
      validation.errors.unshift(`param_patterns failed to extract required params from actual GOAL: "${trace.goal}"`);
    }
    // Automatic genericization guardrails (no hardcoded sample values, no empty hotkeys!)
    const paramEntries = Object.entries(boundParams).filter(([, v]) => String(v || "").trim().length >= 3);
    for (let si = 0; si < steps.length; si++) {
      const st = steps[si];
      if (st.act?.type === "hotkey" && !String((st.act as any).keys || "").trim()) {
        validation.ok = false;
        validation.errors.push(`Step ${si} hotkey is missing act.keys (e.g. "win", "enter", "ctrl+f").`);
      }
      if (paramEntries.length > 0) {
        const stepJson = JSON.stringify({ skip_if: st.skip_if, verify: st.verify, act: st.act });
        for (const [pk, pv] of paramEntries) {
          const valEsc = String(pv).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`\\b${valEsc}\\b`, "i").test(stepJson)) {
            validation.ok = false;
            validation.errors.push(`Step ${si} hardcodes sample value "${pv}" instead of {{${pk}}} — replace it with {{${pk}}} (and use name_contains for dynamic product cards).`);
          }
        }
      }
    }
    if (validation.ok) {
      lastRejectErrors = [];
      break;
    }

    lastRejectErrors = validation.errors;
    if (attempt < 2) {
      opts.onLog?.("PROCEDURE_DISTILL_RETRY", { goal: trace.goal.slice(0, 80), attempt: attempt + 1, errors: lastRejectErrors });
      prompt =
        `${basePrompt}\n\nPREVIOUS DRAFT FAILED STRICT v2.2 VALIDATION:\n` +
        lastRejectErrors.map((e) => `- ${e}`).join("\n") +
        `\n\nFix ALL errors above:\n` +
        `1) Every intent_examples entry MUST match at least one param_patterns regex and capture all required params.\n` +
        `2) Every step MUST have a strict verify predicate (text_visible / any_text_visible / text_gone / window_title_contains / element_enabled / process_running — NEVER ui_changed).\n` +
        `3) Every step's act.target selector text MUST literally appear in that exact step's recorded UIA snapshot elements.\n` +
        `Return ONLY the corrected valid JSON.`;
      continue;
    }
    opts.onLog?.("PROCEDURE_DISTILL_REJECTED", { goal: trace.goal.slice(0, 80), errors: lastRejectErrors });
    return { ok: false, action: "rejected", errors: lastRejectErrors };
  }

  if (!parsed || lastRejectErrors.length > 0) {
    return { ok: false, action: "rejected", errors: lastRejectErrors };
  }

  const activeModel = getEmbeddingModelId();
  const embedText = `${String(parsed.summary || trace.goal)} | ${intentExamples.join(" | ")}`;
  let embedding: number[] | null = null;
  try {
    if (opts.embedFn) {
      embedding = await opts.embedFn(embedText);
    } else if (opts.apiKey) {
      embedding = await generateEmbedding(opts.apiKey, embedText);
    }
  } catch {
    embedding = null;
  }

  const now = new Date().toISOString();
  const normId = normalizeProcedureId(String(parsed.id || parsed.name || `proc_${Date.now()}`));

  // Deduplication: check existing same-scope rows for sim >= 0.82 (or matching normalized ID)
  const existingRows = await dbListLearnedProcedures({ scope, limit: 150 });
  let mergeTarget: LearnedProcedure | null = null;
  let bestSim = 0;

  for (const r of existingRows) {
    const h = hydrateProcedureRow(r);
    if (h.id === normId) {
      mergeTarget = h;
      bestSim = 1.0;
      break;
    }
    if (embedding && h.embedding && h.embedding_model === activeModel && h.embedding.length === embedding.length) {
      const sim = cosineSimilarity(embedding, h.embedding);
      if (sim >= THRESHOLD_REPLAY && sim > bestSim) {
        bestSim = sim;
        mergeTarget = h;
      }
    }
  }

  if (mergeTarget) {
    const mergedExamples = Array.from(new Set([...mergeTarget.intent_examples, ...intentExamples])).slice(0, 12);
    const mergedPatterns = Array.from(new Set([...mergeTarget.param_patterns, ...paramPatterns])).slice(0, 12);
    const mergedPitfalls = Array.from(new Set([...mergeTarget.pitfalls, ...pitfalls])).slice(0, 12);

    const updated: LearnedProcedure = {
      ...mergeTarget,
      version: mergeTarget.version + 1,
      embedding_model: activeModel,
      locale: mergeTarget.locale || locale,
      summary: String(parsed.summary || mergeTarget.summary).slice(0, 220),
      intent_examples: mergedExamples,
      param_patterns: mergedPatterns,
      params: Object.keys(paramsSchema).length > 0 ? paramsSchema : mergeTarget.params,
      steps,
      pitfalls: mergedPitfalls,
      status: mergeTarget.status === "deprecated" ? "draft" : mergeTarget.status,
      consecutive_fails: 0,
      embedding: embedding || mergeTarget.embedding,
      updated_at: now
    };
    await dbUpsertLearnedProcedure(serializeProcedureRow(updated));
    opts.onLog?.("PROCEDURE_DISTILL_MERGED", { id: updated.id, version: updated.version, similarity: Number(bestSim.toFixed(3)) });
    return { ok: true, action: "merged_existing", procedureId: updated.id, version: updated.version };
  }

  const newProc: LearnedProcedure = {
    id: normId,
    name: String(parsed.name || normId).slice(0, 64),
    version: 1,
    scope,
    kind: "playbook",
    embedding_model: activeModel,
    locale,
    summary: String(parsed.summary || trace.goal).slice(0, 220),
    intent_examples: intentExamples,
    param_patterns: paramPatterns,
    params: paramsSchema,
    steps,
    pitfalls,
    script_path: null,
    status: "draft", // Distiller NEVER writes 'verified' directly!
    total_runs: 0,
    success_count: 0,
    fail_count: 0,
    takeover_count: 0,
    consecutive_fails: 0,
    distinct_ok_params: [],
    embedding,
    last_run_at: null,
    last_verified_at: null,
    updated_at: now,
    created_at: now
  };
  await dbUpsertLearnedProcedure(serializeProcedureRow(newProc));
  opts.onLog?.("PROCEDURE_DISTILL_SAVED", { id: newProc.id, steps: newProc.steps.length, status: "draft" });
  return { ok: true, action: "inserted_draft", procedureId: newProc.id, version: 1 };
}

/**
 * Returns degraded/weak procedures with their weakest `step_id` and `last_error`
 * so Ben (Slot 3 Mechanic) can target selector healing or author helper scripts.
 */
export async function buildDegradedProceduresReport(limit: number = 15): Promise<Array<{
  id: string;
  name: string;
  version: number;
  status: string;
  scope: string;
  total_runs: number;
  success_rate_pct: number;
  takeover_count: number;
  consecutive_fails: number;
  weakest_step: { step_id: string; fail_count: number; attempts: number; last_error: string | null } | null;
  pitfalls: string[];
  script_path: string | null;
}>> {
  const rows = await dbListLearnedProcedures({ limit: 150 });
  const out = [];
  for (const r of rows) {
    const rate = r.total_runs > 0 ? Math.round((r.success_count / r.total_runs) * 100) : 100;
    const isDegraded =
      r.status === "deprecated" ||
      r.consecutive_fails > 0 ||
      (r.total_runs >= 4 && rate < 70) ||
      r.takeover_count >= 2;
    if (!isDegraded) continue;
    const stats = await dbGetProcedureStepStats(r.id);
    const worst = stats.length > 0 && stats[0].fail_count > 0 ? stats[0] : null;
    out.push({
      id: r.id,
      name: r.name,
      version: r.version,
      status: r.status,
      scope: r.scope,
      total_runs: r.total_runs,
      success_rate_pct: rate,
      takeover_count: r.takeover_count,
      consecutive_fails: r.consecutive_fails,
      weakest_step: worst
        ? { step_id: worst.step_id, fail_count: worst.fail_count, attempts: worst.attempts, last_error: worst.last_error }
        : null,
      pitfalls: hydrateProcedureRow(r).pitfalls,
      script_path: r.script_path
    });
    if (out.length >= limit) break;
  }
  return out;
}
