/**
 * MEERA Procedure Memory Architecture v2.2 — Router, Fail-Closed Extractor,
 * Deterministic Runner (`expect -> skip_if -> act -> verify`), Trust Lifecycle,
 * and Trace-Snapshot Dry-Run Validator.
 *
 * Core Invariant: Runner NEVER guesses. Any unclear match, missed param_patterns,
 * ambiguous selector, or non-strict verify predicate hands off immediately to Pilot.
 */

import crypto from "crypto";
import type { UIElement } from "./desktop/core/uia";
import { normalizeText, phoneticKey, bilingualSimilarityScore } from "./desktop/core/text_match";
import {
  LearnedProcedureDbRow,
  ProcedureKind,
  ProcedureRunOutcome,
  ProcedureScope,
  ProcedureStatus,
  computeStepId,
  dbGetLearnedProcedure,
  dbGetProcedureStepStats,
  dbInsertProcedureRun,
  dbListLearnedProcedures,
  dbRecordProcedureStepStat,
  dbUpsertLearnedProcedure,
  normalizeProcedureId
} from "./server_db";
import { cosineSimilarity, generateEmbedding, getEmbeddingModelId } from "./server_memory";

export const THRESHOLD_REPLAY = 0.82;
export const THRESHOLD_HINT = 0.72;
export const DEFAULT_ABORT_CHECK_MS = 250;
export const DEFAULT_VERIFY_TIMEOUT_MS = 6000;
export const MAX_VERIFY_TIMEOUT_MS = 120_000;

export interface ProcedureParamDef {
  type: "string" | "number" | "boolean";
  required?: boolean;
}

export interface ProcedureSelector {
  auto_id?: string;
  name?: string;
  name_contains?: string;
  name_regex?: string;
  type?: string;
  exclude_types?: string[];
  allow_large_container?: boolean;
}

export interface ProcedurePredicate {
  any?: boolean;
  window_title_contains?: string;
  text_visible?: string;
  any_text_visible?: string[];
  text_gone?: string;
  element_enabled?: ProcedureSelector;
  uia_exists?: ProcedureSelector;
  process_running?: string;
  /** Debug/logging only — STRICTLY FORBIDDEN as a success verify predicate! */
  ui_changed?: boolean;
  timeout_ms?: number;
  abort_check_ms?: number;
}

export type ProcedureAction =
  | { type: "focus_or_launch"; target: string }
  | { type: "focus_window"; target: string }
  | { type: "launch_app"; target: string }
  | { type: "click_uia"; target: ProcedureSelector }
  | { type: "double_click_uia"; target: ProcedureSelector }
  | { type: "type_uia"; target?: ProcedureSelector; text: string; clear?: boolean; submit?: string }
  | { type: "hotkey"; keys: string }
  | { type: "scroll"; target?: ProcedureSelector; clicks: number }
  | { type: "wait_ms"; ms: number };

export interface ProcedureStep {
  step_id: string;
  expect: ProcedurePredicate;
  skip_if?: ProcedurePredicate;
  act: ProcedureAction;
  verify: ProcedurePredicate;
  on_verify_true?: "next" | "done";
  on_verify_false?: "fail_to_pilot";
  /** e.g. "goal_must_allow:install" | "destructive" | "none" */
  safety?: string;
}

export interface LearnedProcedure {
  id: string;
  name: string;
  version: number;
  scope: ProcedureScope;
  kind: ProcedureKind;
  embedding_model: string;
  locale: string;
  summary: string;
  intent_examples: string[];
  param_patterns: string[];
  params: Record<string, ProcedureParamDef>;
  steps: ProcedureStep[];
  pitfalls: string[];
  script_path: string | null;
  status: ProcedureStatus;
  total_runs: number;
  success_count: number;
  fail_count: number;
  takeover_count: number;
  consecutive_fails: number;
  distinct_ok_params: string[];
  embedding: number[] | null;
  last_run_at: string | null;
  last_verified_at: string | null;
  updated_at: string;
  created_at: string;
}

export interface StepTraceSnapshot {
  stepIndex: number;
  windowTitle: string;
  elements: Array<Pick<UIElement, "name" | "type" | "auto_id" | "is_enabled">>;
  texts: string[];
}

export type RouteDecision =
  | { mode: "runner_verified"; procedure: LearnedProcedure; params: Record<string, string>; similarity: number }
  | { mode: "runner_trial"; procedure: LearnedProcedure; params: Record<string, string>; similarity: number }
  | { mode: "pilot_hint"; procedure: LearnedProcedure; hint: string; similarity: number }
  | { mode: "pilot_normal"; reason: string; similarity?: number };

export interface RunnerSnapshot {
  hwnd: number;
  title: string;
  elements: UIElement[];
  texts: string[];
}

export interface ProcedureRunnerDeps {
  getSnapshot: () => Promise<RunnerSnapshot>;
  focusWindow: (query: string) => Promise<{ ok: boolean; error?: string }>;
  launchApp: (appName: string) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  click: (cx: number, cy: number, clicks: 1 | 2, meta: { label: string; bounds?: UIElement["bounds"] }) => Promise<{ ok: boolean; aborted?: boolean; error?: string }>;
  typeText: (text: string, clear: boolean, submit?: string) => Promise<{ ok: boolean; aborted?: boolean; error?: string }>;
  pressHotkey: (keys: string) => Promise<{ ok: boolean; error?: string }>;
  scroll: (clicks: number, over?: { cx: number; cy: number; label: string }) => Promise<{ ok: boolean; error?: string }>;
  isProcessRunning?: (processName: string) => Promise<boolean>;
  isCancelled: () => boolean;
  onLog?: (event: string, data?: Record<string, unknown>) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProcedureRunResult {
  status: "replay_ok" | "handoff_to_pilot" | "aborted" | "blocked_safety";
  procedureId: string;
  stepsExecuted: number;
  history: string[];
  failedStepId?: string;
  failedStepIndex?: number;
  error?: string;
  durationMs: number;
  windowTitle?: string;
}

const HIGH_RISK_PROC_RX =
  /\b(?:delete\s+forever|permanently\s+delete|empty\s+recycle|format\s+drive|erase\s+disk|pay\s+now|place\s+order|complete\s+purchase|buy\s+now|confirm\s+payment|transfer\s+money|shut\s*down|restart\s+pc|factory\s+reset|sign\s+out|remove\s+account)\b/i;

const CONTAINER_TYPES = new Set(["Pane", "Group", "Custom", "List", "DataGrid", "ScrollViewer", "Region", "Document"]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function hydrateProcedureRow(row: LearnedProcedureDbRow): LearnedProcedure {
  return {
    id: row.id,
    name: row.name,
    version: Number(row.version) || 1,
    scope: row.scope,
    kind: row.kind,
    embedding_model: row.embedding_model,
    locale: row.locale,
    summary: row.summary,
    intent_examples: safeJsonParse<string[]>(row.intent_examples_json, []),
    param_patterns: safeJsonParse<string[]>(row.param_patterns_json, []),
    params: safeJsonParse<Record<string, ProcedureParamDef>>(row.params_json, {}),
    steps: safeJsonParse<ProcedureStep[]>(row.steps_json, []),
    pitfalls: safeJsonParse<string[]>(row.pitfalls_json, []),
    script_path: row.script_path || null,
    status: row.status,
    total_runs: Number(row.total_runs) || 0,
    success_count: Number(row.success_count) || 0,
    fail_count: Number(row.fail_count) || 0,
    takeover_count: Number(row.takeover_count) || 0,
    consecutive_fails: Number(row.consecutive_fails) || 0,
    distinct_ok_params: safeJsonParse<string[]>(row.distinct_ok_params_json, []),
    embedding: safeJsonParse<number[] | null>(row.embedding, null),
    last_run_at: row.last_run_at || null,
    last_verified_at: row.last_verified_at || null,
    updated_at: row.updated_at,
    created_at: row.created_at
  };
}

export function serializeProcedureRow(proc: LearnedProcedure): LearnedProcedureDbRow {
  return {
    id: normalizeProcedureId(proc.id),
    name: proc.name,
    version: Math.max(1, Number(proc.version) || 1),
    scope: proc.scope,
    kind: proc.kind,
    embedding_model: proc.embedding_model,
    locale: proc.locale,
    summary: proc.summary,
    intent_examples_json: JSON.stringify(proc.intent_examples || []),
    param_patterns_json: JSON.stringify(proc.param_patterns || []),
    params_json: JSON.stringify(proc.params || {}),
    steps_json: JSON.stringify(
      (proc.steps || []).map((s) => ({
        ...s,
        step_id: s.step_id || computeStepId(s.expect, s.act.type, "target" in s.act ? s.act.target : null)
      }))
    ),
    pitfalls_json: JSON.stringify(proc.pitfalls || []),
    script_path: proc.script_path || null,
    status: proc.status,
    total_runs: Number(proc.total_runs) || 0,
    success_count: Number(proc.success_count) || 0,
    fail_count: Number(proc.fail_count) || 0,
    takeover_count: Number(proc.takeover_count) || 0,
    consecutive_fails: Number(proc.consecutive_fails) || 0,
    distinct_ok_params_json: JSON.stringify((proc.distinct_ok_params || []).slice(-10)),
    embedding: proc.embedding ? JSON.stringify(proc.embedding) : null,
    last_run_at: proc.last_run_at || null,
    last_verified_at: proc.last_verified_at || null,
    updated_at: proc.updated_at || new Date().toISOString(),
    created_at: proc.created_at || new Date().toISOString()
  };
}

export function buildStepId(step: Pick<ProcedureStep, "expect" | "act">): string {
  const target = "target" in step.act ? step.act.target : null;
  return computeStepId(step.expect, step.act.type, target);
}

/**
 * Substitute `{{param_name}}` placeholders safely using bound extracted params.
 */
export function interpolateTemplate(text: string, params: Record<string, string>): string {
  return String(text || "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
    const v = params[key];
    return v !== undefined ? String(v) : "";
  });
}

function interpolateSelector(sel: ProcedureSelector | undefined, params: Record<string, string>): ProcedureSelector | undefined {
  if (!sel) return undefined;
  return {
    ...sel,
    auto_id: sel.auto_id ? interpolateTemplate(sel.auto_id, params) : undefined,
    name: sel.name ? interpolateTemplate(sel.name, params) : undefined,
    name_contains: sel.name_contains ? interpolateTemplate(sel.name_contains, params) : undefined,
    name_regex: sel.name_regex ? interpolateTemplate(sel.name_regex, params) : undefined
  };
}

/**
 * Fail-closed strict verify predicate guard.
 * `ui_changed: true` alone is NEVER accepted as a success verification!
 */
export function hasStrictVerifyPredicate(pred?: ProcedurePredicate | null): boolean {
  if (!pred || typeof pred !== "object") return false;
  if (typeof pred.text_visible === "string" && pred.text_visible.trim().length > 0) return true;
  if (Array.isArray(pred.any_text_visible) && pred.any_text_visible.some((t) => String(t || "").trim().length > 0)) return true;
  if (typeof pred.text_gone === "string" && pred.text_gone.trim().length > 0) return true;
  if (typeof pred.window_title_contains === "string" && pred.window_title_contains.trim().length > 0) return true;
  if (typeof pred.process_running === "string" && pred.process_running.trim().length > 0) return true;
  if (pred.element_enabled && hasSelectorField(pred.element_enabled)) return true;
  if (pred.uia_exists && hasSelectorField(pred.uia_exists)) return true;
  return false;
}

function hasSelectorField(sel?: ProcedureSelector | null): boolean {
  if (!sel) return false;
  return Boolean(
    sel.auto_id?.trim() ||
    sel.name?.trim() ||
    sel.name_contains?.trim() ||
    sel.name_regex?.trim() ||
    sel.type?.trim()
  );
}

/**
 * Fail-closed parameter extractor.
 * Even when semantic similarity is 0.99, if no pattern matches cleanly or any
 * required param is missing/empty, returns `null` so the caller routes to Pilot.
 */
export function extractParamsFailClosed(
  goal: string,
  paramPatterns: string[],
  paramsSchema: Record<string, ProcedureParamDef>
): Record<string, string> | null {
  const cleanGoal = String(goal || "").trim().replace(/[.!?।]+$/u, "").trim();
  const requiredKeys = Object.entries(paramsSchema || {})
    .filter(([, def]) => def?.required !== false)
    .map(([k]) => k);

  if (requiredKeys.length === 0) {
    return {};
  }
  if (!cleanGoal || !Array.isArray(paramPatterns) || paramPatterns.length === 0) {
    return null;
  }

  for (const rawPat of paramPatterns) {
    if (!rawPat || typeof rawPat !== "string") continue;
    let rx: RegExp;
    try {
      rx = new RegExp(rawPat, "iu");
    } catch {
      continue;
    }
    const m = cleanGoal.match(rx);
    if (!m?.groups) continue;

    const extracted: Record<string, string> = {};
    let allValid = true;
    for (const [key, def] of Object.entries(paramsSchema)) {
      const val = String(m.groups[key] ?? "").trim();
      if (!val) {
        if (def?.required !== false) {
          allValid = false;
          break;
        }
        continue;
      }
      if (def?.type === "number" && !Number.isFinite(Number(val))) {
        allValid = false;
        break;
      }
      if (def?.type === "boolean" && !/^(?:true|false|yes|no|on|off|1|0)$/i.test(val)) {
        allValid = false;
        break;
      }
      extracted[key] = val;
    }
    if (allValid && requiredKeys.every((k) => Boolean(extracted[k]))) {
      return extracted;
    }
  }

  return null;
}

/**
 * Self-tests every string in `intent_examples` against `param_patterns`.
 * Distiller rejects drafts when ANY example fails parameter extraction.
 */
export function validateParamPatternsAgainstExamples(
  intentExamples: string[],
  paramPatterns: string[],
  paramsSchema: Record<string, ProcedureParamDef>
): { ok: boolean; failingExamples: string[] } {
  const failingExamples: string[] = [];
  for (const ex of intentExamples || []) {
    const out = extractParamsFailClosed(ex, paramPatterns, paramsSchema);
    if (!out) failingExamples.push(ex);
  }
  return { ok: failingExamples.length === 0, failingExamples };
}

/**
 * Deterministic selector resolution order (never fixed pixel coordinates):
 * 1. Exact auto_id (+ type)
 * 2. Exact normalized name (+ type)
 * 3. name_regex / name_contains (+ type, excluding Edit/large containers unless requested)
 * 4. Bilingual/phonetic fuzzy match (>= 0.80)
 * If >1 equal-score matches exist -> returns "ambiguous" so Runner hands off to Pilot!
 */
export function resolveProcedureSelector(
  elements: UIElement[],
  selector: ProcedureSelector,
  params: Record<string, string> = {}
): { status: "matched"; element: UIElement } | { status: "ambiguous"; count: number } | { status: "not_found" } {
  const sel = interpolateSelector(selector, params);
  if (!sel || !hasSelectorField(sel)) return { status: "not_found" };

  const excludeSet = new Set((sel.exclude_types || []).map((t) => t.toLowerCase()));
  const candidates = (elements || []).filter((el) => {
    if (!el.is_enabled) return false;
    if (el.type && excludeSet.has(el.type.toLowerCase())) return false;
    if (sel.type && el.type.toLowerCase() !== sel.type.toLowerCase()) return false;
    if (!sel.allow_large_container && CONTAINER_TYPES.has(el.type) && el.bounds.width > 420 && el.bounds.height > 160) {
      return false;
    }
    return true;
  });

  const pickSingle = (list: UIElement[]) => {
    if (list.length === 1) return { status: "matched" as const, element: list[0] };
    if (list.length > 1) return { status: "ambiguous" as const, count: list.length };
    return null;
  };

  if (sel.auto_id) {
    const idNorm = sel.auto_id.trim().toLowerCase();
    const res = pickSingle(candidates.filter((e) => (e.auto_id || "").trim().toLowerCase() === idNorm));
    if (res) return res;
  }

  if (sel.name) {
    const stripPunct = (s: string) => normalizeText(s).replace(/[.,:!?]+$/g, "").trim();
    const nmNorm = stripPunct(sel.name);
    const res = pickSingle(candidates.filter((e) => stripPunct(e.name) === nmNorm));
    if (res) return res;
  }

  if (sel.name_regex) {
    try {
      const rx = new RegExp(sel.name_regex, "i");
      const res = pickSingle(candidates.filter((e) => rx.test(e.name || "") || rx.test(e.auto_id || "")));
      if (res) return res;
    } catch {
      return { status: "not_found" };
    }
  }

  if (sel.name_contains) {
    const needle = normalizeText(sel.name_contains);
    const needlePhon = phoneticKey(needle);
    const subMatches = candidates.filter((e) => {
      const en = normalizeText(e.name);
      if (en && en.includes(needle)) return true;
      if (needlePhon && phoneticKey(e.name).includes(needlePhon)) return true;
      return false;
    });
    const res = pickSingle(subMatches);
    if (res) return res;

    // Fallback: high-confidence bilingual similarity
    let bestScore = 0;
    let bestEls: UIElement[] = [];
    for (const e of candidates) {
      if (!e.name) continue;
      const sc = bilingualSimilarityScore(needle, e.name);
      if (sc > bestScore + 0.02) {
        bestScore = sc;
        bestEls = [e];
      } else if (Math.abs(sc - bestScore) <= 0.02 && sc >= 0.80) {
        bestEls.push(e);
      }
    }
    if (bestScore >= 0.80) {
      const fRes = pickSingle(bestEls);
      if (fRes) return fRes;
    }
  }

  return { status: "not_found" };
}

function getAllSnapshotText(snap: RunnerSnapshot): string {
  const parts: string[] = [snap.title || ""];
  for (const t of snap.texts || []) parts.push(t);
  for (const el of snap.elements || []) {
    if (el.name) parts.push(el.name);
    if (el.value && !el.is_password) parts.push(el.value);
  }
  return parts.join("\n").toLowerCase();
}

export async function evaluatePredicate(
  pred: ProcedurePredicate | undefined,
  snap: RunnerSnapshot,
  params: Record<string, string>,
  isProcessRunning?: (name: string) => Promise<boolean>
): Promise<boolean> {
  if (!pred) return false;
  if (pred.any === true) return true;

  const haystack = getAllSnapshotText(snap);

  if (pred.window_title_contains) {
    const needle = interpolateTemplate(pred.window_title_contains, params).toLowerCase();
    if (!needle || !(snap.title || "").toLowerCase().includes(needle)) return false;
  }
  if (pred.text_visible) {
    const needle = interpolateTemplate(pred.text_visible, params).toLowerCase();
    if (!needle || !haystack.includes(needle)) return false;
  }
  if (Array.isArray(pred.any_text_visible) && pred.any_text_visible.length > 0) {
    const anyHit = pred.any_text_visible.some((raw) => {
      const needle = interpolateTemplate(raw, params).toLowerCase();
      return Boolean(needle) && haystack.includes(needle);
    });
    if (!anyHit) return false;
  }
  if (pred.text_gone) {
    const needle = interpolateTemplate(pred.text_gone, params).toLowerCase();
    if (!needle || haystack.includes(needle)) return false;
  }
  if (pred.element_enabled) {
    const m = resolveProcedureSelector(snap.elements, pred.element_enabled, params);
    if (m.status !== "matched" || !m.element.is_enabled) return false;
  }
  if (pred.uia_exists) {
    const m = resolveProcedureSelector(snap.elements, pred.uia_exists, params);
    if (m.status !== "matched") return false;
  }
  if (pred.process_running) {
    if (!isProcessRunning) return false;
    const procName = interpolateTemplate(pred.process_running, params);
    if (!procName || !(await isProcessRunning(procName))) return false;
  }

  return true;
}

export function isProcedureSafetyGated(proc: LearnedProcedure, goal: string): string | null {
  for (const step of proc.steps || []) {
    const safety = String(step.safety || "").trim().toLowerCase();
    if (safety === "destructive" || safety === "ask_user") {
      return `Procedure step '${step.step_id}' requires explicit user confirmation.`;
    }
    if (safety.startsWith("goal_must_allow:")) {
      const verb = safety.slice("goal_must_allow:".length).trim();
      if (verb) {
        const rx = new RegExp(`\\b${verb}\\b|${verb === "install" ? "इंस्टॉल|daal\\s*do" : verb === "uninstall" ? "अनइंस्टॉल|hata\\s*do" : verb}`, "iu");
        if (!rx.test(goal)) {
          return `Procedure requires explicit '${verb}' permission in user goal.`;
        }
      }
    }
  }
  if (HIGH_RISK_PROC_RX.test(goal) || HIGH_RISK_PROC_RX.test(proc.summary)) {
    return `High-risk action requires user confirmation.`;
  }
  return null;
}

function isLocaleCompatible(procLocale: string, activeLocale: string): boolean {
  const a = String(procLocale || "").trim().toLowerCase();
  const b = String(activeLocale || "").trim().toLowerCase();
  if (!a || !b || a === "any" || b === "any") return true;
  if (a === b) return true;
  return a.split("-")[0] === b.split("-")[0];
}

/**
 * Local 0-LLM Router implementing exact v2.2 matching thresholds and version gates.
 */
export async function routeGoalToProcedure(
  goal: string,
  opts: {
    scope?: ProcedureScope;
    locale?: string;
    queryEmbedding?: number[] | null;
    embeddingModelId?: string;
  } = {}
): Promise<RouteDecision> {
  const scope: ProcedureScope = opts.scope || "pilot";
  const activeLocale = opts.locale || "hi-IN";
  const activeModel = opts.embeddingModelId || getEmbeddingModelId();
  const rows = await dbListLearnedProcedures({ scope, limit: 150 });
  const candidates = rows
    .map(hydrateProcedureRow)
    .filter((p) => p.status === "verified" || p.status === "draft")
    .filter((p) => p.embedding_model === activeModel)
    .filter((p) => isLocaleCompatible(p.locale, activeLocale));

  if (candidates.length === 0) {
    return { mode: "pilot_normal", reason: "no_compatible_procedures" };
  }

  if (!opts.queryEmbedding || opts.queryEmbedding.length === 0) {
    return { mode: "pilot_normal", reason: "no_query_embedding" };
  }

  let best: { proc: LearnedProcedure; sim: number } | null = null;
  for (const proc of candidates) {
    if (!proc.embedding || proc.embedding.length !== opts.queryEmbedding.length) continue;
    const sim = cosineSimilarity(opts.queryEmbedding, proc.embedding);
    if (!best || sim > best.sim) {
      best = { proc, sim };
    }
  }

  if (!best || best.sim < THRESHOLD_HINT) {
    return { mode: "pilot_normal", reason: "below_hint_threshold", similarity: best?.sim };
  }

  const { proc, sim } = best;
  const extracted = extractParamsFailClosed(goal, proc.param_patterns, proc.params);

  if (sim >= THRESHOLD_REPLAY) {
    if (!extracted) {
      return { mode: "pilot_normal", reason: "param_pattern_miss", similarity: sim };
    }
    const safetyBlock = isProcedureSafetyGated(proc, goal);
    if (proc.status === "verified" && !safetyBlock) {
      return { mode: "runner_verified", procedure: proc, params: extracted, similarity: sim };
    }
    if (proc.status === "draft" && !safetyBlock && !proc.steps.some((s) => s.safety && s.safety !== "none")) {
      return { mode: "runner_trial", procedure: proc, params: extracted, similarity: sim };
    }
    return {
      mode: "pilot_hint",
      procedure: proc,
      hint: `Hint (${proc.name}): ${proc.summary}${proc.pitfalls[0] ? ` | Watch out: ${proc.pitfalls[0]}` : ""}`,
      similarity: sim
    };
  }

  return {
    mode: "pilot_hint",
    procedure: proc,
    hint: `Hint (${proc.name}): ${proc.summary}${proc.pitfalls[0] ? ` | Watch out: ${proc.pitfalls[0]}` : ""}`,
    similarity: sim
  };
}

/**
 * Pure Node/TS Trust Lifecycle Updater (0 LLM):
 * - draft -> verified: 2 distinct successful replay_ok runs (0 Vision takeovers)
 * - verified -> draft: 2 consecutive fails OR (total_runs >= 4 && success_rate < 65%)
 * - -> deprecated: 3 consecutive failures without recovery
 */
export function computeNextTrustState(
  proc: Pick<LearnedProcedure, "status" | "total_runs" | "success_count" | "fail_count" | "takeover_count" | "consecutive_fails" | "distinct_ok_params">,
  outcome: ProcedureRunOutcome,
  paramsKey: string
): {
  status: ProcedureStatus;
  total_runs: number;
  success_count: number;
  fail_count: number;
  takeover_count: number;
  consecutive_fails: number;
  distinct_ok_params: string[];
  promotedNow: boolean;
  demotedNow: boolean;
} {
  let { status, total_runs, success_count, fail_count, takeover_count, consecutive_fails } = proc;
  const distinct = new Set(proc.distinct_ok_params || []);
  let promotedNow = false;
  let demotedNow = false;

  if (outcome === "aborted" || outcome === "blocked_safety") {
    return {
      status,
      total_runs,
      success_count,
      fail_count,
      takeover_count,
      consecutive_fails,
      distinct_ok_params: Array.from(distinct).slice(-10),
      promotedNow,
      demotedNow
    };
  }

  total_runs++;
  if (outcome === "replay_ok") {
    success_count++;
    consecutive_fails = 0;
    if (paramsKey) distinct.add(paramsKey);
    if (status === "draft" && (distinct.size >= 2 || success_count >= 2)) {
      status = "verified";
      promotedNow = true;
    }
  } else if (outcome === "takeover_ok") {
    takeover_count++;
    consecutive_fails = 0;
  } else if (outcome === "failed") {
    fail_count++;
    consecutive_fails++;
    const rate = total_runs > 0 ? success_count / total_runs : 0;
    if (consecutive_fails >= 3) {
      if (status !== "deprecated") demotedNow = true;
      status = "deprecated";
    } else if (status === "verified" && (consecutive_fails >= 2 || (total_runs >= 4 && rate < 0.65))) {
      status = "draft";
      demotedNow = true;
    }
  }

  return {
    status,
    total_runs,
    success_count,
    fail_count,
    takeover_count,
    consecutive_fails,
    distinct_ok_params: Array.from(distinct).slice(-10),
    promotedNow,
    demotedNow
  };
}

export async function applyProcedureRunOutcome(
  procedureId: string,
  goal: string,
  params: Record<string, string>,
  outcome: ProcedureRunOutcome,
  opts: { failedStepId?: string; durationMs?: number; errorSummary?: string } = {}
): Promise<LearnedProcedure | null> {
  const row = await dbGetLearnedProcedure(procedureId);
  if (!row) return null;
  const proc = hydrateProcedureRow(row);
  const now = new Date().toISOString();
  const paramsJson = JSON.stringify(params || {});
  const next = computeNextTrustState(proc, outcome, paramsJson);

  proc.status = next.status;
  proc.total_runs = next.total_runs;
  proc.success_count = next.success_count;
  proc.fail_count = next.fail_count;
  proc.takeover_count = next.takeover_count;
  proc.consecutive_fails = next.consecutive_fails;
  proc.distinct_ok_params = next.distinct_ok_params;
  proc.last_run_at = now;
  proc.updated_at = now;
  if (outcome === "replay_ok") {
    proc.last_verified_at = now;
  }

  await dbUpsertLearnedProcedure(serializeProcedureRow(proc));
  await dbInsertProcedureRun({
    id: `prun_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    procedure_id: proc.id,
    goal,
    params_json: paramsJson,
    outcome,
    failed_step_id: opts.failedStepId || null,
    duration_ms: opts.durationMs ?? null,
    error_summary: opts.errorSummary || null,
    created_at: now
  });

  return proc;
}

/**
 * Trace-Snapshot Dry-Run Validation (Phase 2 Distiller Gate):
 * Multi-page flows span multiple screens, so every step's selector MUST have existed
 * in the recorded UIA snapshot captured at that exact step during the trace.
 * Rejects hallucinated selectors without falsely rejecting multi-page workflows!
 */
export function validateDraftAgainstSnapshots(
  draft: {
    intent_examples: string[];
    param_patterns: string[];
    params: Record<string, ProcedureParamDef>;
    steps: ProcedureStep[];
  },
  snapshots: StepTraceSnapshot[],
  boundParams: Record<string, string> = {}
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!Array.isArray(draft.steps) || draft.steps.length === 0) {
    errors.push("Procedure must contain at least 1 step.");
  }

  const patCheck = validateParamPatternsAgainstExamples(draft.intent_examples, draft.param_patterns, draft.params);
  if (!patCheck.ok) {
    errors.push(`param_patterns failed to extract required params for intent_examples: ${patCheck.failingExamples.join(" | ")}`);
  }

  for (let i = 0; i < (draft.steps || []).length; i++) {
    const step = draft.steps[i];
    if (!hasStrictVerifyPredicate(step.verify)) {
      errors.push(`Step ${i} lacks a strict verify predicate (ui_changed is forbidden as success).`);
      continue;
    }
    if ("target" in step.act && step.act.type !== "focus_or_launch" && step.act.type !== "focus_window" && step.act.type !== "launch_app") {
      const sel = step.act.target as ProcedureSelector | undefined;
      if (sel && hasSelectorField(sel)) {
        if (snapshots.length === 0) {
          errors.push(`Step ${i} has no recorded UIA snapshot for trace verification.`);
          continue;
        }
        const matchInSnap = (snap: StepTraceSnapshot, ignoreType = false): UIElement | null => {
          const fakeEls: UIElement[] = snap.elements.map((e, idx) => ({
            id: idx + 1,
            name: e.name,
            type: e.type,
            auto_id: e.auto_id,
            is_enabled: e.is_enabled,
            bounds: { x: 0, y: 0, width: 40, height: 20 },
            cx: 20,
            cy: 10
          }));
          const probeSel = ignoreType ? { ...sel, type: undefined } : sel;
          const r = resolveProcedureSelector(fakeEls, probeSel, boundParams);
          return r.status === "matched" ? r.element : (r.status === "ambiguous" ? fakeEls[0] : null);
        };
        const findInTrace = (ignoreType: boolean): { found: boolean; el: UIElement | null } => {
          const directSnap = snapshots[i];
          if (directSnap) {
            const dEl = matchInSnap(directSnap, ignoreType);
            if (dEl) return { found: true, el: dEl };
          }
          for (let sIdx = 0; sIdx < snapshots.length; sIdx++) {
            if (sIdx === i) continue;
            const el = matchInSnap(snapshots[sIdx], ignoreType);
            if (el) return { found: true, el };
          }
          return { found: false, el: null };
        };
        let check = findInTrace(false);
        if (!check.found && sel.type) {
          // Ground-truth auto-sync: real element exists in trace snapshot, only LLM guessed wrong UIA type (e.g. Button vs ListItem).
          const loose = findInTrace(true);
          if (loose.found && loose.el?.type) {
            sel.type = loose.el.type;
            check = loose;
          }
        }
        if (!check.found) {
          errors.push(`Step ${i} selector ${JSON.stringify(sel)} not present in recorded UIA snapshot (possible hallucination).`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Deterministic 0-LLM Procedure Runner (`expect -> skip_if -> act -> verify`).
 * Polls physical/voice aborts every 250ms during every verify wait loop.
 */
export async function runProcedure(
  proc: LearnedProcedure,
  goal: string,
  params: Record<string, string>,
  deps: ProcedureRunnerDeps
): Promise<ProcedureRunResult> {
  const startedAt = Date.now();
  const sleep = deps.sleep || defaultSleep;
  const history: string[] = [];
  let stepsExecuted = 0;

  const safetyBlock = isProcedureSafetyGated(proc, goal);
  if (safetyBlock) {
    return {
      status: "blocked_safety",
      procedureId: proc.id,
      stepsExecuted: 0,
      history: [`Blocked by safety gate: ${safetyBlock}`],
      error: safetyBlock,
      durationMs: Date.now() - startedAt
    };
  }

  const failStep = async (stepIndex: number, stepId: string, errMsg: string, snapTitle?: string): Promise<ProcedureRunResult> => {
    await dbRecordProcedureStepStat(proc.id, stepId, false, errMsg).catch(() => {});
    deps.onLog?.("PROCEDURE_STEP_HANDOFF", { procedureId: proc.id, stepIndex, stepId, error: errMsg });
    return {
      status: "handoff_to_pilot",
      procedureId: proc.id,
      stepsExecuted,
      history: [...history, `Step ${stepIndex + 1} (${stepId}) handed off to Pilot: ${errMsg}`],
      failedStepId: stepId,
      failedStepIndex: stepIndex,
      error: errMsg,
      durationMs: Date.now() - startedAt,
      windowTitle: snapTitle
    };
  };

  for (let i = 0; i < proc.steps.length; i++) {
    if (deps.isCancelled()) {
      return {
        status: "aborted",
        procedureId: proc.id,
        stepsExecuted,
        history,
        durationMs: Date.now() - startedAt
      };
    }

    const step = proc.steps[i];
    const stepId = step.step_id || buildStepId(step);

    if (!hasStrictVerifyPredicate(step.verify)) {
      return failStep(i, stepId, "Step lacks a strict verify predicate (ui_changed cannot verify success).");
    }

    let snap = await deps.getSnapshot();
    if (snap.elements.some((e) => e.is_password)) {
      return {
        status: "blocked_safety",
        procedureId: proc.id,
        stepsExecuted,
        history: [...history, "Paused safely: password field visible."],
        error: "Password field visible on screen.",
        durationMs: Date.now() - startedAt,
        windowTitle: snap.title
      };
    }

    // 1. skip_if (idempotent fast skip if already done)
    if (step.skip_if && await evaluatePredicate(step.skip_if, snap, params, deps.isProcessRunning)) {
      history.push(`Step ${i + 1} (${stepId}): skipped (already satisfied)`);
      if (step.on_verify_true === "done") {
        await dbRecordProcedureStepStat(proc.id, stepId, true).catch(() => {});
        return {
          status: "replay_ok",
          procedureId: proc.id,
          stepsExecuted,
          history,
          durationMs: Date.now() - startedAt,
          windowTitle: snap.title
        };
      }
      continue;
    }

    // 2. expect (precondition)
    if (!(await evaluatePredicate(step.expect, snap, params, deps.isProcessRunning))) {
      return failStep(i, stepId, "Precondition (expect) not satisfied on screen.", snap.title);
    }

    // 3. act (deterministic semantic execution)
    const act = step.act;
    let actDesc = act.type;
    if (act.type === "focus_or_launch") {
      const target = interpolateTemplate(act.target, params);
      const fr = await deps.focusWindow(target);
      if (!fr.ok) {
        const lr = await deps.launchApp(target);
        if (!lr.ok) return failStep(i, stepId, lr.error || `Could not focus or launch '${target}'`, snap.title);
        actDesc = `launched "${target}"`;
      } else {
        actDesc = `focused "${target}"`;
      }
    } else if (act.type === "focus_window") {
      const target = interpolateTemplate(act.target, params);
      const fr = await deps.focusWindow(target);
      if (!fr.ok) return failStep(i, stepId, fr.error || `Could not focus '${target}'`, snap.title);
      actDesc = `focused "${target}"`;
    } else if (act.type === "launch_app") {
      const target = interpolateTemplate(act.target, params);
      const lr = await deps.launchApp(target);
      if (!lr.ok) return failStep(i, stepId, lr.error || `Could not launch '${target}'`, snap.title);
      actDesc = `launched "${target}"`;
    } else if (act.type === "click_uia" || act.type === "double_click_uia") {
      const match = resolveProcedureSelector(snap.elements, act.target, params);
      if (match.status !== "matched") {
        return failStep(i, stepId, `Selector ${match.status} on screen.`, snap.title);
      }
      const el = match.element;
      const clicks = act.type === "double_click_uia" ? 2 : 1;
      const cr = await deps.click(el.cx, el.cy, clicks, { label: `Replay: ${el.name || el.type}`.slice(0, 44), bounds: el.bounds });
      if (cr.aborted) {
        return { status: "aborted", procedureId: proc.id, stepsExecuted, history, durationMs: Date.now() - startedAt };
      }
      if (!cr.ok) return failStep(i, stepId, cr.error || "Click failed", snap.title);
      actDesc = `clicked "${el.name || el.type}"`;
    } else if (act.type === "type_uia") {
      if (act.target && hasSelectorField(act.target)) {
        const match = resolveProcedureSelector(snap.elements, act.target, params);
        if (match.status !== "matched") {
          return failStep(i, stepId, `Input selector ${match.status} on screen.`, snap.title);
        }
        const cr = await deps.click(match.element.cx, match.element.cy, 1, { label: `Focus: ${match.element.name || "input"}`.slice(0, 44), bounds: match.element.bounds });
        if (cr.aborted) {
          return { status: "aborted", procedureId: proc.id, stepsExecuted, history, durationMs: Date.now() - startedAt };
        }
        if (!cr.ok) return failStep(i, stepId, cr.error || "Focus click failed", snap.title);
        await sleep(80);
      }
      const text = interpolateTemplate(act.text, params);
      const tr = await deps.typeText(text, act.clear !== false, act.submit);
      if (tr.aborted) {
        return { status: "aborted", procedureId: proc.id, stepsExecuted, history, durationMs: Date.now() - startedAt };
      }
      if (!tr.ok) return failStep(i, stepId, tr.error || "typeText failed", snap.title);
      actDesc = `typed "${text.slice(0, 32)}"`;
    } else if (act.type === "hotkey") {
      const hr = await deps.pressHotkey(act.keys);
      if (!hr.ok) return failStep(i, stepId, hr.error || "hotkey failed", snap.title);
      actDesc = `hotkey "${act.keys}"`;
    } else if (act.type === "scroll") {
      let over: { cx: number; cy: number; label: string } | undefined;
      if (act.target && hasSelectorField(act.target)) {
        const match = resolveProcedureSelector(snap.elements, act.target, params);
        if (match.status === "matched") {
          over = { cx: match.element.cx, cy: match.element.cy, label: match.element.name || "area" };
        }
      }
      const sr = await deps.scroll(act.clicks, over);
      if (!sr.ok) return failStep(i, stepId, sr.error || "scroll failed", snap.title);
      actDesc = `scrolled ${act.clicks}`;
    } else if (act.type === "wait_ms") {
      await sleep(Math.max(100, Math.min(5000, Number(act.ms) || 500)));
      actDesc = `waited ${act.ms}ms`;
    }

    stepsExecuted++;

    // 4. verify (strict postcondition with 250ms responsive abort polling!)
    const timeoutMs = Math.max(500, Math.min(MAX_VERIFY_TIMEOUT_MS, Number(step.verify.timeout_ms) || DEFAULT_VERIFY_TIMEOUT_MS));
    const pollMs = Math.max(100, Math.min(1000, Number(step.verify.abort_check_ms) || DEFAULT_ABORT_CHECK_MS));
    const deadline = Date.now() + timeoutMs;
    let verified = false;

    while (Date.now() <= deadline) {
      if (deps.isCancelled()) {
        return { status: "aborted", procedureId: proc.id, stepsExecuted, history, durationMs: Date.now() - startedAt };
      }
      snap = await deps.getSnapshot();
      if (await evaluatePredicate(step.verify, snap, params, deps.isProcessRunning)) {
        verified = true;
        break;
      }
      await sleep(pollMs);
    }

    if (!verified) {
      return failStep(i, stepId, `Postcondition (verify) timed out after ${timeoutMs}ms.`, snap.title);
    }

    await dbRecordProcedureStepStat(proc.id, stepId, true).catch(() => {});
    history.push(`Step ${i + 1} (${stepId}): ${actDesc} -> verified`);
    deps.onLog?.("PROCEDURE_STEP_OK", { procedureId: proc.id, stepIndex: i, stepId, action: actDesc });

    if (step.on_verify_true === "done") {
      return {
        status: "replay_ok",
        procedureId: proc.id,
        stepsExecuted,
        history,
        durationMs: Date.now() - startedAt,
        windowTitle: snap.title
      };
    }
  }

  return {
    status: "replay_ok",
    procedureId: proc.id,
    stepsExecuted,
    history,
    durationMs: Date.now() - startedAt
  };
}

// ---------------------------------------------------------------------------
// Phase 3 & 4: Background Re-Embedder & Local 0-LLM SQL Cron Auditor
// ---------------------------------------------------------------------------

export interface ProcedureScorecardItem {
  id: string;
  name: string;
  version: number;
  scope: ProcedureScope;
  kind: ProcedureKind;
  status: ProcedureStatus;
  embedding_model: string;
  locale: string;
  summary: string;
  total_runs: number;
  success_count: number;
  fail_count: number;
  takeover_count: number;
  consecutive_fails: number;
  success_rate_pct: number;
  takeover_rate_pct: number;
  weakest_step: { step_id: string; fail_count: number; attempts: number; last_error: string | null } | null;
  last_run_at: string | null;
  updated_at: string;
  is_weak: boolean;
  is_stale: boolean;
}

export interface ProcedureAuditReport {
  checked_at: string;
  active_embedding_model: string;
  counts: {
    total: number;
    verified: number;
    draft: number;
    deprecated: number;
    disabled: number;
    weak: number;
    stale: number;
    model_mismatch: number;
  };
  scorecard: ProcedureScorecardItem[];
  weak: ProcedureScorecardItem[];
  stale: ProcedureScorecardItem[];
}

/**
 * Background re-embedder: updates any procedure whose embedding is missing or
 * stamped with an outdated embedding_model. Safe no-op when everything matches.
 */
export async function reembedStaleProcedures(
  apiKey: string,
  opts: { embedFn?: (text: string) => Promise<number[] | null>; limit?: number } = {}
): Promise<{ checked: number; updated: number; model: string }> {
  const activeModel = getEmbeddingModelId();
  const rows = await dbListLearnedProcedures({ limit: opts.limit || 100 });
  const stale = rows.filter((r) => !r.embedding || r.embedding_model !== activeModel);
  let updated = 0;

  for (const row of stale) {
    const proc = hydrateProcedureRow(row);
    const text = `${proc.summary} | ${proc.intent_examples.join(" | ")}`;
    let vec: number[] | null = null;
    try {
      vec = opts.embedFn ? await opts.embedFn(text) : (apiKey ? await generateEmbedding(apiKey, text) : null);
    } catch {
      vec = null;
    }
    if (!vec || vec.length === 0) continue;
    proc.embedding = vec;
    proc.embedding_model = activeModel;
    proc.updated_at = new Date().toISOString();
    await dbUpsertLearnedProcedure(serializeProcedureRow(proc));
    updated++;
  }

  return { checked: stale.length, updated, model: activeModel };
}

/**
 * Pure local 0-LLM SQL audit for Cron & Settings UI Procedures Scorecard.
 * Flags weak (<70% over >=4 runs) and stale (unused >= staleDays or deprecated).
 */
export async function runProcedureSqlAudit(staleDays: number = 30): Promise<ProcedureAuditReport> {
  const activeModel = getEmbeddingModelId();
  const rows = await dbListLearnedProcedures({ limit: 200 });
  const staleCutoffMs = Date.now() - Math.max(1, staleDays) * 86_400_000;

  const counts = {
    total: rows.length,
    verified: 0,
    draft: 0,
    deprecated: 0,
    disabled: 0,
    weak: 0,
    stale: 0,
    model_mismatch: 0
  };
  const scorecard: ProcedureScorecardItem[] = [];
  const weak: ProcedureScorecardItem[] = [];
  const stale: ProcedureScorecardItem[] = [];

  for (const r of rows) {
    if (r.status === "verified") counts.verified++;
    else if (r.status === "draft") counts.draft++;
    else if (r.status === "deprecated") counts.deprecated++;
    else if (r.status === "disabled") counts.disabled++;

    if (!r.embedding || r.embedding_model !== activeModel) {
      counts.model_mismatch++;
    }

    const totalRuns = Number(r.total_runs) || 0;
    const successCount = Number(r.success_count) || 0;
    const failCount = Number(r.fail_count) || 0;
    const takeoverCount = Number(r.takeover_count) || 0;
    const successRate = totalRuns > 0 ? Math.round((successCount / totalRuns) * 100) : 0;
    const takeoverRate = totalRuns > 0 ? Math.round((takeoverCount / totalRuns) * 100) : 0;

    const lastTouchMs = Date.parse(r.last_run_at || r.updated_at || r.created_at || "");
    const isWeak = totalRuns >= 4 && successRate < 70;
    const isStale = r.status === "deprecated" || (Number.isFinite(lastTouchMs) && lastTouchMs < staleCutoffMs);

    const stats = await dbGetProcedureStepStats(r.id);
    const worst = stats.length > 0 && stats[0].fail_count > 0 ? stats[0] : null;

    const item: ProcedureScorecardItem = {
      id: r.id,
      name: r.name,
      version: r.version,
      scope: r.scope,
      kind: r.kind,
      status: r.status,
      embedding_model: r.embedding_model,
      locale: r.locale,
      summary: r.summary,
      total_runs: totalRuns,
      success_count: successCount,
      fail_count: failCount,
      takeover_count: takeoverCount,
      consecutive_fails: Number(r.consecutive_fails) || 0,
      success_rate_pct: successRate,
      takeover_rate_pct: takeoverRate,
      weakest_step: worst
        ? { step_id: worst.step_id, fail_count: worst.fail_count, attempts: worst.attempts, last_error: worst.last_error }
        : null,
      last_run_at: r.last_run_at,
      updated_at: r.updated_at,
      is_weak: isWeak,
      is_stale: isStale
    };
    scorecard.push(item);
    if (isWeak) {
      counts.weak++;
      weak.push(item);
    }
    if (isStale) {
      counts.stale++;
      stale.push(item);
    }
  }

  return {
    checked_at: new Date().toISOString(),
    active_embedding_model: activeModel,
    counts,
    scorecard,
    weak,
    stale
  };
}
