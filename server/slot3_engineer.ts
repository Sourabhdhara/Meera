import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import * as crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { GoogleGenAI, Type } from "@google/genai";
import puppeteer from "puppeteer-core";
import { executeDesktopTool, getDesktopToolSchemas } from "./desktop/index";
import { callBenNvidiaCompat, callExtLlmGeminiCompat, isBenLlmConfigured, isBenLlmPrimary, isExtLlmConfigured } from "./ext_llm";
import {
  AgentJobDbRecord,
  AgentProposalRecord,
  dbGetAgentJob,
  dbGetAgentProposal,
  dbGetRecentAgentLearnings,
  dbListAgentJobs,
  dbListAgentProposals,
  dbMarkStaleRunningAgentJobsInterrupted,
  dbUpsertAgentJob,
  dbUpsertAgentProposal
} from "./server_db";
import { DATA_DIR } from "./server_paths";
import { manageSchedulesAction } from "./cron_scheduler";
import { keyMultiplexer, maskApiKey } from "./key_vault";
import { saveAgentLearningSemantic, searchAgentLearningsSemantic } from "./server_memory";
import { buildDegradedProceduresReport, getProcedureScriptsDir } from "./procedure_distiller";
import { dbGetLearnedProcedure, dbUpsertLearnedProcedure } from "./server_db";

const execFileAsync = promisify(execFile);

const SLOT3_MODELS_DEEP = [
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite"
];

const SLOT3_MODELS_FAST = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash"
];

const SLOT3_DESKTOP_TOOLS = new Set([
  "search_codebase",
  "read_file",
  "edit_file",
  "write_file",
  "append_to_file",
  "list_folder",
  "search_files",
  "recycle_file",
  "read_document",
  "execute_command",
  "execute_powershell_script",
  "trace_git_changes",
  "inspect_runtime_logs",
  "save_automation_script",
  "run_automation_script",
  "search_web_headless",
  "open_web_url",
  "list_running_applications",
  "get_process_details",
  "get_system_status",
  "get_network_status",
  "find_installed_application"
]);

const PC_CLI_CANDIDATES = [
  "git", "node", "npm", "python", "pip", "curl", "certutil",
  "strings", "objdump", "readelf", "gh", "rg", "sg", "ast-grep", "semgrep",
  "r2", "radare2", "jadx", "ghidraRun", "nmap", "tshark",
  "trivy", "gitleaks", "ffmpeg", "docker", "winget", "code"
];

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  if (net.isIPv4(h)) {
    const parts = h.split(".").map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  return false;
}

const MEDIA_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac"
};

function resolveMediaMime(absPath: string): string {
  const ext = path.extname(absPath).toLowerCase();
  return MEDIA_MIME_MAP[ext] || "";
}

export interface BenFailoverContext {
  apiKeys: string[];
  baseSlotNumber?: number;
  activeKeyIndex?: number;
  shouldAbort?: () => boolean;
  sleepFn?: (ms: number) => Promise<void>;
  onBackoffWait?: (info: { pass: number; waitSec: number }) => void;
  logTrace?: (event: string, data?: Record<string, any>) => void;
  generateFn?: (apiKey: string, model: string, contents: any[], systemInstruction?: string, tools?: any[]) => Promise<any>;
}

const BEN_MODEL_DEMOTE_MS = 180_000;
const benModelTransientStalls = new Map<string, number>();
const benDemotedModelsUntil = new Map<string, number>();

export function resetBenModelHealth(): void {
  benModelTransientStalls.clear();
  benDemotedModelsUntil.clear();
}

function isBenModelDemoted(model: string, now = Date.now()): boolean {
  const until = benDemotedModelsUntil.get(model) || 0;
  if (until > now) return true;
  if (until > 0) benDemotedModelsUntil.delete(model);
  return false;
}

function markBenModelHealthy(model: string): void {
  benModelTransientStalls.delete(model);
  benDemotedModelsUntil.delete(model);
}

function recordBenModelFailure(model: string, kind: string, errMsg: string): boolean {
  const isStall = kind === "transient" && /timeout|503|UNAVAILABLE|deadline/i.test(errMsg);
  if (!isStall) return false;
  const nextCount = (benModelTransientStalls.get(model) || 0) + 1;
  benModelTransientStalls.set(model, nextCount);
  if (nextCount >= 2) {
    benDemotedModelsUntil.set(model, Date.now() + BEN_MODEL_DEMOTE_MS);
    return true;
  }
  return false;
}

const aiClientsByKey = new Map<string, GoogleGenAI>();

function getBenAiClient(apiKey: string): GoogleGenAI {
  let client = aiClientsByKey.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({
      apiKey
    });
    aiClientsByKey.set(apiKey, client);
  }
  return client;
}

export async function callBenGeminiWithFailover(params: {
  ctx: BenFailoverContext;
  models: string[];
  contents: any[];
  systemInstruction?: string;
  tools?: any[];
}): Promise<{ res: any; modelUsed: string; keySlotUsed: number }> {
  let triedBenNvidia = false;
  if (!params.ctx.generateFn && isBenLlmPrimary()) {
    triedBenNvidia = true;
    const nvidiaPrimary = await callBenNvidiaCompat({
      contents: params.contents,
      systemInstruction: params.systemInstruction,
      tools: params.tools
    });
    if (nvidiaPrimary) {
      params.ctx.logTrace?.("SLOT3_NVIDIA_PRIMARY", { model: nvidiaPrimary.modelUsed });
      return { res: nvidiaPrimary.res, modelUsed: nvidiaPrimary.modelUsed, keySlotUsed: 0 };
    }
  }

  const keys = Array.from(new Set((params.ctx.apiKeys || []).map((k) => String(k || "").trim()).filter(Boolean)));
  if (keys.length === 0 && (params.ctx.generateFn || (!isBenLlmConfigured() && !isExtLlmConfigured()))) {
    throw new Error("No Gemini API key available for Ben.");
  }

  const baseSlot = Number(params.ctx.baseSlotNumber) || 3;
  let lastErr: any = null;

  const sleepWithAbort = async (totalMs: number): Promise<boolean> => {
    if (totalMs <= 0) return Boolean(params.ctx.shouldAbort?.());
    if (params.ctx.sleepFn) {
      await params.ctx.sleepFn(totalMs);
      return Boolean(params.ctx.shouldAbort?.());
    }
    let remaining = totalMs;
    while (remaining > 0) {
      if (params.ctx.shouldAbort?.()) return true;
      const chunk = Math.min(250, remaining);
      await new Promise((r) => setTimeout(r, chunk));
      remaining -= chunk;
    }
    return Boolean(params.ctx.shouldAbort?.());
  };

  const unavailableModels = new Set<string>();
  const BEN_REQUEST_TIMEOUT_MS = 48_000;
  const getPreferredModels = (useDemotion: boolean): string[] => {
    const available = params.models.filter((m) => !unavailableModels.has(m));
    if (!useDemotion || available.length <= 1) return available;
    const healthy = available.filter((m) => !isBenModelDemoted(m));
    return healthy.length > 0 ? healthy : available;
  };
  const invokeWithTimeout = async (key: string, model: string): Promise<any> => {
    const reqPromise = params.ctx.generateFn
      ? params.ctx.generateFn(key, model, params.contents, params.systemInstruction, params.tools)
      : getBenAiClient(key).models.generateContent({
          model,
          contents: params.contents,
          ...((params.systemInstruction || params.tools)
            ? {
                config: {
                  ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
                  ...(params.tools ? { tools: [{ functionDeclarations: params.tools }] } : {})
                }
              }
            : {})
        });
    if (params.ctx.generateFn) return reqPromise;
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        reqPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Gemini request timeout after ${Math.round(BEN_REQUEST_TIMEOUT_MS / 1000)}s on ${model}`)), BEN_REQUEST_TIMEOUT_MS);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const tryLoop = async (respectCooldowns: boolean) => {
    if (keys.length === 0) return null;
    const activeModels = getPreferredModels(respectCooldowns && !params.ctx.generateFn);
    const max429PerModelTier = keys.length > 3 ? Math.max(3, Math.ceil(keys.length * 0.6)) : keys.length;

    for (const model of activeModels) {
      if (params.ctx.shouldAbort?.()) throw new Error("Ben job cancelled.");
      if (unavailableModels.has(model)) continue;

      const orderedKeysForModel = keyMultiplexer.rankCandidates(keys, model, "brain3:ben", respectCooldowns);
      if (orderedKeysForModel.length === 0) continue;

      let consecutiveQuotaFails = 0;
      for (const key of orderedKeysForModel) {
        if (params.ctx.shouldAbort?.()) throw new Error("Ben job cancelled.");
        const keyIdx = keys.indexOf(key);
        const mask = maskApiKey(key);
        const slotNum = baseSlot + Math.max(0, keyIdx);
        const releaseLease = keyMultiplexer.acquireSpecificLease("brain3:ben", key);
        let shouldBreakModelTier = false;
        let hitQuotaError = false;
        try {
          const res = await invokeWithTimeout(key, model);
          if (!params.ctx.generateFn) markBenModelHealthy(model);
          const tokensUsed = Number(res?.usageMetadata?.totalTokenCount) || 0;
          keyMultiplexer.reportSuccess(key, tokensUsed);
          if (params.ctx.activeKeyIndex !== keyIdx) {
            const prevSlot = baseSlot + (params.ctx.activeKeyIndex ?? 0);
            if (params.ctx.activeKeyIndex !== undefined) {
              params.ctx.logTrace?.("SLOT3_KEY_SWITCHED", {
                fromSlot: prevSlot,
                toSlot: slotNum,
                model,
                keyMask: mask
              });
            }
            params.ctx.activeKeyIndex = keyIdx;
          }
          return { res, modelUsed: model, keySlotUsed: slotNum };
        } catch (err: any) {
          lastErr = err;
          const { kind, cooldownMs } = keyMultiplexer.reportError(key, model, err);
          const msg = String(err?.message || err);
          if (!params.ctx.generateFn) {
            const demotedNow = recordBenModelFailure(model, kind, msg);
            if (demotedNow) {
              params.ctx.logTrace?.("SLOT3_MODEL_DEMOTED", { model, cooldownSec: Math.round(BEN_MODEL_DEMOTE_MS / 1000), reason: msg.slice(0, 120) });
              console.warn(`[Ben Failover] Demoting unresponsive model ${model} for ${Math.round(BEN_MODEL_DEMOTE_MS / 1000)}s after repeated timeouts/503s.`);
              shouldBreakModelTier = true;
            }
          }
          if (kind === "model_not_found") {
            unavailableModels.add(model);
            params.ctx.logTrace?.("SLOT3_KEY_FAILED", {
              slot: slotNum,
              model,
              reason: kind,
              keyMask: mask,
              error: msg.slice(0, 140)
            });
            shouldBreakModelTier = true;
          } else {
            params.ctx.logTrace?.("SLOT3_KEY_FAILED", {
              slot: slotNum,
              model,
              reason: kind,
              cooldownSec: Math.round(cooldownMs / 1000),
              keyMask: mask,
              error: msg.slice(0, 140)
            });
            console.warn(`[Ben Failover] Slot ${slotNum} (${mask}) on ${model} failed (${kind}: ${msg.slice(0, 120)}); rotating next healthy key/tier...`);
            if (kind === "rpm_quota" || kind === "rpd_quota") {
              hitQuotaError = true;
              consecutiveQuotaFails++;
            } else {
              consecutiveQuotaFails = 0;
            }
          }
        } finally {
          releaseLease();
        }
        if (shouldBreakModelTier) break;
        if (hitQuotaError) {
          if (consecutiveQuotaFails >= max429PerModelTier) {
            params.ctx.logTrace?.("SLOT3_429_CIRCUIT_BREAK", {
              model,
              consecutiveQuotaFails,
              totalPoolKeys: keys.length
            });
            break;
          }
          const abortedGap = await sleepWithAbort(350);
          if (abortedGap) throw new Error("Ben job cancelled.");
        }
      }
    }
    return null;
  };

  const firstAttempt = await tryLoop(true);
  if (firstAttempt) return firstAttempt;

  // Fallback to Ben's dedicated NVIDIA Nemotron API if configured as backup, then Groq ext_llm.
  if (!params.ctx.generateFn && !triedBenNvidia && isBenLlmConfigured()) {
    const nvidiaOut = await callBenNvidiaCompat({
      contents: params.contents,
      systemInstruction: params.systemInstruction,
      tools: params.tools
    });
    if (nvidiaOut) {
      params.ctx.logTrace?.("SLOT3_NVIDIA_FALLBACK", { model: nvidiaOut.modelUsed });
      console.log(`[Ben Failover] Gemini Slot 3+ unavailable; continued on Ben's NVIDIA ${nvidiaOut.modelUsed}.`);
      return { res: nvidiaOut.res, modelUsed: nvidiaOut.modelUsed, keySlotUsed: 0 };
    }
  }

  // Fallback to Groq (both RPM & RPD exhaustion) so Ben never stalls when all Gemini Slot 3+ keys are in cooldown.
  if (!params.ctx.generateFn && isExtLlmConfigured()) {
    const groqOut = await callExtLlmGeminiCompat({
      contents: params.contents,
      systemInstruction: params.systemInstruction,
      tools: params.tools
    });
    if (groqOut) {
      params.ctx.logTrace?.("SLOT3_GROQ_FALLBACK", { model: groqOut.modelUsed });
      console.log(`[Ben Failover] All Gemini Slot 3+ keys in cooldown; continued seamlessly on ${groqOut.modelUsed}.`);
      return { res: groqOut.res, modelUsed: groqOut.modelUsed, keySlotUsed: 0 };
    }
  }

  // During sustained 429/TPM backoff, wait quietly for the whole sliding window to drain
  // rather than waking early on 1 key and firing 40 retries.
  const quietPassFloors = [68_000, 78_000, 90_000];
  let notifiedRealBackoff = false;
  for (let pass = 0; pass < quietPassFloors.length; pass++) {
    if (params.ctx.shouldAbort?.()) throw new Error("Ben job cancelled.");
    const activeBackoffModels = getPreferredModels(!params.ctx.generateFn);
    const quietWaitMs = keyMultiplexer.getQuietPoolResetDelayMs(keys, activeBackoffModels, quietPassFloors[pass]);
    if (quietWaitMs === null) break;
    // On pass 0, if an unrelated key just became eligible (0ms), give a 2s breather;
    // on pass >= 1, a probe ALREADY failed so NEVER skip the full escalating quiet floor!
    const waitMs = (pass === 0 && quietWaitMs === 0)
      ? 2000
      : Math.max(quietWaitMs, quietPassFloors[pass]);
    const waitSec = Math.round(waitMs / 1000);
    params.ctx.logTrace?.("SLOT3_RPM_BACKOFF_WAIT", { pass: pass + 1, waitSec });
    if (!notifiedRealBackoff && waitSec >= 10) {
      notifiedRealBackoff = true;
      try { params.ctx.onBackoffWait?.({ pass: pass + 1, waitSec }); } catch {}
    }
    console.warn(`[Ben Failover] Rate/TPM bucket saturated; quiet sleep ${waitSec}s (pass ${pass + 1}/${quietPassFloors.length}) before gentle probe...`);
    const aborted = await sleepWithAbort(waitMs);
    if (aborted) throw new Error("Ben job cancelled.");

    // Clear soft cooldowns only on the final pass (if wall clock advanced, expired ones are already clear).
    if (pass === quietPassFloors.length - 1) {
      keyMultiplexer.clearSoftCooldowns();
    }

    // Gentle 1-key probe first so shared-project TPM buckets don't get slammed by 20 calls at once.
    const probeKey = keyMultiplexer.rankCandidates(keys, undefined, "brain3:ben", true)[0];
    if (probeKey) {
      const probeModels = getPreferredModels(!params.ctx.generateFn).filter((m) => !unavailableModels.has(m) && !keyMultiplexer.isInCooldown(probeKey, m));
      if (probeModels.length > 0) {
        const keyIdx = keys.indexOf(probeKey);
        const slotNum = baseSlot + Math.max(0, keyIdx);
        const mask = maskApiKey(probeKey);
        const releaseProbe = keyMultiplexer.acquireSpecificLease("brain3:ben", probeKey);
        let probeHitAuthOrKeySpecific = false;
        try {
          for (const model of probeModels) {
            if (params.ctx.shouldAbort?.()) throw new Error("Ben job cancelled.");
            try {
              const res = await invokeWithTimeout(probeKey, model);
              if (!params.ctx.generateFn) markBenModelHealthy(model);
              const probeTokens = Number(res?.usageMetadata?.totalTokenCount) || 0;
              keyMultiplexer.reportSuccess(probeKey, probeTokens);
              if (params.ctx.activeKeyIndex !== keyIdx) {
                const prevSlot = baseSlot + (params.ctx.activeKeyIndex ?? 0);
                if (params.ctx.activeKeyIndex !== undefined) {
                  params.ctx.logTrace?.("SLOT3_KEY_SWITCHED", {
                    fromSlot: prevSlot,
                    toSlot: slotNum,
                    model,
                    keyMask: mask
                  });
                }
                params.ctx.activeKeyIndex = keyIdx;
              }
              return { res, modelUsed: model, keySlotUsed: slotNum };
            } catch (err: any) {
              lastErr = err;
              const { kind } = keyMultiplexer.reportError(probeKey, model, err);
              params.ctx.logTrace?.("SLOT3_KEY_FAILED", {
                slot: slotNum,
                model,
                reason: kind,
                keyMask: mask,
                error: String(err?.message || err).slice(0, 140)
              });
              if (kind === "model_not_found") {
                unavailableModels.add(model);
                continue;
              }
              if (kind === "auth") {
                probeHitAuthOrKeySpecific = true;
                break;
              }
            }
          }
        } finally {
          releaseProbe();
        }
        // Only fan out to remaining keys if this single key hit auth, or on final pass recovery.
        if (probeHitAuthOrKeySpecific || pass === quietPassFloors.length - 1) {
          const retryAttempt = await tryLoop(true);
          if (retryAttempt) return retryAttempt;
        }
      }
    }
  }

  throw lastErr || new Error("All Ben reserve keys and Gemini models failed.");
}

async function generateTextNoToolsWithFallback(
  ctx: BenFailoverContext,
  models: string[],
  contents: any[],
  systemInstruction?: string
): Promise<{ text: string; modelUsed: string; keySlotUsed: number }> {
  const { res, modelUsed, keySlotUsed } = await callBenGeminiWithFailover({ ctx, models, contents, systemInstruction });
  return { text: String(res?.text || "").trim(), modelUsed, keySlotUsed };
}

async function inspectMediaWithGemini(
  ctx: BenFailoverContext,
  models: string[],
  absPath: string,
  question: string
): Promise<{ ok: boolean; path: string; mime_type?: string; size_bytes?: number; model_used?: string; analysis?: string; error?: string }> {
  if (!absPath || !fs.existsSync(absPath)) {
    return { ok: false, path: absPath, error: `Media file not found: ${absPath}` };
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    return { ok: false, path: absPath, error: `Not a file: ${absPath}` };
  }
  const MAX_BYTES = 12 * 1024 * 1024;
  if (stat.size > MAX_BYTES) {
    return { ok: false, path: absPath, error: `File size ${(stat.size / (1024 * 1024)).toFixed(1)}MB exceeds 12MB inline multimodal limit.` };
  }
  const mimeType = resolveMediaMime(absPath);
  if (!mimeType) {
    return { ok: false, path: absPath, error: `Unsupported media extension '${path.extname(absPath)}'. Supported: png, jpg, webp, gif, pdf, mp3, wav, ogg, m4a, aac, flac.` };
  }
  const data = fs.readFileSync(absPath).toString("base64");
  const prompt = question.trim() || "Inspect this file thoroughly. Describe exact visual details, layout/UI issues, errors, diagrams, text, or audio content concisely and accurately.";
  const { text, modelUsed } = await generateTextNoToolsWithFallback(
    ctx,
    models,
    [{ role: "user", parts: [{ inlineData: { mimeType, data } }, { text: prompt }] }],
    "You are a precise multimodal analyst. Report only what is directly visible or audible in the file."
  );
  return {
    ok: true,
    path: absPath,
    mime_type: mimeType,
    size_bytes: stat.size,
    model_used: modelUsed,
    analysis: text || "(Empty analysis returned.)"
  };
}

function findLocalBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH || "",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium"
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "169.254.169.254" || h === "metadata.google.internal" || h.startsWith("169.254.");
}

interface BrowserSessionEntry {
  sessionId: string;
  browser: Awaited<ReturnType<typeof puppeteer.launch>>;
  page: any;
  consoleErrors: string[];
  pageErrors: string[];
  requestFailures: string[];
  headless: boolean;
  lastUsedAt: number;
}

const browserSessions = new Map<string, BrowserSessionEntry>();
const BROWSER_SESSION_IDLE_MS = 10 * 60 * 1000;
let browserExitHookRegistered = false;

async function closeBrowserEntrySafely(entry: BrowserSessionEntry): Promise<void> {
  const proc = (() => {
    try { return entry.browser?.process?.(); } catch { return null; }
  })();
  try {
    await Promise.race([
      entry.browser.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 2500))
    ]);
  } catch {}
  if (proc?.pid) {
    killProcessTreeSync(proc.pid);
  }
}

async function cleanupActiveBenResources(): Promise<{ closedBrowsers: number; stoppedProcesses: number }> {
  let closedBrowsers = 0;
  let stoppedProcesses = 0;

  const entries = Array.from(browserSessions.entries());
  browserSessions.clear();
  for (const [, entry] of entries) {
    closedBrowsers++;
    await closeBrowserEntrySafely(entry);
  }

  for (const entry of bgProcesses.values()) {
    if (entry.alive && entry.pid) {
      stoppedProcesses++;
      killProcessTreeSync(entry.pid);
      entry.alive = false;
    }
  }

  return { closedBrowsers, stoppedProcesses };
}

function registerBrowserExitHook() {
  if (browserExitHookRegistered) return;
  browserExitHookRegistered = true;
  process.once("exit", () => {
    for (const s of browserSessions.values()) {
      try {
        const pid = s.browser?.process?.()?.pid;
        if (pid) killProcessTreeSync(pid);
        else s.browser.close().catch(() => {});
      } catch {}
    }
    browserSessions.clear();
  });
}

function isBrowserSessionAlive(entry: BrowserSessionEntry): boolean {
  try {
    if (entry.browser && entry.browser.connected === false) return false;
    if (entry.page && typeof entry.page.isClosed === "function" && entry.page.isClosed()) return false;
    return true;
  } catch {
    return false;
  }
}

async function pruneIdleBrowserSessions() {
  const now = Date.now();
  for (const [id, entry] of browserSessions.entries()) {
    if (!isBrowserSessionAlive(entry) || now - entry.lastUsedAt > BROWSER_SESSION_IDLE_MS) {
      browserSessions.delete(id);
      await closeBrowserEntrySafely(entry);
    }
  }
}

function resolveBrowserTargetUrl(rawUrl: string, appRoot: string): { ok: true; url: string } | { ok: false; error: string } {
  let targetUrl = String(rawUrl || "").trim();
  if (!targetUrl) return { ok: false, error: "url (or local .html file path) is required." };
  if (!/^(https?|file):\/\//i.test(targetUrl)) {
    const absLocal = resolvePathAgainstRoot(targetUrl, appRoot);
    if (!fs.existsSync(absLocal)) {
      return { ok: false, error: `Local HTML file not found: ${absLocal}` };
    }
    targetUrl = pathToFileURL(absLocal).href;
  }
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { ok: false, error: `Invalid URL: ${targetUrl}` };
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    return { ok: false, error: `Unsupported protocol: ${parsed.protocol}` };
  }
  if (parsed.protocol !== "file:" && isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, error: "Blocked metadata host." };
  }
  return { ok: true, url: targetUrl };
}

async function inspectBrowserPageState(
  ctx: BenFailoverContext,
  models: string[],
  page: any,
  logs: { consoleErrors: string[]; pageErrors: string[]; requestFailures: string[] },
  opts: {
    actionsJson?: string;
    question?: string;
    visualCheck?: boolean;
    viewportWidth?: number;
    viewportHeight?: number;
    navigateUrl?: string;
  }
): Promise<any> {
  const width = Math.min(Math.max(Number(opts.viewportWidth) || 1280, 320), 1920);
  const height = Math.min(Math.max(Number(opts.viewportHeight) || 800, 320), 1200);
  await page.setViewport({ width, height });

  if (opts.navigateUrl) {
    await page.goto(opts.navigateUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 450));
  }

  let parsedActions: Array<{ type: string; selector?: string; text?: string; ms?: number; script?: string }> = [];
  if (opts.actionsJson && opts.actionsJson.trim()) {
    try {
      const raw = JSON.parse(opts.actionsJson);
      if (Array.isArray(raw)) parsedActions = raw.slice(0, 20);
    } catch {
      return { ok: false, error: "Invalid JSON in actions_json." };
    }
  }

  const actionResults: Array<{ step: number; action: string; ok: boolean; detail?: string }> = [];
  for (let i = 0; i < parsedActions.length; i++) {
    const act = parsedActions[i];
    const actType = String(act?.type || "").toLowerCase();
    try {
      if (actType === "click" && act.selector) {
        await page.waitForSelector(act.selector, { timeout: 4000 });
        await page.click(act.selector);
        actionResults.push({ step: i + 1, action: `click(${act.selector})`, ok: true });
      } else if (actType === "type" && act.selector) {
        await page.waitForSelector(act.selector, { timeout: 4000 });
        await page.type(act.selector, String(act.text ?? ""));
        actionResults.push({ step: i + 1, action: `type(${act.selector})`, ok: true });
      } else if (actType === "wait") {
        const waitMs = Math.min(Math.max(Number(act.ms) || 300, 50), 5000);
        await new Promise((r) => setTimeout(r, waitMs));
        actionResults.push({ step: i + 1, action: `wait(${waitMs})`, ok: true });
      } else if (actType === "eval" && act.script) {
        const evalOut = await page.evaluate((code: string) => {
          // eslint-disable-next-line no-eval
          return (0, eval)(code);
        }, String(act.script));
        actionResults.push({ step: i + 1, action: "eval", ok: true, detail: JSON.stringify(evalOut ?? null).slice(0, 300) });
      } else {
        actionResults.push({ step: i + 1, action: actType || "unknown", ok: false, detail: "Unsupported action or missing selector." });
      }
      await new Promise((r) => setTimeout(r, 150));
    } catch (actErr: any) {
      actionResults.push({ step: i + 1, action: actType, ok: false, detail: String(actErr?.message || actErr).slice(0, 200) });
    }
  }

  const domSnapshot = await page.evaluate(() => {
    const docEl = document.documentElement;
    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2500);
    const buttons = Array.from(document.querySelectorAll("button, a, input, select, [role='button']"));
    let zeroSizeInteractive = 0;
    const interactiveSample = buttons.slice(0, 15).map((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (style.display !== "none" && style.visibility !== "hidden" && (rect.width === 0 || rect.height === 0)) {
        zeroSizeInteractive++;
      }
      return {
        tag: el.tagName.toLowerCase(),
        id: (el as HTMLElement).id || undefined,
        text: ((el as HTMLElement).innerText || (el as HTMLInputElement).value || "").trim().slice(0, 40)
      };
    });
    return {
      currentUrl: window.location.href,
      title: document.title || "",
      horizontalOverflow: docEl ? docEl.scrollWidth > window.innerWidth + 2 : false,
      interactiveCount: buttons.length,
      zeroSizeInteractive,
      interactiveSample,
      bodyText
    };
  });

  const shotsDir = path.join(DATA_DIR, "agent_screenshots");
  fs.mkdirSync(shotsDir, { recursive: true });
  try {
    const existing = fs.readdirSync(shotsDir)
      .filter((f) => f.endsWith(".png"))
      .map((f) => ({ f, m: fs.statSync(path.join(shotsDir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const old of existing.slice(24)) {
      fs.unlinkSync(path.join(shotsDir, old.f));
    }
  } catch {}
  const screenshotPath = path.join(shotsDir, `ui_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: false });

  let visualAnalysis: string | undefined;
  if (opts.visualCheck !== false) {
    const visPrompt = opts.question?.trim() || "Inspect this rendered web UI screenshot carefully: report visual appearance, layout alignment, overlaps, cut-off controls, contrast/readability, and current UI state.";
    const visRes = await inspectMediaWithGemini(ctx, models, screenshotPath, visPrompt);
    visualAnalysis = visRes.ok ? visRes.analysis : `Visual inspection error: ${visRes.error}`;
  }

  return {
    ok: true,
    url: domSnapshot.currentUrl,
    title: domSnapshot.title,
    console_errors: logs.consoleErrors.slice(-15),
    page_errors: logs.pageErrors.slice(-15),
    request_failures: logs.requestFailures.slice(-15),
    layout_check: {
      viewport: `${width}x${height}`,
      horizontal_overflow: domSnapshot.horizontalOverflow,
      interactive_count: domSnapshot.interactiveCount,
      zero_size_interactive: domSnapshot.zeroSizeInteractive
    },
    interactive_sample: domSnapshot.interactiveSample,
    action_results: actionResults,
    visible_text: domSnapshot.bodyText,
    screenshot_path: screenshotPath,
    ...(visualAnalysis ? { visual_analysis: visualAnalysis } : {})
  };
}

async function inspectWebUiWithPuppeteer(
  ctx: BenFailoverContext,
  models: string[],
  params: {
    action?: string;
    sessionId?: string;
    url?: string;
    appRoot: string;
    actionsJson?: string;
    question?: string;
    visualCheck?: boolean;
    headless?: boolean;
    useProfile?: boolean;
    viewportWidth?: number;
    viewportHeight?: number;
  }
): Promise<any> {
  registerBrowserExitHook();
  await pruneIdleBrowserSessions();

  const action = String(params.action || "one_shot").trim().toLowerCase();

  if (action === "list") {
    return {
      ok: true,
      sessions: Array.from(browserSessions.values()).map((s) => ({
        session_id: s.sessionId,
        headless: s.headless,
        url: s.page?.url?.() || "",
        last_used_at: new Date(s.lastUsedAt).toISOString()
      }))
    };
  }

  if (action === "close") {
    const sid = String(params.sessionId || "").trim();
    const entry = browserSessions.get(sid);
    if (!entry) return { ok: false, error: `Browser session '${sid}' not found.` };
    browserSessions.delete(sid);
    await closeBrowserEntrySafely(entry);
    return { ok: true, closed: true, session_id: sid };
  }

  if (action === "step") {
    const sid = String(params.sessionId || "").trim();
    const entry = browserSessions.get(sid);
    if (!entry) return { ok: false, error: `Browser session '${sid}' not found (it may have timed out or closed).` };
    if (!isBrowserSessionAlive(entry)) {
      browserSessions.delete(sid);
      await closeBrowserEntrySafely(entry);
      return { ok: false, error: `Browser session '${sid}' was closed or disconnected.` };
    }
    entry.lastUsedAt = Date.now();
    let navigateUrl: string | undefined;
    if (params.url && params.url.trim()) {
      const resolved = resolveBrowserTargetUrl(params.url, params.appRoot);
      if (!resolved.ok) return resolved;
      navigateUrl = resolved.url;
    }
    const report = await inspectBrowserPageState(ctx, models, entry.page, entry, {
      actionsJson: params.actionsJson,
      question: params.question,
      visualCheck: params.visualCheck,
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight,
      navigateUrl
    });
    return { ...report, session_id: sid, session_open: true };
  }

  const exe = findLocalBrowserExecutable();
  if (!exe) {
    return { ok: false, error: "No local Chrome/Edge executable found for Puppeteer." };
  }
  const resolved = resolveBrowserTargetUrl(String(params.url || ""), params.appRoot);
  if (!resolved.ok) return resolved;

  if (action === "open" && browserSessions.size >= 2) {
    return { ok: false, error: "Max 2 concurrent persistent browser sessions reached. Close an old session_id first." };
  }

  const launchOpts: any = {
    executablePath: exe,
    headless: params.headless !== false,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  };
  if (params.useProfile) {
    const profileDir = path.join(DATA_DIR, "agent_browser_profile");
    fs.mkdirSync(profileDir, { recursive: true });
    launchOpts.userDataDir = profileDir;
  }

  const browser = await puppeteer.launch(launchOpts);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const requestFailures: string[] = [];

  try {
    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300));
    });
    page.on("pageerror", (err: any) => {
      pageErrors.push(String(err?.message || err).slice(0, 300));
    });
    page.on("requestfailed", (req: any) => {
      requestFailures.push(`${req.url()} (${req.failure()?.errorText || "failed"})`.slice(0, 250));
    });

    const report = await inspectBrowserPageState(
      ctx,
      models,
      page,
      { consoleErrors, pageErrors, requestFailures },
      {
        actionsJson: params.actionsJson,
        question: params.question,
        visualCheck: params.visualCheck,
        viewportWidth: params.viewportWidth,
        viewportHeight: params.viewportHeight,
        navigateUrl: resolved.url
      }
    );

    if (action === "open") {
      const sessionId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      browserSessions.set(sessionId, {
        sessionId,
        browser,
        page,
        consoleErrors,
        pageErrors,
        requestFailures,
        headless: launchOpts.headless,
        lastUsedAt: Date.now()
      });
      return { ...report, session_id: sessionId, session_open: true };
    }

    await browser.close().catch(() => {});
    return report;
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

interface BgProcessEntry {
  procId: string;
  label: string;
  command: string;
  cwd: string;
  pid: number;
  alive: boolean;
  exitCode: number | null;
  startedAt: string;
  output: string;
  child: ReturnType<typeof spawn>;
}

const bgProcesses = new Map<string, BgProcessEntry>();
let bgExitHookRegistered = false;

function killProcessTreeSync(pid: number) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 4000 });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {}
}

function isDirectShellWriteToMeeraSource(commandOrScript: string, appRoot?: string, cwd?: string): boolean {
  const text = String(commandOrScript || "");
  if (appRoot && cwd && isPathInsideRoot(cwd, appRoot)) {
    return true;
  }
  if (!appRoot) return false;
  const escapedRoot = path.resolve(appRoot).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionsAppRoot = new RegExp(escapedRoot, "i").test(text);
  const inAppRootCwd = !cwd || isPathInsideRoot(cwd, appRoot);
  const hasMeeraSourceTarget = inAppRootCwd && /(?:>|Set-Content|Add-Content|Out-File)\s+['"]?(?:[^'"]*[\\/])?(server|renderer|electron|WhatsApp_MCP_New|dist|scripts)[\\/]/i.test(text);
  if (hasMeeraSourceTarget) return true;
  if (!mentionsAppRoot) return false;
  const hasMutatingOp = /(?:>|>>|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|-OutFile\b|\b(?:del|erase|rmdir|rd|rm|mv|cp|dotnet\s+new|npm\s+init|git\s+(?:checkout|reset|clean|restore))\b)/i.test(text);
  return hasMutatingOp;
}

async function manageBackgroundProcess(
  params: {
    action: string;
    command?: string;
    cwd?: string;
    label?: string;
    proc_id?: string;
    input?: string;
    append_newline?: boolean;
    wait_ms?: number;
  },
  appRoot: string
): Promise<any> {
  if (!bgExitHookRegistered) {
    bgExitHookRegistered = true;
    process.once("exit", () => {
      for (const entry of bgProcesses.values()) {
        if (entry.alive && entry.pid) killProcessTreeSync(entry.pid);
      }
    });
  }

  const action = String(params.action || "list").trim().toLowerCase();
  if (action === "list") {
    return {
      ok: true,
      processes: Array.from(bgProcesses.values()).map((p) => ({
        proc_id: p.procId,
        label: p.label,
        pid: p.pid,
        alive: p.alive,
        exit_code: p.exitCode,
        started_at: p.startedAt,
        cwd: p.cwd
      }))
    };
  }

  if (action === "logs" || action === "status") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    return {
      ok: true,
      proc_id: entry.procId,
      label: entry.label,
      pid: entry.pid,
      alive: entry.alive,
      exit_code: entry.exitCode,
      cwd: entry.cwd,
      output_tail: entry.output.slice(-4000)
    };
  }

  if (action === "send_input") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    if (!entry.alive || !entry.child.stdin || entry.child.stdin.destroyed || !entry.child.stdin.writable) {
      return { ok: false, error: `Background process '${entry.procId}' is not accepting stdin input (alive=${entry.alive}).` };
    }
    const rawInput = String(params.input ?? "");
    const payload = params.append_newline === false ? rawInput : `${rawInput}\n`;
    try {
      entry.child.stdin.write(payload);
    } catch (stdinErr: any) {
      return { ok: false, error: `Failed writing to stdin (${entry.procId}): ${stdinErr?.message || stdinErr}` };
    }
    const waitMs = Math.min(Math.max(Number(params.wait_ms) || 800, 150), 5000);
    await new Promise((r) => setTimeout(r, waitMs));
    return {
      ok: true,
      sent: true,
      proc_id: entry.procId,
      alive: entry.alive,
      exit_code: entry.exitCode,
      output_tail: entry.output.slice(-4000)
    };
  }

  if (action === "stop") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    if (entry.alive && entry.pid) {
      if (process.platform === "win32") {
        await runCommandChecked("taskkill", ["/PID", String(entry.pid), "/T", "/F"], appRoot, 5000);
      } else {
        try { entry.child.kill("SIGTERM"); } catch {}
      }
      entry.alive = false;
    }
    return {
      ok: true,
      stopped: true,
      proc_id: entry.procId,
      pid: entry.pid,
      output_tail: entry.output.slice(-2000)
    };
  }

  if (action === "start") {
    const cmdText = String(params.command || "").trim();
    if (!cmdText) return { ok: false, error: "command is required for action='start'." };
    const defaultSafeCwd = getExternalSafeWorkspaceRoot();
    fs.mkdirSync(defaultSafeCwd, { recursive: true });
    const workDir = params.cwd ? resolvePathAgainstRoot(params.cwd, defaultSafeCwd) : defaultSafeCwd;
    if (isDirectShellWriteToMeeraSource(cmdText, appRoot, workDir)) {
      return { ok: false, blocked: true, error: "Direct shell writes into MEERA source directories are blocked; use propose_meera_update instead." };
    }
    const activeCount = Array.from(bgProcesses.values()).filter((p) => p.alive).length;
    if (activeCount >= 6) {
      return { ok: false, error: "Max 6 concurrent background processes reached. Stop an unused process first." };
    }
    if (bgProcesses.size >= 12) {
      for (const [k, v] of bgProcesses.entries()) {
        if (!v.alive) {
          bgProcesses.delete(k);
          break;
        }
      }
    }

    if (!fs.existsSync(workDir)) {
      return { ok: false, error: `Working directory does not exist: ${workDir}` };
    }
    const procId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.VSCODE_DEV;
    const child = spawn(cmdText, [], { cwd: workDir, shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: childEnv });

    const entry: BgProcessEntry = {
      procId,
      label: String(params.label || cmdText.slice(0, 48)).trim(),
      command: cmdText,
      cwd: workDir,
      pid: child.pid || 0,
      alive: Boolean(child.pid),
      exitCode: null,
      startedAt: new Date().toISOString(),
      output: "",
      child
    };
    const appendChunk = (chunk: any) => {
      entry.output += String(chunk || "");
      if (entry.output.length > 12000) entry.output = entry.output.slice(-10000);
    };
    child.stdin?.on("error", (err) => {
      appendChunk(`\n[stdin error] ${err?.message || err}`);
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.on("exit", (code) => {
      entry.alive = false;
      entry.exitCode = code;
    });
    child.on("error", (err) => {
      entry.alive = false;
      appendChunk(`\n[spawn error] ${err?.message || err}`);
    });
    bgProcesses.set(procId, entry);

    const waitMs = Math.min(Math.max(Number(params.wait_ms) || 1500, 300), 5000);
    await new Promise((r) => setTimeout(r, waitMs));
    return {
      ok: true,
      proc_id: entry.procId,
      label: entry.label,
      pid: entry.pid,
      alive: entry.alive,
      exit_code: entry.exitCode,
      cwd: entry.cwd,
      output_tail: entry.output.slice(-3000)
    };
  }

  return { ok: false, error: `Unknown action '${action}'. Use start, list, logs, status, or stop.` };
}

interface RecycledItemEntry {
  recycle_id: string;
  name: string;
  original_path: string;
  size_bytes: number;
  deleted_at: string;
  deleted_ms: number;
  is_dir: boolean;
  meta_path: string;
  payload_path: string;
}

function windowsFiletimeToDate(filetime: bigint): Date {
  const EPOCH_DIFF = 116444736000000000n;
  const ms = Number((filetime - EPOCH_DIFF) / 10000n);
  return Number.isFinite(ms) ? new Date(ms) : new Date(0);
}

function scanWindowsRecycleBin(query = ""): RecycledItemEntry[] {
  if (process.platform !== "win32") return [];
  const items: RecycledItemEntry[] = [];
  const q = String(query || "").trim().toLowerCase();

  for (let code = 67; code <= 90; code++) {
    const drive = String.fromCharCode(code);
    const binRoot = `${drive}:\\$Recycle.Bin`;
    if (!fs.existsSync(binRoot)) continue;
    let sids: string[] = [];
    try {
      sids = fs.readdirSync(binRoot);
    } catch {
      continue;
    }
    for (const sid of sids) {
      const sidDir = path.join(binRoot, sid);
      let files: string[] = [];
      try {
        files = fs.readdirSync(sidDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.startsWith("$I")) continue;
        const metaPath = path.join(sidDir, file);
        const payloadName = "$R" + file.slice(2);
        const payloadPath = path.join(sidDir, payloadName);
        if (!fs.existsSync(payloadPath)) continue;
        try {
          const buf = fs.readFileSync(metaPath);
          if (buf.length < 28) continue;
          const version = Number(buf.readBigInt64LE(0));
          const sizeBytes = Number(buf.readBigUInt64LE(8));
          const deletedDate = windowsFiletimeToDate(buf.readBigInt64LE(16));
          let originalPath = "";
          if (version === 2 && buf.length >= 28) {
            const charLen = buf.readUInt32LE(24);
            const byteEnd = Math.min(buf.length, 28 + charLen * 2);
            originalPath = buf.subarray(28, byteEnd).toString("utf16le").replace(/\0+$/g, "");
          } else if (version === 1) {
            originalPath = buf.subarray(24, Math.min(buf.length, 544)).toString("utf16le").split("\0")[0];
          }
          if (!originalPath) continue;
          if (q && !originalPath.toLowerCase().includes(q) && !file.toLowerCase().includes(q)) continue;
          let isDir = false;
          try { isDir = fs.statSync(payloadPath).isDirectory(); } catch {}
          items.push({
            recycle_id: file,
            name: path.basename(originalPath),
            original_path: originalPath,
            size_bytes: sizeBytes,
            deleted_at: deletedDate.toISOString(),
            deleted_ms: deletedDate.getTime(),
            is_dir: isDir,
            meta_path: metaPath,
            payload_path: payloadPath
          });
        } catch {}
      }
    }
  }

  return items.sort((a, b) => b.deleted_ms - a.deleted_ms);
}

async function recoverRecycleBinAction(
  params: { action: string; query?: string; recycle_id?: string; restore_to?: string; limit?: number },
  workingDir: string
): Promise<any> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Windows Recycle Bin recovery is supported on Windows hosts only." };
  }
  const rawAction = String(params.action || "list").trim().toLowerCase();
  const action =
    rawAction === "restore" || (rawAction === "recover" && Boolean(params.recycle_id || params.query))
      ? "restore"
      : (!rawAction || rawAction === "list" || rawAction === "recover_recycle_bin" || rawAction === "search" || rawAction === "find" || rawAction === "check")
        ? "list"
        : rawAction;

  if (action === "list") {
    const cap = Math.min(Math.max(1, Number(params.limit) || 20), 50);
    const items = scanWindowsRecycleBin(params.query || "");
    return {
      ok: true,
      total_matches: items.length,
      items: items.slice(0, cap).map((x) => ({
        recycle_id: x.recycle_id,
        name: x.name,
        original_path: x.original_path,
        size_bytes: x.size_bytes,
        is_dir: x.is_dir,
        deleted_at: x.deleted_at
      }))
    };
  }

  if (action === "restore") {
    const rid = String(params.recycle_id || "").trim();
    const query = String(params.query || "").trim();
    if (!rid && !query) {
      return { ok: false, error: "Pass recycle_id or query (file name/path) to restore." };
    }
    const all = scanWindowsRecycleBin("");
    let match: RecycledItemEntry | undefined;
    if (rid) {
      match = all.find((x) => x.recycle_id.toLowerCase() === rid.toLowerCase());
      if (!match) return { ok: false, error: `Recycle Bin item '${rid}' not found.` };
    } else {
      const ql = query.toLowerCase();
      const exact = all.filter((x) => x.name.toLowerCase() === ql || x.original_path.toLowerCase() === ql);
      const candidates = exact.length > 0 ? exact : all.filter((x) => x.original_path.toLowerCase().includes(ql));
      if (candidates.length === 0) {
        return { ok: false, error: `No deleted item matching '${query}' found in Recycle Bin.` };
      }
      if (candidates.length > 1 && exact.length !== 1) {
        return {
          ok: false,
          ambiguous: true,
          error: `Multiple deleted items match '${query}'. Pass exact recycle_id to restore cleanly.`,
          matches: candidates.slice(0, 8).map((x) => ({
            recycle_id: x.recycle_id,
            name: x.name,
            original_path: x.original_path,
            deleted_at: x.deleted_at
          }))
        };
      }
      match = candidates[0];
    }

    const destPath = params.restore_to && params.restore_to.trim()
      ? resolvePathAgainstRoot(params.restore_to.trim(), workingDir)
      : match.original_path;
    if (fs.existsSync(destPath)) {
      return {
        ok: false,
        conflict: true,
        error: `Destination already exists: '${destPath}'. Pass restore_to with a new path to avoid overwriting.`,
        recycle_id: match.recycle_id
      };
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try {
      fs.renameSync(match.payload_path, destPath);
    } catch {
      if (match.is_dir) {
        fs.cpSync(match.payload_path, destPath, { recursive: true });
        fs.rmSync(match.payload_path, { recursive: true, force: true });
      } else {
        fs.copyFileSync(match.payload_path, destPath);
        fs.unlinkSync(match.payload_path);
      }
    }
    try { fs.unlinkSync(match.meta_path); } catch {}

    return {
      ok: true,
      restored: true,
      recycle_id: match.recycle_id,
      original_path: match.original_path,
      restored_to: destPath,
      size_bytes: match.size_bytes,
      deleted_at: match.deleted_at
    };
  }

  return { ok: false, error: `Unknown action '${action}'. Use list or restore.` };
}

export async function fetchPublicWebPage(rawUrl: string, maxChars = 10000): Promise<{ ok: boolean; url?: string; contentType?: string; text?: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, error: "Invalid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http/https URLs are supported." };
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "Access to private/loopback addresses is blocked." };
  }
  try {
    const resp = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(12000),
      headers: { "User-Agent": "MEERA-Engineer/1.0" }
    });
    if (!resp.ok) {
      return { ok: false, url: parsed.toString(), error: `HTTP ${resp.status} ${resp.statusText}` };
    }
    const ctype = String(resp.headers.get("content-type") || "text/plain");
    let body = await resp.text();
    if (/text\/html|application\/xhtml/i.test(ctype)) {
      body = body
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
    }
    const cap = Math.min(Math.max(Number(maxChars) || 10000, 1000), 20000);
    return {
      ok: true,
      url: parsed.toString(),
      contentType: ctype,
      text: body.length > cap ? `${body.slice(0, cap)}\n...[truncated]` : body
    };
  } catch (err: any) {
    return { ok: false, url: parsed.toString(), error: err?.message || String(err) };
  }
}

export async function discoverInstalledPcTools(): Promise<{ installed: Array<{ name: string; path: string }>; missing: string[] }> {
  const installed: Array<{ name: string; path: string }> = [];
  const missing: string[] = [];
  const lookupCmd = process.platform === "win32" ? "where.exe" : "which";
  for (const tool of PC_CLI_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(lookupCmd, [tool], { windowsHide: true, timeout: 2500 });
      const firstLine = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
      if (firstLine) {
        installed.push({ name: tool, path: firstLine });
        continue;
      }
    } catch {}
    missing.push(tool);
  }
  return { installed, missing };
}

const PROTECTED_MEERA_ROOT_ITEMS = new Set([
  "server",
  "renderer",
  "electron",
  "whatsapp_mcp_new",
  "scripts",
  "dist",
  "package.json",
  "package-lock.json",
  "tsconfig.json"
]);

export interface Slot3StagedEdit {
  action: "edit" | "write";
  path: string;
  target?: string;
  replacement?: string;
  content?: string;
}

export interface Slot3Checkpoint {
  workingDir: string;
  phase: number;
  completedSteps: string[];
  filesTouched: string[];
  remainingWork: string;
  autoApplyAfterVerify?: boolean;
  continuousLoop?: boolean;
}

/**
 * Rolling TPM compaction for Ben's conversation history: keeps initial goal (index 0) and
 * the latest `keepRecentTurns` full exchanges intact, while shrinking older bloated tool
 * outputs/long texts into brief stubs preserving exact functionCall/functionResponse pairing.
 */
export function compactBenContents(contents: any[], keepRecentTurns = 3): any[] {
  const tailCount = Math.max(2, keepRecentTurns * 2);
  if (!Array.isArray(contents) || contents.length <= 1 + tailCount) return contents;
  const cutoff = contents.length - tailCount;
  return contents.map((turn, idx) => {
    if (idx === 0 || idx >= cutoff || !turn || !Array.isArray(turn.parts)) return turn;
    const compactedParts = turn.parts.map((part: any) => {
      if (!part || typeof part !== "object") return part;
      if (part.functionResponse && part.functionResponse.response) {
        const respOut = part.functionResponse.response.output;
        let serialized = "";
        try { serialized = JSON.stringify(respOut); } catch {}
        if (serialized.length <= 180) return part;
        return {
          functionResponse: {
            name: part.functionResponse.name,
            response: {
              output: {
                compacted: true,
                summary: serialized.slice(0, 120) + "... [earlier tool output compacted to save TPM tokens]"
              }
            }
          }
        };
      }
      if (part.functionCall && part.functionCall.args && typeof part.functionCall.args === "object") {
        let mutated = false;
        const compactArgs: Record<string, any> = {};
        for (const [k, v] of Object.entries(part.functionCall.args)) {
          if (typeof v === "string" && v.length > 260) {
            compactArgs[k] = v.slice(0, 140) + "... [compacted]";
            mutated = true;
          } else {
            compactArgs[k] = v;
          }
        }
        return mutated ? { ...part, functionCall: { ...part.functionCall, args: compactArgs } } : part;
      }
      if (typeof part.text === "string" && part.text.length > 240) {
        return { ...part, text: part.text.slice(0, 160) + "... [compacted]" };
      }
      return part;
    });
    return { ...turn, parts: compactedParts };
  });
}

export interface Slot3JobRecord {
  jobId: string;
  goal: string;
  mode: "deep" | "fast";
  status: "running" | "completed" | "awaiting_approval" | "paused_checkpoint" | "interrupted" | "cancelled" | "failed";
  phase?: number;
  parentJobId?: string;
  autoApplyAfterVerify?: boolean;
  continuousLoop?: boolean;
  appliedProposalId?: string;
  rolledBackProposalId?: string;
  startedAt: string;
  finishedAt?: string;
  steps: string[];
  summary?: string;
  proposalId?: string;
  checkpoint?: Slot3Checkpoint;
  error?: string;
}

const slot3Jobs: Slot3JobRecord[] = [];
const cancelledJobIds = new Set<string>();
let slot3QueueDeep: Promise<void> = Promise.resolve();
let slot3QueueFast: Promise<void> = Promise.resolve();

function jobRecordToDb(job: Slot3JobRecord): AgentJobDbRecord {
  return {
    job_id: job.jobId,
    goal: job.goal,
    mode: job.mode,
    status: job.status,
    phase: job.phase || 1,
    parent_job_id: job.parentJobId || "",
    started_at: job.startedAt,
    finished_at: job.finishedAt || "",
    steps_json: JSON.stringify(job.steps || []),
    summary: job.summary || "",
    proposal_id: job.proposalId || "",
    checkpoint_json: job.checkpoint ? JSON.stringify(job.checkpoint) : "",
    error: job.error || "",
    updated_at: new Date().toISOString()
  };
}

function dbToJobRecord(row: AgentJobDbRecord): Slot3JobRecord {
  let steps: string[] = [];
  let checkpoint: Slot3Checkpoint | undefined;
  try { steps = JSON.parse(row.steps_json || "[]"); } catch {}
  try { if (row.checkpoint_json) checkpoint = JSON.parse(row.checkpoint_json); } catch {}
  return {
    jobId: row.job_id,
    goal: row.goal,
    mode: row.mode === "fast" ? "fast" : "deep",
    status: (row.status as Slot3JobRecord["status"]) || "completed",
    phase: Number(row.phase) || 1,
    ...(row.parent_job_id ? { parentJobId: row.parent_job_id } : {}),
    ...(checkpoint?.autoApplyAfterVerify ? { autoApplyAfterVerify: true } : {}),
    ...(checkpoint?.continuousLoop ? { continuousLoop: true } : {}),
    startedAt: row.started_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    steps: Array.isArray(steps) ? steps : [],
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.proposal_id ? { proposalId: row.proposal_id } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    ...(row.error ? { error: row.error } : {})
  };
}

async function persistSlot3Job(job: Slot3JobRecord): Promise<void> {
  try {
    await dbUpsertAgentJob(jobRecordToDb(job));
  } catch (err) {
    console.warn("[Ben Jobs] Failed persisting job to SQLite:", err);
  }
}

export async function initSlot3JobsOnStartup(): Promise<{ interruptedCount: number; hydratedCount: number }> {
  const interruptedCount = await dbMarkStaleRunningAgentJobsInterrupted().catch(() => 0);
  const rows = await dbListAgentJobs(25).catch(() => []);
  slot3Jobs.length = 0;
  for (const row of rows.reverse()) {
    slot3Jobs.push(dbToJobRecord(row));
  }
  for (const job of slot3Jobs) {
    if ((job.status === "completed" || job.status === "awaiting_approval") && job.parentJobId) {
      await completeSupersededParentChain(job);
    }
  }
  return { interruptedCount, hydratedCount: slot3Jobs.length };
}

function resolvePathAgainstRoot(rawPath: string, appRoot: string): string {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (clean === "~" || clean.startsWith("~/") || clean.startsWith("~\\")) {
    return path.resolve(path.join(os.homedir(), clean.slice(1)));
  }
  if (/^%([^%]+)%(.*)$/.test(clean)) {
    const m = clean.match(/^%([^%]+)%(.*)$/);
    if (m) return path.resolve(path.join(process.env[m[1]] || "", m[2]));
  }
  return path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(appRoot, clean);
}

const MEERA_CODEBASE_GOAL_RE =
  /\b(?:meera|slot\s*3|propose_meera_update|whatsapp_mcp_new|qwen|ben|local_rag|voice[_\s-]*id|wake[_\s-]*word|pointer_hud|server\.ts|slot3_engineer|default_directives|meera\.db|live_trace\.log|errors\.log|startup\.log)\b|(?:^|[\s"'`])(?:server|renderer|electron|WhatsApp_MCP_New)[\\/]/i;

function getExternalSafeWorkspaceRoot(): string {
  return path.join(os.homedir(), "Documents", "MEERA_Workspace");
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const absTarget = path.resolve(candidatePath);
  const absRoot = path.resolve(rootDir);
  const rel = path.relative(absRoot, absTarget);
  return rel === "" || (Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function makeWorkspaceFolderSlug(goal: string, jobId: string): string {
  const words = String(goal || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !["the", "and", "for", "with", "create", "make", "build", "continue", "fix", "to", "in", "on", "of"].includes(w))
    .slice(0, 4);
  const slug = words.length > 0 ? words.join("_").slice(0, 32) : "task";
  const suffix = String(jobId || "").split("_").pop() || Date.now().toString(36).slice(-4);
  return `${slug}_${suffix}`;
}

function resolveBenTaskWorkspace(params: {
  goal: string;
  appRoot: string;
  targetDir?: string;
  priorWorkingDir?: string;
  jobId: string;
}): { taskScope: "meera_codebase" | "external"; workingDir: string } {
  const taskScope: "meera_codebase" | "external" = MEERA_CODEBASE_GOAL_RE.test(params.goal)
    ? "meera_codebase"
    : "external";

  const candidateTarget = params.targetDir
    ? resolvePathAgainstRoot(params.targetDir, params.appRoot)
    : "";
  if (candidateTarget && !isPathInsideRoot(candidateTarget, params.appRoot)) {
    fs.mkdirSync(candidateTarget, { recursive: true });
    return { taskScope, workingDir: candidateTarget };
  }

  const candidatePrior = params.priorWorkingDir ? path.resolve(params.priorWorkingDir) : "";
  if (candidatePrior && !isPathInsideRoot(candidatePrior, params.appRoot)) {
    fs.mkdirSync(candidatePrior, { recursive: true });
    return { taskScope, workingDir: candidatePrior };
  }

  const extDir = path.join(
    getExternalSafeWorkspaceRoot(),
    makeWorkspaceFolderSlug(params.goal, params.jobId)
  );
  fs.mkdirSync(extDir, { recursive: true });
  return { taskScope, workingDir: extDir };
}

function looksLikeMeeraRelativePath(rawPath: string): boolean {
  const normalized = String(rawPath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || path.isAbsolute(rawPath)) return false;
  const firstSegment = normalized.split("/")[0]?.toLowerCase() || "";
  return PROTECTED_MEERA_ROOT_ITEMS.has(firstSegment) || normalized.toLowerCase() === "infra_status.md";
}

function resolveBenReadPath(rawPath: string, workingDir: string, appRoot: string, taskScope: "meera_codebase" | "external"): string {
  const clean = String(rawPath || "").trim();
  if (!clean) return taskScope === "meera_codebase" ? appRoot : workingDir;
  if (clean === "." || clean === "./" || clean === ".\\") {
    return taskScope === "meera_codebase" ? appRoot : workingDir;
  }
  if (path.isAbsolute(clean) || clean === "~" || clean.startsWith("~/") || clean.startsWith("~\\") || /^%[^%]+%/.test(clean)) {
    return resolvePathAgainstRoot(clean, workingDir);
  }
  if (taskScope === "meera_codebase") {
    const appCandidate = resolvePathAgainstRoot(clean, appRoot);
    if (fs.existsSync(appCandidate)) return appCandidate;
  }
  return resolvePathAgainstRoot(clean, workingDir);
}

export function isProtectedMeeraSourcePath(rawPath: string, appRoot: string, baseDir?: string): boolean {
  const effectiveBase = baseDir || appRoot;
  if (isPathInsideRoot(effectiveBase, appRoot) && looksLikeMeeraRelativePath(rawPath)) return true;
  const absTarget = resolvePathAgainstRoot(rawPath, effectiveBase);
  return isPathInsideRoot(absTarget, appRoot);
}

function resolveEditTargetInFile(
  current: string,
  target: string,
  replacement: string
): { found: true; resolvedTarget: string; resolvedReplacement: string } | { found: false } {
  if (current.includes(target)) {
    return { found: true, resolvedTarget: target, resolvedReplacement: replacement };
  }
  if (current.includes("\r\n")) {
    const crlfTarget = target.replace(/\r?\n/g, "\r\n");
    if (current.includes(crlfTarget)) {
      return {
        found: true,
        resolvedTarget: crlfTarget,
        resolvedReplacement: replacement.replace(/\r?\n/g, "\r\n")
      };
    }
  } else {
    const lfTarget = target.replace(/\r\n/g, "\n");
    if (current.includes(lfTarget)) {
      return {
        found: true,
        resolvedTarget: lfTarget,
        resolvedReplacement: replacement.replace(/\r\n/g, "\n")
      };
    }
  }
  return { found: false };
}

function validateStagedEdits(
  edits: Slot3StagedEdit[],
  appRoot: string
): { ok: true; normalized: Slot3StagedEdit[] } | { ok: false; error: string } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: "edits array must contain at least one edit or write operation." };
  }
  const normalized: Slot3StagedEdit[] = [];
  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    const action = item?.action === "write" ? "write" : "edit";
    const rawPath = String(item?.path || "").trim();
    if (!rawPath) return { ok: false, error: `edits[${i}].path is required.` };
    const absPath = resolvePathAgainstRoot(rawPath, appRoot);
    const rel = path.relative(path.resolve(appRoot), absPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: `edits[${i}].path ('${rawPath}') must stay inside MEERA project root.` };
    }
    if (action === "edit") {
      const target = String(item?.target ?? "");
      const replacement = String(item?.replacement ?? "");
      if (!target) return { ok: false, error: `edits[${i}].target is required for action='edit'.` };
      if (!fs.existsSync(absPath)) return { ok: false, error: `edits[${i}]: file not found '${rel}'.` };
      const current = fs.readFileSync(absPath, "utf-8");
      const matched = resolveEditTargetInFile(current, target, replacement);
      if (!matched.found) {
        return { ok: false, error: `edits[${i}]: exact target snippet not found in '${rel}'. Read the exact lines first.` };
      }
      normalized.push({ action: "edit", path: rel.replace(/\\/g, "/"), target: matched.resolvedTarget, replacement: matched.resolvedReplacement });
    } else {
      if (typeof item?.content !== "string") {
        return { ok: false, error: `edits[${i}].content string is required for action='write'.` };
      }
      normalized.push({ action: "write", path: rel.replace(/\\/g, "/"), content: item.content });
    }
  }
  return { ok: true, normalized };
}

function compactSchemaNode(node: any): any {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(compactSchemaNode);
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = k === "description" && typeof v === "string" && v.length > 180 ? `${v.slice(0, 177)}...` : compactSchemaNode(v);
  }
  return out;
}

function buildSlot3ToolDeclarations() {
  const desktopDecls = getDesktopToolSchemas()
    .filter((t: any) => SLOT3_DESKTOP_TOOLS.has(t.name))
    .map((tool: any) => ({
      name: tool.name,
      description: String(tool.description || "").slice(0, 200),
      parameters: compactSchemaNode(tool.parameters || { type: Type.OBJECT, properties: {} })
    }));

  const customDecls = [
    {
      name: "discover_pc_tools",
      description: "Dynamically discovers developer, reverse-engineering, binary-analysis, and security CLI tools currently installed on the user's PC (e.g. git, python, node, strings, objdump, jadx, radare2, semgrep, rg, ast-grep, nmap, trivy).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          extra_query: { type: Type.STRING, description: "Optional extra command name or software keyword to check." }
        }
      }
    },
    {
      name: "fetch_web_page",
      description: "Headlessly fetches and reads a public webpage, GitHub raw file, README, or API documentation URL as plain text without opening a browser.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          url: { type: Type.STRING, description: "Public http/https URL to fetch." },
          max_chars: { type: Type.INTEGER, description: "Max characters to return (default 10000, max 20000)." }
        },
        required: ["url"]
      }
    },
    {
      name: "invoke_mcp_tool",
      description: "Discover and execute connected MCP server tools (e.g. GitHub mcp_github_*, Google Docs/Drive mcp_google_docs_*, YouTube). Pass 'query' to find tools, or 'tool_name' + 'arguments_json' to execute.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: "Keyword to search MCP tool names/descriptions (e.g. 'github', 'repo', 'search')." },
          tool_name: { type: Type.STRING, description: "Exact MCP tool name to run." },
          arguments_json: { type: Type.STRING, description: "JSON object string of arguments for tool_name." }
        }
      }
    },
    {
      name: "recall_learnings",
      description: "Search SQLite self-learning journal for past bugs solved, root causes, git lessons, and verified command patterns.",
      parameters: {
        type: Type.OBJECT,
        properties: { query: { type: Type.STRING, description: "Topic, file, error keyword, or feature." } },
        required: ["query"]
      }
    },
    {
      name: "save_learning",
      description: "Save a newly discovered bug fix, git lesson, or verified engineering pattern so future tasks learn from it.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          topic: { type: Type.STRING, description: "Short topic title." },
          problem: { type: Type.STRING, description: "What went wrong or needed exploration." },
          root_cause: { type: Type.STRING, description: "Exact verified root cause." },
          solution_pattern: { type: Type.STRING, description: "Exact solution or rule learned." },
          verified_cmd: { type: Type.STRING, description: "Command used to verify." },
          files_touched: { type: Type.STRING, description: "Comma-separated file paths." }
        },
        required: ["topic", "problem", "root_cause", "solution_pattern"]
      }
    },
    {
      name: "inspect_degraded_procedures",
      description: "List degraded or weak learned UI procedures (draft/deprecated, <70% success, or frequent Vision takeovers) along with their weakest step_id and last_error so you can heal selectors or author helper scripts.",
      parameters: {
        type: Type.OBJECT,
        properties: { limit: { type: Type.INTEGER, description: "Max procedures to return (default 10)." } }
      }
    },
    {
      name: "link_procedure_script",
      description: "Attach a verified helper script filename inside %APPDATA%\\MEERA\\skills\\scripts\\ to an existing learned procedure row.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          procedure_id: { type: Type.STRING, description: "Version-agnostic procedure ID (e.g. 'proc_install_app')." },
          script_filename: { type: Type.STRING, description: "Relative script filename under skills/scripts/ (e.g. 'fix_store.ps1')." }
        },
        required: ["procedure_id", "script_filename"]
      }
    },
    {
      name: "inspect_media",
      description: "Visually inspect an image (.png/.jpg/.webp/.gif), inspect a PDF visually (charts/diagrams/pages), or listen to an audio file (.mp3/.wav/.ogg/.m4a) up to 12MB using Gemini multimodal perception.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: "Absolute or workspace-relative file path." },
          question: { type: Type.STRING, description: "What to inspect, verify, or extract visually/audibly." }
        },
        required: ["path"]
      }
    },
    {
      name: "inspect_web_ui",
      description: "Puppeteer Chrome/Edge UI tester. Supports one_shot (open->inspect->close), or stateful multi-turn sessions: open (returns session_id; supports headless=false for manual user login & use_profile=true for saved cookies), step (clicks/types/evals/nav on session_id), list, close.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["one_shot", "open", "step", "list", "close"], description: "Default one_shot. Use open->step->close for multi-turn workflows or manual login handoff." },
          session_id: { type: Type.STRING, description: "Existing browser session_id for action='step' or 'close'." },
          url: { type: Type.STRING, description: "http://localhost:..., https://..., file:///..., or local .html path." },
          actions_json: { type: Type.STRING, description: "Optional JSON array: [{\"type\":\"click\",\"selector\":\"#cell-0\"},{\"type\":\"type\",\"selector\":\"#name\",\"text\":\"hi\"},{\"type\":\"wait\",\"ms\":400},{\"type\":\"eval\",\"script\":\"document.title\"}]." },
          question: { type: Type.STRING, description: "Specific visual or UI verification question." },
          visual_check: { type: Type.BOOLEAN, description: "Default true. Set false to skip screenshot vision call." },
          headless: { type: Type.BOOLEAN, description: "Default true. Set false on action='open' when user needs a visible window to sign in manually." },
          use_profile: { type: Type.BOOLEAN, description: "Default false. Set true on action='open' to persist cookies/sessions in agent_browser_profile." },
          viewport_width: { type: Type.INTEGER, description: "Optional viewport width (default 1280)." },
          viewport_height: { type: Type.INTEGER, description: "Optional viewport height (default 800)." }
        }
      }
    },
    {
      name: "manage_background_process",
      description: "Start, send interactive stdin input to, monitor logs/status of, list, or stop long-running background commands (dev servers, Python/Node REPLs, interactive CLIs).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["start", "send_input", "list", "logs", "status", "stop"], description: "Lifecycle action." },
          command: { type: Type.STRING, description: "Shell command to launch (required for start)." },
          cwd: { type: Type.STRING, description: "Optional working directory for start." },
          label: { type: Type.STRING, description: "Short readable name for start." },
          proc_id: { type: Type.STRING, description: "Process ID returned by start (required for send_input/logs/status/stop)." },
          input: { type: Type.STRING, description: "Text/command line to write to stdin (for send_input)." },
          append_newline: { type: Type.BOOLEAN, description: "Default true. Appends newline when sending stdin." },
          wait_ms: { type: Type.INTEGER, description: "Optional wait ms after start/send_input before reading output." }
        },
        required: ["action"]
      }
    },
    {
      name: "manage_schedules",
      description: "Create, list, pause, resume, or delete persistent recurring cron tasks (min 15-min interval for quota safety). Target='ben' runs autonomous background tasks; target='meera' speaks reminders.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["create", "list", "pause", "resume", "delete"], description: "Schedule management action." },
          id: { type: Type.STRING, description: "Schedule ID (required for pause/resume/delete)." },
          label: { type: Type.STRING, description: "Short human-readable schedule name (for create)." },
          cron_expr: { type: Type.STRING, description: "5-field cron expression (e.g. '0 9 * * *' daily 9AM, '*/30 * * * *' every 30 min)." },
          target: { type: Type.STRING, enum: ["ben", "meera"], description: "Default 'ben' (background autonomous task) or 'meera' (spoken reminder)." },
          prompt: { type: Type.STRING, description: "Task goal or reminder prompt to execute on each trigger." },
          max_runs: { type: Type.INTEGER, description: "Optional max executions (0 = unlimited)." }
        },
        required: ["action"]
      }
    },
    {
      name: "recover_recycle_bin",
      description: "Inspect and recover deleted files or folders directly from the Windows Recycle Bin ($I/$R metadata). Supports action='list' (by optional query) and action='restore' (by recycle_id or filename, optional restore_to path).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["list", "restore"], description: "list deleted items or restore one cleanly." },
          query: { type: Type.STRING, description: "Filename or path substring to filter/match." },
          recycle_id: { type: Type.STRING, description: "Exact recycle_id (e.g. $Ixxxx.ext) returned by list." },
          restore_to: { type: Type.STRING, description: "Optional alternate destination path if original path already exists." },
          limit: { type: Type.INTEGER, description: "Max items to return for list (default 20, max 50)." }
        },
        required: ["action"]
      }
    },
    {
      name: "propose_meera_update",
      description: "Stage (and ALWAYS pre-test inside an isolated sandbox copy first!) a code change proposal for MEERA's own codebase (server/, renderer/, WhatsApp_MCP_New/). Validates snippets, runs syntax/JSON checks + `npm run build` + optional `test_command` in an isolated sandbox BEFORE touching live files. If `auto_apply=true` (ONLY valid when Sourabh explicitly gave permission in this task) and sandbox tests pass, applies + builds + commits to live repo so you can immediately run post-apply trace/verification (and call `rollback_meera_update` if anything breaks).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: "Short imperative title for the MEERA update." },
          why: { type: Type.STRING, description: "Exact root cause or feature reason." },
          plan: { type: Type.STRING, description: "Concise step-by-step summary of changes." },
          edits_json: {
            type: Type.STRING,
            description: "JSON array of objects: [{\"action\":\"edit\",\"path\":\"server/foo.ts\",\"target\":\"exact text\",\"replacement\":\"new text\"}] or action='write' with 'content'."
          },
          test_command: {
            type: Type.STRING,
            description: "Optional PowerShell/Node verification command to run inside the isolated sandbox copy AFTER edits + build succeed (e.g. unit/smoke script verifying the fix before applying live)."
          },
          auto_apply: {
            type: Type.BOOLEAN,
            description: "Set true ONLY when the task grants explicit permission to implement live after sandbox tests verify passing. Still blocked automatically if pre-apply sandbox tests fail or task is not pre-authorized."
          }
        },
        required: ["title", "why", "plan", "edits_json"]
      }
    },
    {
      name: "rollback_meera_update",
      description: "Immediately reverts an applied MEERA update proposal using its saved pre-apply snapshot, rebuilds `dist/server.cjs`, commits the clean revert in Git, marks the proposal `rolled_back`, and records what went wrong. Call whenever post-apply tracing/verification shows a regression or failure.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          proposal_id: { type: Type.STRING, description: "Applied proposal_id to revert." },
          reason: { type: Type.STRING, description: "Exact observed regression, error, or failed check triggering rollback." }
        },
        required: ["proposal_id", "reason"]
      }
    },
    {
      name: "message_team_agent",
      description: "Send a direct update, blocker, or question mid-task to Meera (Brain 1 voice companion, hub coordinator).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          target: { type: Type.STRING, enum: ["meera"], description: "Always 'meera' (hub coordinator)." },
          message: { type: Type.STRING, description: "Clear update or question for Meera / Sourabh." }
        },
        required: ["target", "message"]
      }
    }
  ];

  return [...desktopDecls, ...customDecls];
}

export interface BenToolkitCatalogItem {
  name: string;
  category: "MEDIA_VISION" | "BROWSER_AUTOMATION" | "WEB_FETCH" | "PROCESS_CLI" | "RECOVERY" | "SELF_LEARNING" | "MEERA_SANDBOX_UPDATE";
  when_to_use: string;
  params: string;
}

export const BEN_TOOLKIT_CATALOG: BenToolkitCatalogItem[] = [
  {
    name: "inspect_media",
    category: "MEDIA_VISION",
    when_to_use: "When read_document fails on scanned PDFs/images, or to visually inspect screenshots/diagrams or listen to audio files.",
    params: '{"path":"<file_path>","question":"<what to check>"}'
  },
  {
    name: "inspect_web_ui",
    category: "BROWSER_AUTOMATION",
    when_to_use: "When web UI interactions/DOM/visuals need headless/visible Puppeteer Chrome control or testing.",
    params: '{"action":"one_shot|open|step|list|close","url":"<url>","actions_json":"[...]","question":"<check>"}'
  },
  {
    name: "fetch_web_page",
    category: "WEB_FETCH",
    when_to_use: "When search_web_headless isn't enough and you need exact plain text from a webpage, GitHub raw file, or API doc URL.",
    params: '{"url":"https://...","max_chars":10000}'
  },
  {
    name: "manage_background_process",
    category: "PROCESS_CLI",
    when_to_use: "When a dev server, script, or interactive CLI needs persistent background start/stdin/logs/stop instead of short run_command.",
    params: '{"action":"start|send_input|list|logs|status|stop","command":"...","cwd":"...","proc_id":"...","input":"..."}'
  },
  {
    name: "discover_pc_tools",
    category: "PROCESS_CLI",
    when_to_use: "When you need to check which developer/diagnostic CLI binaries (git, python, rg, ffmpeg, etc.) exist on PC.",
    params: '{"extra_query":"<optional tool>"}'
  },
  {
    name: "recover_recycle_bin",
    category: "RECOVERY",
    when_to_use: "When a user asks to check or restore deleted files/folders from the Windows Recycle Bin.",
    params: '{"action":"list|restore","query":"<name>","recycle_id":"<id>","restore_to":"<optional path>"}'
  },
  {
    name: "recall_learnings",
    category: "SELF_LEARNING",
    when_to_use: "When debugging a recurring issue — search past root causes & verified fix patterns in SQLite.",
    params: '{"query":"<topic or error>"}'
  },
  {
    name: "save_learning",
    category: "SELF_LEARNING",
    when_to_use: "After resolving a tricky bug/error pattern so future turns avoid repeating the mistake.",
    params: '{"topic":"...","problem":"...","root_cause":"...","solution_pattern":"...","verified_cmd":"..."}'
  },
  {
    name: "inspect_degraded_procedures",
    category: "SELF_LEARNING",
    when_to_use: "When healing weak or deprecated Pilot procedures — inspect weakest step_id and last_error.",
    params: '{"limit":10}'
  },
  {
    name: "link_procedure_script",
    category: "SELF_LEARNING",
    when_to_use: "Attach a verified helper script under skills/scripts/ to a learned procedure row.",
    params: '{"procedure_id":"...","script_filename":"..."}'
  },
  {
    name: "propose_meera_update",
    category: "MEERA_SANDBOX_UPDATE",
    when_to_use: "ONLY for staging a sandbox-verified fix/proposal for MEERA's own codebase when user confirms.",
    params: '{"title":"...","why":"...","plan":"...","edits_json":"[...]","test_command":"..."}'
  },
  {
    name: "rollback_meera_update",
    category: "MEERA_SANDBOX_UPDATE",
    when_to_use: "Reverts an applied MEERA update proposal if post-apply regression occurs.",
    params: '{"proposal_id":"<prop_...>","reason":"<issue>"}'
  }
];

export function listBenToolkitForMeera(query?: string, category?: string) {
  const q = String(query || "").trim().toLowerCase();
  const rawCat = String(category || "").trim().toUpperCase();
  const cat = rawCat === "ALL" ? "" : rawCat;
  const items = BEN_TOOLKIT_CATALOG.filter((item) => {
    if (cat && item.category !== cat) return false;
    if (!q) return true;
    return `${item.name} ${item.category} ${item.when_to_use}`.toLowerCase().includes(q);
  });
  return {
    ok: true,
    note: "Classified fallback/escalation tools (use ONLY when direct tools hit a problem or cannot solve the task).",
    categories: ["MEDIA_VISION", "BROWSER_AUTOMATION", "WEB_FETCH", "PROCESS_CLI", "RECOVERY", "SELF_LEARNING", "MEERA_SANDBOX_UPDATE"],
    tools: items
  };
}

/** Shared toolkit dispatcher used identically by both Meera's invoke_ben_toolkit and Ben's worker loop. */
async function dispatchSharedBenToolkitTool(
  toolName: string,
  tArgs: Record<string, any>,
  ctx: {
    appRoot: string;
    workingDir: string;
    failoverCtx: BenFailoverContext;
    models: string[];
    keyPoolList: string[];
    rollbackReason?: string;
    appliedProposalId?: string;
    onProposalRolledBack?: (propId: string, revertCommitHash: string | undefined, reason: string) => void;
  }
): Promise<{ handled: true; output: any } | { handled: false }> {
  switch (toolName) {
    case "discover_pc_tools": {
      const discovered = await discoverInstalledPcTools();
      let extraCheck: any = undefined;
      const extra = String(tArgs.extra_query || "").trim();
      if (extra && /^[a-z0-9_.\-]+$/i.test(extra)) {
        const cmdRes = await runCommandChecked(process.platform === "win32" ? "where.exe" : "which", [extra], ctx.appRoot, 2500);
        extraCheck = { query: extra, found: cmdRes.ok, path: cmdRes.ok ? cmdRes.out.split(/\r?\n/)[0] : "" };
      }
      return {
        handled: true,
        output: {
          ok: true,
          installed: discovered.installed,
          not_installed: discovered.missing,
          ...(extraCheck ? { extra_check: extraCheck } : {})
        }
      };
    }
    case "fetch_web_page":
      return {
        handled: true,
        output: await fetchPublicWebPage(String(tArgs.url || ""), Number(tArgs.max_chars || 10000))
      };
    case "recall_learnings": {
      const items = await searchAgentLearningsSemantic(String(tArgs.query || ""), ctx.keyPoolList[0], 8);
      return { handled: true, output: { ok: true, learnings: items } };
    }
    case "save_learning": {
      const saved = await saveAgentLearningSemantic({
        topic: String(tArgs.topic || "general"),
        problem: String(tArgs.problem || ""),
        root_cause: String(tArgs.root_cause || ""),
        solution_pattern: String(tArgs.solution_pattern || ""),
        verified_cmd: String(tArgs.verified_cmd || ""),
        files_touched: String(tArgs.files_touched || "")
      }, ctx.keyPoolList[0]);
      return { handled: true, output: { ok: true, id: saved.id } };
    }
    case "inspect_degraded_procedures": {
      const items = await buildDegradedProceduresReport(Number(tArgs.limit) || 10);
      return { handled: true, output: { ok: true, scripts_dir: getProcedureScriptsDir(), degraded: items } };
    }
    case "link_procedure_script": {
      const procId = String(tArgs.procedure_id || "").trim();
      const rawFile = path.basename(String(tArgs.script_filename || "").trim());
      if (!procId || !rawFile) {
        return { handled: true, output: { ok: false, error: "procedure_id and script_filename are required." } };
      }
      const existing = await dbGetLearnedProcedure(procId);
      if (!existing) {
        return { handled: true, output: { ok: false, error: `Procedure '${procId}' not found.` } };
      }
      const fullScript = path.join(getProcedureScriptsDir(), rawFile);
      if (!fs.existsSync(fullScript)) {
        return { handled: true, output: { ok: false, error: `Script not found at ${fullScript}` } };
      }
      existing.script_path = rawFile;
      existing.updated_at = new Date().toISOString();
      await dbUpsertLearnedProcedure(existing);
      return { handled: true, output: { ok: true, procedure_id: existing.id, script_path: rawFile } };
    }
    case "inspect_media": {
      const mediaPath = resolvePathAgainstRoot(String(tArgs.path || ""), ctx.workingDir);
      return {
        handled: true,
        output: await inspectMediaWithGemini(ctx.failoverCtx, ctx.models, mediaPath, String(tArgs.question || ""))
      };
    }
    case "inspect_web_ui":
      return {
        handled: true,
        output: await inspectWebUiWithPuppeteer(ctx.failoverCtx, ctx.models, {
          action: typeof tArgs.action === "string" ? tArgs.action : "one_shot",
          sessionId: typeof tArgs.session_id === "string" ? tArgs.session_id : undefined,
          url: typeof tArgs.url === "string" ? tArgs.url : undefined,
          appRoot: ctx.workingDir,
          actionsJson: typeof tArgs.actions_json === "string" ? tArgs.actions_json : undefined,
          question: typeof tArgs.question === "string" ? tArgs.question : undefined,
          visualCheck: tArgs.visual_check !== false,
          headless: tArgs.headless !== false,
          useProfile: Boolean(tArgs.use_profile),
          viewportWidth: tArgs.viewport_width ? Number(tArgs.viewport_width) : undefined,
          viewportHeight: tArgs.viewport_height ? Number(tArgs.viewport_height) : undefined
        })
      };
    case "manage_background_process":
      return {
        handled: true,
        output: await manageBackgroundProcess({
          action: String(tArgs.action || "list"),
          command: typeof tArgs.command === "string" ? tArgs.command : undefined,
          cwd: typeof tArgs.cwd === "string" ? tArgs.cwd : undefined,
          label: typeof tArgs.label === "string" ? tArgs.label : undefined,
          proc_id: typeof tArgs.proc_id === "string" ? tArgs.proc_id : undefined,
          input: typeof tArgs.input === "string" ? tArgs.input : undefined,
          append_newline: tArgs.append_newline !== false,
          wait_ms: tArgs.wait_ms ? Number(tArgs.wait_ms) : undefined
        }, ctx.appRoot)
      };
    case "recover_recycle_bin":
      return {
        handled: true,
        output: await recoverRecycleBinAction({
          action: String(tArgs.action || "list"),
          query: typeof tArgs.query === "string" ? tArgs.query : undefined,
          recycle_id: typeof tArgs.recycle_id === "string" ? tArgs.recycle_id : undefined,
          restore_to: typeof tArgs.restore_to === "string" ? tArgs.restore_to : undefined,
          limit: tArgs.limit !== undefined ? Number(tArgs.limit) : undefined
        }, ctx.workingDir)
      };
    case "rollback_meera_update": {
      const propId = String(tArgs.proposal_id || ctx.appliedProposalId || "").trim();
      const reason = String(tArgs.reason || ctx.rollbackReason || "Rollback requested.").trim();
      const rbRes = await rollbackMeeraProposal(propId, ctx.appRoot, reason);
      if (rbRes.ok && ctx.onProposalRolledBack) {
        ctx.onProposalRolledBack(propId, rbRes.revertCommitHash, reason);
      }
      return { handled: true, output: rbRes };
    }
    default:
      return { handled: false };
  }
}

export async function executeBenToolkitDirect(
  toolName: string,
  tArgs: Record<string, any> = {},
  opts: {
    appRoot?: string;
    apiKeys?: string[];
    baseSlotNumber?: number;
    logTrace?: (event: string, data?: Record<string, any>) => void;
  } = {}
): Promise<any> {
  const appRoot = opts.appRoot || process.env.MEERA_APP_ROOT || process.cwd();
  const workingDir = getExternalSafeWorkspaceRoot();
  fs.mkdirSync(workingDir, { recursive: true });
  const keyPoolList = Array.from(new Set((opts.apiKeys || []).map((k) => String(k || "").trim()).filter(Boolean)));
  const failoverCtx: BenFailoverContext = {
    apiKeys: keyPoolList,
    baseSlotNumber: opts.baseSlotNumber || 3,
    logTrace: opts.logTrace
  };
  const models = SLOT3_MODELS_FAST;

  const shared = await dispatchSharedBenToolkitTool(toolName, tArgs, {
    appRoot,
    workingDir,
    failoverCtx,
    models,
    keyPoolList,
    rollbackReason: "Meera triggered direct rollback."
  });
  if (shared.handled) return shared.output;

  if (toolName === "propose_meera_update") {
    const parsedEdits: Slot3StagedEdit[] = typeof tArgs.edits_json === "string" ? JSON.parse(tArgs.edits_json) : tArgs.edits_json;
    const validation = validateStagedEdits(parsedEdits, appRoot);
    if (!validation.ok) return { ok: false, error: (validation as { ok: false; error: string }).error };
    const propId = `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const testCmd = typeof tArgs.test_command === "string" ? tArgs.test_command.trim() : "";
    const sandboxRes = await runPreApplySandboxVerify(propId, validation.normalized, appRoot, testCmd);
    if (!sandboxRes.ok) {
      return { ok: false, sandbox_verified: false, error: sandboxRes.error || "Pre-apply sandbox verification failed." };
    }
    const now = new Date().toISOString();
    const proposal: AgentProposalRecord = {
      id: propId,
      job_id: "meera_direct",
      title: String(tArgs.title || "MEERA Update").slice(0, 140),
      why: String(tArgs.why || "").slice(0, 800),
      plan: String(tArgs.plan || "").slice(0, 1000),
      edits_json: JSON.stringify(validation.normalized),
      status: "pending_approval",
      verify_summary: sandboxRes.verifySummary || "Sandbox syntax + build passed",
      created_at: now,
      updated_at: now
    };
    await dbUpsertAgentProposal(proposal);
    return {
      ok: true,
      sandbox_verified: true,
      proposal_id: proposal.id,
      status: "pending_approval",
      note: "Staged & verified in sandbox. Ask Sourabh before calling review_meera_update(approve)."
    };
  }
  return {
    ok: false,
    error: `Unknown Ben toolkit tool '${toolName}'. Call invoke_ben_toolkit(action='list') first to view available tools.`
  };
}

async function generateSlot3StepWithFallback(
  ctx: BenFailoverContext,
  models: string[],
  contents: any[],
  systemInstruction: string,
  tools: any[]
): Promise<{ res: any; modelUsed: string; keySlotUsed: number }> {
  return callBenGeminiWithFailover({ ctx, models, contents, systemInstruction, tools });
}

async function runCommandChecked(cmd: string, args: string[], cwd: string, timeoutMs = 90000): Promise<{ ok: boolean; out: string }> {
  try {
    // Node.js 22+ on Windows rejects .cmd/.bat with EINVAL unless shell: true is enabled.
    const needsWinShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      ...(needsWinShell ? { shell: true } : {})
    });
    return { ok: true, out: `${stdout || ""}\n${stderr || ""}`.trim() };
  } catch (err: any) {
    const out = `${err?.stdout || ""}\n${err?.stderr || ""}\n${err?.message || err}`.trim();
    return { ok: false, out };
  }
}

interface StoredRollbackEntry {
  relPath: string;
  existed: boolean;
  contentB64?: string;
}

interface StoredRollbackBundle {
  proposalId: string;
  commitHash: string;
  relPaths: string[];
  entries: StoredRollbackEntry[];
  createdAt: string;
}

const ROLLBACK_DIR = path.join(DATA_DIR, "agent_rollbacks");
const SANDBOX_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "agent_screenshots", "agent_browser_profile", ".gemini"]);

function copyDirLightSync(srcDir: string, dstDir: string) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SANDBOX_SKIP_DIRS.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirLightSync(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function applyNormalizedEditsToRoot(normalized: Slot3StagedEdit[], targetRoot: string): string[] {
  const touchedRel: string[] = [];
  const seen = new Set<string>();
  for (const item of normalized) {
    const absPath = resolvePathAgainstRoot(item.path, targetRoot);
    if (item.action === "edit") {
      const current = fs.readFileSync(absPath, "utf-8");
      const matched = resolveEditTargetInFile(current, item.target!, item.replacement!);
      if (!matched.found) {
        throw new Error(`Target snippet drifted before apply in '${item.path}'.`);
      }
      fs.writeFileSync(absPath, current.replace(matched.resolvedTarget, () => matched.resolvedReplacement), "utf-8");
    } else {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, item.content!, "utf-8");
    }
    if (!seen.has(item.path)) {
      seen.add(item.path);
      touchedRel.push(item.path);
    }
  }
  return touchedRel;
}

async function verifyTouchedFileSyntaxInRoot(relPaths: string[], rootDir: string): Promise<void> {
  for (const relPath of relPaths) {
    const absPath = resolvePathAgainstRoot(relPath, rootDir);
    if (/\.(js|mjs|cjs)$/i.test(absPath)) {
      const syn = await runCommandChecked(process.execPath, ["--check", absPath], rootDir, 20000);
      if (!syn.ok) {
        throw new Error(`Syntax check failed for ${relPath}: ${syn.out}`);
      }
    } else if (/\.json$/i.test(absPath)) {
      try {
        JSON.parse(fs.readFileSync(absPath, "utf-8"));
      } catch (jsonErr: any) {
        throw new Error(`JSON syntax check failed for ${relPath}: ${jsonErr?.message || jsonErr}`);
      }
    }
  }
}

export async function runPreApplySandboxVerify(
  sandboxId: string,
  normalized: Slot3StagedEdit[],
  appRoot: string,
  testCommand?: string
): Promise<{ ok: boolean; verifySummary?: string; error?: string }> {
  const cleanTestCmd = String(testCommand || "").trim();
  const sandboxDir = path.join(DATA_DIR, "agent_sandbox", sandboxId);
  if (cleanTestCmd && isDirectShellWriteToMeeraSource(cleanTestCmd, appRoot, sandboxDir)) {
    return { ok: false, error: "Sandbox test_command cannot write into real MEERA source paths." };
  }
  const nmLink = path.join(sandboxDir, "node_modules");
  try {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.mkdirSync(sandboxDir, { recursive: true });

    for (const dirName of ["server", "renderer", "electron", "scripts", "WhatsApp_MCP_New"]) {
      const src = path.join(appRoot, dirName);
      if (fs.existsSync(src)) copyDirLightSync(src, path.join(sandboxDir, dirName));
    }
    for (const rootFile of ["package.json", "tsconfig.json"]) {
      const srcFile = path.join(appRoot, rootFile);
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(sandboxDir, rootFile));
    }
    // Ensure any custom non-standard relative file in edits also exists inside sandboxDir
    for (const item of normalized) {
      const srcPath = resolvePathAgainstRoot(item.path, appRoot);
      const dstPath = resolvePathAgainstRoot(item.path, sandboxDir);
      if (fs.existsSync(srcPath) && !fs.existsSync(dstPath)) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.copyFileSync(srcPath, dstPath);
      }
    }
    const realNm = path.join(appRoot, "node_modules");
    if (fs.existsSync(realNm)) {
      fs.symlinkSync(realNm, nmLink, process.platform === "win32" ? "junction" : "dir");
    }

    const touchedRel = applyNormalizedEditsToRoot(normalized, sandboxDir);
    await verifyTouchedFileSyntaxInRoot(touchedRel, sandboxDir);

    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const buildRes = await runCommandChecked(npmCmd, ["run", "build"], sandboxDir, 90000);
    if (!buildRes.ok) {
      return { ok: false, error: `Sandbox build failed: ${buildRes.out.slice(-800)}` };
    }

    let testNote = "syntax + sandbox npm run build passed";
    if (cleanTestCmd) {
      const shellCmd = process.platform === "win32" ? "powershell.exe" : "sh";
      const shellArgs = process.platform === "win32"
        ? ["-NoProfile", "-NonInteractive", "-Command", cleanTestCmd]
        : ["-c", cleanTestCmd];
      const testRes = await runCommandChecked(shellCmd, shellArgs, sandboxDir, 45000);
      if (!testRes.ok) {
        return { ok: false, error: `Sandbox test_command failed: ${testRes.out.slice(-900)}` };
      }
      testNote = `${testNote} + test_command passed (${testRes.out.slice(0, 180) || "OK"})`;
    }
    return { ok: true, verifySummary: testNote };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    // Unlink node_modules junction BEFORE recursive rmSync so real node_modules is never walked/deleted!
    try {
      if (fs.existsSync(nmLink)) {
        if (process.platform === "win32") fs.rmdirSync(nmLink);
        else fs.rmSync(nmLink, { recursive: false });
      }
    } catch {}
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch {}
  }
}

export async function approveAndApplyMeeraProposal(
  proposalId: string,
  appRoot: string
): Promise<{ ok: boolean; proposal?: AgentProposalRecord; commitHash?: string; rolledBack?: boolean; error?: string }> {
  const proposal = await dbGetAgentProposal(proposalId);
  if (!proposal) return { ok: false, error: `Proposal '${proposalId}' not found.` };
  if (proposal.status !== "pending_approval") {
    return { ok: false, error: `Proposal '${proposalId}' is already '${proposal.status}'.` };
  }

  let edits: Slot3StagedEdit[] = [];
  try {
    edits = JSON.parse(proposal.edits_json);
  } catch {
    return { ok: false, error: "Invalid stored edits_json on proposal." };
  }

  const checked = validateStagedEdits(edits, appRoot);
  if (!checked.ok) {
    const errMsg = (checked as { ok: false; error: string }).error;
    proposal.status = "failed";
    proposal.error = errMsg;
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);
    return { ok: false, error: errMsg };
  }

  const backupDir = path.join(DATA_DIR, "agent_backups", proposal.id);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupEntries: Array<{ absPath: string; relPath: string; existed: boolean; backupFile?: string }> = [];
  const rollbackEntries: StoredRollbackEntry[] = [];
  const seenFiles = new Set<string>();

  for (const item of checked.normalized) {
    const absPath = resolvePathAgainstRoot(item.path, appRoot);
    if (seenFiles.has(absPath)) continue;
    seenFiles.add(absPath);
    const existed = fs.existsSync(absPath);
    let backupFile: string | undefined;
    if (existed) {
      backupFile = path.join(backupDir, `${backupEntries.length}_${path.basename(absPath)}.bak`);
      fs.copyFileSync(absPath, backupFile);
      rollbackEntries.push({ relPath: item.path, existed: true, contentB64: fs.readFileSync(absPath).toString("base64") });
    } else {
      rollbackEntries.push({ relPath: item.path, existed: false });
    }
    backupEntries.push({ absPath, relPath: item.path, existed, backupFile });
  }

  const rollback = () => {
    for (const entry of backupEntries) {
      try {
        if (entry.existed && entry.backupFile && fs.existsSync(entry.backupFile)) {
          fs.copyFileSync(entry.backupFile, entry.absPath);
        } else if (!entry.existed && fs.existsSync(entry.absPath)) {
          fs.unlinkSync(entry.absPath);
        }
      } catch {}
    }
  };

  try {
    const relPaths = applyNormalizedEditsToRoot(checked.normalized, appRoot);
    await verifyTouchedFileSyntaxInRoot(relPaths, appRoot);

    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const buildRes = await runCommandChecked(npmCmd, ["run", "build"], appRoot, 90000);
    if (!buildRes.ok) {
      throw new Error(`npm run build failed: ${buildRes.out.slice(-800)}`);
    }

    // Scoped Git Commit containing ONLY files touched by this proposal
    let commitHash = "";
    const addRes = await runCommandChecked("git", ["add", "--", ...relPaths], appRoot, 20000);
    if (addRes.ok) {
      const commitMsg = [
        `fix(slot3): ${proposal.title.slice(0, 72)}`,
        "",
        `Why: ${proposal.why}`,
        `Plan: ${proposal.plan}`,
        `Proposal-ID: ${proposal.id}`,
        `Job-ID: ${proposal.job_id}`
      ].join("\n");
      const commitRes = await runCommandChecked("git", ["commit", "-m", commitMsg, "--", ...relPaths], appRoot, 20000);
      if (commitRes.ok) {
        const rev = await runCommandChecked("git", ["rev-parse", "--short", "HEAD"], appRoot, 10000);
        if (rev.ok) commitHash = rev.out.trim();
      }
    }

    // Save persistent rollback snapshot so post-apply tracing can revert cleanly anytime
    try {
      fs.mkdirSync(ROLLBACK_DIR, { recursive: true });
      const bundle: StoredRollbackBundle = {
        proposalId: proposal.id,
        commitHash,
        relPaths,
        entries: rollbackEntries,
        createdAt: new Date().toISOString()
      };
      fs.writeFileSync(path.join(ROLLBACK_DIR, `${proposal.id}.json`), JSON.stringify(bundle), "utf-8");
    } catch {}

    proposal.status = "applied";
    proposal.commit_hash = commitHash;
    proposal.verify_summary = `Syntax + npm run build passed (${relPaths.length} file(s))`;
    proposal.error = "";
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);

    // Clear superseded pending_approval drafts from the same job so stale duplicates aren't left clickable in UI
    try {
      const existingProposals = await dbListAgentProposals(30);
      for (const other of existingProposals) {
        if (other.id !== proposal.id && other.job_id === proposal.job_id && other.status === "pending_approval") {
          other.status = "rejected";
          other.error = `Superseded automatically after '${proposal.id}' applied cleanly.`;
          other.updated_at = new Date().toISOString();
          await dbUpsertAgentProposal(other);
        }
      }
    } catch {}

    await saveAgentLearningSemantic({
      topic: proposal.title,
      problem: proposal.why,
      root_cause: proposal.why,
      solution_pattern: proposal.plan,
      verified_cmd: "npm run build",
      files_touched: relPaths.join(", "),
      commit_hash: commitHash
    }).catch((memErr) => {
      console.warn("[Ben] Failed saving semantic learning after apply:", memErr?.message || memErr);
    });

    return { ok: true, proposal, commitHash };
  } catch (applyErr: any) {
    rollback();
    const errMsg = String(applyErr?.message || applyErr);
    proposal.status = "failed";
    proposal.error = errMsg.slice(0, 800);
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);
    return { ok: false, rolledBack: true, proposal, error: errMsg };
  } finally {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
  }
}

export async function rollbackMeeraProposal(
  proposalId: string,
  appRoot: string,
  reason = "Post-apply verification failed or regressed."
): Promise<{ ok: boolean; proposal?: AgentProposalRecord; revertCommitHash?: string; restoredFiles?: string[]; error?: string }> {
  const cleanId = String(proposalId || "").trim();
  const cleanReason = String(reason || "Post-apply verification failed.").trim().slice(0, 500);
  const proposal = await dbGetAgentProposal(cleanId);
  if (!proposal) return { ok: false, error: `Proposal '${cleanId}' not found.` };
  if (proposal.status !== "applied") {
    return { ok: false, error: `Proposal '${cleanId}' status is '${proposal.status}', only 'applied' proposals can be rolled back.` };
  }

  const bundlePath = path.join(ROLLBACK_DIR, `${cleanId}.json`);
  if (!fs.existsSync(bundlePath)) {
    return { ok: false, error: `Rollback snapshot missing for '${cleanId}'.` };
  }

  let bundle: StoredRollbackBundle;
  try {
    bundle = JSON.parse(fs.readFileSync(bundlePath, "utf-8"));
  } catch {
    return { ok: false, error: `Corrupt rollback snapshot for '${cleanId}'.` };
  }

  const restoredFiles: string[] = [];
  for (const entry of bundle.entries || []) {
    const absPath = resolvePathAgainstRoot(entry.relPath, appRoot);
    if (entry.existed && typeof entry.contentB64 === "string") {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, Buffer.from(entry.contentB64, "base64"));
    } else if (!entry.existed && fs.existsSync(absPath)) {
      fs.unlinkSync(absPath);
    }
    restoredFiles.push(entry.relPath);
  }

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const buildRes = await runCommandChecked(npmCmd, ["run", "build"], appRoot, 90000);
  let revertCommitHash = "";
  const relPaths = bundle.relPaths || restoredFiles;
  if (relPaths.length > 0) {
    const addRes = await runCommandChecked("git", ["add", "--", ...relPaths], appRoot, 20000);
    if (addRes.ok) {
      const revertMsg = [
        `revert(slot3): rollback ${proposal.title.slice(0, 64)}`,
        "",
        `Original-Proposal: ${proposal.id}`,
        `Original-Commit: ${bundle.commitHash || proposal.commit_hash || "none"}`,
        `Reason: ${cleanReason}`
      ].join("\n");
      const commitRes = await runCommandChecked("git", ["commit", "-m", revertMsg, "--", ...relPaths], appRoot, 20000);
      if (commitRes.ok) {
        const rev = await runCommandChecked("git", ["rev-parse", "--short", "HEAD"], appRoot, 10000);
        if (rev.ok) revertCommitHash = rev.out.trim();
      }
    }
  }

  proposal.status = "rolled_back";
  proposal.error = `Rolled back: ${cleanReason}`.slice(0, 800);
  proposal.verify_summary = `Rolled back (${restoredFiles.length} file(s), build=${buildRes.ok ? "ok" : "warn"})`;
  proposal.updated_at = new Date().toISOString();
  await dbUpsertAgentProposal(proposal);

  await saveAgentLearningSemantic({
    topic: `Rollback: ${proposal.title}`,
    problem: cleanReason,
    root_cause: `Post-apply verification failed after ${proposal.commit_hash || proposal.id}`,
    solution_pattern: `Rolled back ${restoredFiles.join(", ")} cleanly to restore healthy state.`,
    verified_cmd: "rollback + npm run build",
    files_touched: restoredFiles.join(", "),
    commit_hash: revertCommitHash
  }).catch(() => {});

  return {
    ok: true,
    proposal,
    revertCommitHash,
    restoredFiles
  };
}

export async function rejectMeeraProposal(proposalId: string): Promise<{ ok: boolean; proposal?: AgentProposalRecord; error?: string }> {
  const proposal = await dbGetAgentProposal(proposalId);
  if (!proposal) return { ok: false, error: `Proposal '${proposalId}' not found.` };
  proposal.status = "rejected";
  proposal.updated_at = new Date().toISOString();
  await dbUpsertAgentProposal(proposal);
  return { ok: true, proposal };
}

export async function resolveAndReviewMeeraProposal(
  rawProposalId: string,
  decision: "approve" | "reject" | "rollback",
  appRoot: string,
  reason = "Sourabh requested rollback."
): Promise<{
  ok: boolean;
  resolvedProposalId?: string;
  proposal?: AgentProposalRecord;
  commitHash?: string;
  revertCommitHash?: string;
  restoredFiles?: string[];
  available_proposals?: Array<{ id: string; title: string; status: string }>;
  error?: string;
}> {
  const cleanId = String(rawProposalId || "").trim();
  const targetStatus = decision === "rollback" ? "applied" : "pending_approval";
  let targetProposal = cleanId ? await dbGetAgentProposal(cleanId) : null;
  let resolvedId = targetProposal?.id || "";

  if (!targetProposal) {
    const all = await dbListAgentProposals(25);
    const candidates = all.filter((p) => p.status === targetStatus);
    if (candidates.length === 1) {
      targetProposal = candidates[0];
      resolvedId = candidates[0].id;
    } else if (candidates.length > 1) {
      const hintTerms = cleanId
        .toLowerCase()
        .split(/[\s\-_]+/)
        .filter((t) => t.length >= 2);
      if (hintTerms.length > 0) {
        const scored = candidates
          .map((c) => {
            const hay = `${c.id} ${c.title} ${c.why} ${c.plan}`.toLowerCase();
            let score = 0;
            for (const term of hintTerms) {
              if (hay.includes(term)) score++;
            }
            return { c, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        if (scored.length === 1 || (scored.length > 1 && scored[0].score > scored[1].score)) {
          targetProposal = scored[0].c;
          resolvedId = scored[0].c.id;
        }
      }
      if (!targetProposal) {
        return {
          ok: false,
          error: `Multiple ${targetStatus} proposals exist and '${cleanId || "(empty)"}' was ambiguous. Call review_meera_update with one of the exact IDs in available_proposals.`,
          available_proposals: candidates.map((c) => ({ id: c.id, title: c.title, status: c.status }))
        };
      }
    } else {
      return {
        ok: false,
        error: `No '${targetStatus}' proposal found matching '${cleanId || "(empty)"}'.`,
        available_proposals: all.slice(0, 6).map((c) => ({ id: c.id, title: c.title, status: c.status }))
      };
    }
  }

  if (decision === "rollback") {
    const rb = await rollbackMeeraProposal(resolvedId, appRoot, reason);
    return { ...rb, resolvedProposalId: resolvedId };
  }
  if (decision === "approve") {
    const ap = await approveAndApplyMeeraProposal(resolvedId, appRoot);
    if (ap.ok && ap.proposal?.job_id) {
      let parentJob = getSlot3Job(ap.proposal.job_id);
      if (!parentJob) {
        const dbRow = await dbGetAgentJob(ap.proposal.job_id).catch(() => null);
        if (dbRow) {
          parentJob = dbToJobRecord(dbRow);
          slot3Jobs.push(parentJob);
        }
      }
      if (parentJob && parentJob.status === "awaiting_approval") {
        parentJob.appliedProposalId = ap.proposal.id;
        parentJob.proposalId = undefined;
        parentJob.status = "completed";
        parentJob.finishedAt = parentJob.finishedAt || new Date().toISOString();
        await persistSlot3Job(parentJob);
      }
    }
    return { ...ap, resolvedProposalId: resolvedId };
  }
  const rj = await rejectMeeraProposal(resolvedId);
  if (rj.ok && rj.proposal?.job_id) {
    let parentJob = getSlot3Job(rj.proposal.job_id);
    if (!parentJob) {
      const dbRow = await dbGetAgentJob(rj.proposal.job_id).catch(() => null);
      if (dbRow) {
        parentJob = dbToJobRecord(dbRow);
        slot3Jobs.push(parentJob);
      }
    }
    if (parentJob && parentJob.status === "awaiting_approval") {
      parentJob.proposalId = undefined;
      parentJob.status = "completed";
      parentJob.finishedAt = parentJob.finishedAt || new Date().toISOString();
      await persistSlot3Job(parentJob);
    }
  }
  return { ...rj, resolvedProposalId: resolvedId };
}

export function listSlot3Jobs(limit = 15): Slot3JobRecord[] {
  return slot3Jobs.slice(-limit).reverse();
}

export function getSlot3Job(jobId: string): Slot3JobRecord | undefined {
  const clean = String(jobId || "").trim().toLowerCase();
  if (!clean) return undefined;
  return slot3Jobs.find((j) => j.jobId.toLowerCase() === clean);
}

function findMatchingSlot3JobFromText(rawText: string): Slot3JobRecord | undefined {
  const text = String(rawText || "");
  if (!text) return undefined;
  const exactMatches = text.match(/s3_\d+_[a-z0-9]{4}/gi);
  if (exactMatches) {
    for (let i = exactMatches.length - 1; i >= 0; i--) {
      const hit = getSlot3Job(exactMatches[i]);
      if (hit && !isScheduledCronGoal(hit.goal)) return hit;
    }
  }
  const fuzzyMatches = text.match(/s3[_\-]?\d{10,}[_\-]?([a-z0-9]{4})\b/gi);
  if (fuzzyMatches) {
    for (let i = fuzzyMatches.length - 1; i >= 0; i--) {
      const suf = fuzzyMatches[i].slice(-4).toLowerCase();
      const hit = [...slot3Jobs].reverse().find(
        (j) => !isScheduledCronGoal(j.goal) && j.jobId.toLowerCase().endsWith(`_${suf}`)
      );
      if (hit) return hit;
    }
  }
  return undefined;
}

const activeSlot3Inbox: Array<{ jobId?: string; from: string; text: string }> = [];

const clearSlot3InboxForJob = (jobId: string) => {
  for (let idx = activeSlot3Inbox.length - 1; idx >= 0; idx--) {
    if (activeSlot3Inbox[idx].jobId === jobId) {
      activeSlot3Inbox.splice(idx, 1);
    }
  }
};

export function injectTeamMessageToSlot3(
  message: string,
  from: "Meera" = "Meera",
  targetJobId?: string
): { delivered: boolean; jobId?: string } {
  const running = targetJobId
    ? slot3Jobs.find((j) => j.jobId === targetJobId && j.status === "running")
    : slot3Jobs.find((j) => j.status === "running");
  if (!running) {
    return { delivered: false };
  }
  activeSlot3Inbox.push({ jobId: running.jobId, from, text: String(message || "").trim() });
  return { delivered: true, jobId: running.jobId };
}

const isSupersededSlot3Job = (jobId: string): boolean => {
  return slot3Jobs.some((other) => other.parentJobId === jobId);
};

const isScheduledCronGoal = (goal?: string): boolean =>
  /^\[SCHEDULED CRON TASK:/i.test(String(goal || "").trim());

export function getBenLiveStatusSnapshot(limit = 8) {
  const recent = listSlot3Jobs(limit);
  const activeRunning =
    slot3Jobs.find((j) => j.status === "running" && !isScheduledCronGoal(j.goal)) ||
    slot3Jobs.find((j) => j.status === "running") ||
    null;
  const resumable = [...slot3Jobs]
    .reverse()
    .find(
      (j) =>
        !isScheduledCronGoal(j.goal) &&
        (j.status === "paused_checkpoint" || j.status === "interrupted") &&
        !isSupersededSlot3Job(j.jobId)
    ) || null;
  return {
    is_ben_working_right_now: Boolean(activeRunning),
    active_running_job: activeRunning,
    resumable_unfinished_job: resumable,
    recent_jobs: recent
  };
}

async function completeSupersededParentChain(finishedJob: Slot3JobRecord) {
  const visited = new Set<string>([finishedJob.jobId]);
  let curParentId = finishedJob.parentJobId;
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    let parent = getSlot3Job(curParentId);
    if (!parent) {
      const dbRow = await dbGetAgentJob(curParentId).catch(() => null);
      if (dbRow) {
        parent = dbToJobRecord(dbRow);
        slot3Jobs.push(parent);
      }
    }
    if (!parent) break;
    if (parent.status === "paused_checkpoint" || parent.status === "interrupted" || parent.status === "awaiting_approval") {
      parent.status = "completed";
      parent.finishedAt = parent.finishedAt || finishedJob.finishedAt || new Date().toISOString();
      if (!String(parent.summary || "").includes(finishedJob.jobId)) {
        parent.summary = `${parent.summary ? parent.summary + "\n" : ""}[Continued & completed in Phase ${finishedJob.phase || 2}: ${finishedJob.jobId}]`.slice(0, 1500);
      }
      await persistSlot3Job(parent);
    }
    curParentId = parent.parentJobId;
  }
}

async function discardParentChain(startJob: Slot3JobRecord) {
  const visited = new Set<string>([startJob.jobId]);
  let curParentId = startJob.parentJobId;
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    let parent = getSlot3Job(curParentId);
    if (!parent) {
      const dbRow = await dbGetAgentJob(curParentId).catch(() => null);
      if (dbRow) {
        parent = dbToJobRecord(dbRow);
        slot3Jobs.push(parent);
      }
    }
    if (!parent) break;
    if (parent.status === "paused_checkpoint" || parent.status === "interrupted") {
      parent.status = "cancelled";
      parent.finishedAt = parent.finishedAt || new Date().toISOString();
      parent.summary = parent.summary || `Discarded with continuation job '${startJob.jobId}'.`;
      await persistSlot3Job(parent);
    }
    curParentId = parent.parentJobId;
  }
}

export async function cancelOrDiscardSlot3Job(
  targetJobId?: string
): Promise<{ ok: boolean; action_taken?: string; closed_browsers?: number; stopped_processes?: number; job?: Slot3JobRecord; message: string }> {
  const cleanId = String(targetJobId || "").trim();
  let target: Slot3JobRecord | undefined;

  if (cleanId) {
    target = getSlot3Job(cleanId);
    if (!target) {
      const dbRow = await dbGetAgentJob(cleanId);
      if (dbRow) {
        target = dbToJobRecord(dbRow);
        slot3Jobs.push(target);
      }
    }
    if (!target) {
      return { ok: false, message: `Job '${cleanId}' not found.` };
    }
  } else {
    target = slot3Jobs.find((j) => j.status === "running")
      || [...slot3Jobs].reverse().find((j) => (j.status === "paused_checkpoint" || j.status === "interrupted") && !isSupersededSlot3Job(j.jobId));
    if (!target) {
      return { ok: true, action_taken: "none", message: "No active, paused, or interrupted Ben task exists right now." };
    }
  }

  if (target.status === "running") {
    cancelledJobIds.add(target.jobId);
    if (!cleanId) {
      for (const j of slot3Jobs) {
        if (j.jobId !== target.jobId && (j.status === "running" || j.status === "paused_checkpoint" || j.status === "interrupted")) {
          cancelledJobIds.add(j.jobId);
          j.status = "cancelled";
          j.finishedAt = j.finishedAt || new Date().toISOString();
          j.summary = j.summary || "Cancelled alongside active task cancellation.";
          void persistSlot3Job(j);
        }
      }
    }
    const cleaned = await cleanupActiveBenResources();
    target.status = "cancelled";
    target.finishedAt = new Date().toISOString();
    target.summary = `Cancelled immediately at user's request (closed ${cleaned.closedBrowsers} browser(s), stopped ${cleaned.stoppedProcesses} process(es)).`;
    await persistSlot3Job(target);
    await discardParentChain(target);
    return {
      ok: true,
      action_taken: "cancelled_running",
      closed_browsers: cleaned.closedBrowsers,
      stopped_processes: cleaned.stoppedProcesses,
      job: target,
      message: `Stopped running Ben job '${target.jobId}' cleanly${cleaned.closedBrowsers || cleaned.stoppedProcesses ? ` and closed ${cleaned.closedBrowsers} browser window(s) + ${cleaned.stoppedProcesses} background process(es)` : ""}.`
    };
  }

  if (target.status === "paused_checkpoint" || target.status === "interrupted") {
    const cleaned = await cleanupActiveBenResources();
    target.status = "cancelled";
    target.finishedAt = target.finishedAt || new Date().toISOString();
    target.summary = "Discarded/dropped unfinished task at user's request.";
    await persistSlot3Job(target);
    await discardParentChain(target);
    return {
      ok: true,
      action_taken: "discarded_unfinished",
      closed_browsers: cleaned.closedBrowsers,
      stopped_processes: cleaned.stoppedProcesses,
      job: target,
      message: `Discarded unfinished job '${target.jobId}' so Ben will not resume it.`
    };
  }

  return {
    ok: true,
    action_taken: "already_finished",
    job: target,
    message: `Job '${target.jobId}' was already '${target.status}'.`
  };
}

export function enqueueSlot3EngineerJob(params: {
  goal: string;
  mode?: "deep" | "fast";
  targetDir?: string;
  continueJobId?: string;
  freshStart?: boolean;
  autoApplyAfterVerify?: boolean;
  continuousLoop?: boolean;
  apiKey?: string;
  apiKeys?: string[];
  baseSlotNumber?: number;
  appRoot: string;
  getMcpTools?: () => any[];
  callMcpTool?: (name: string, args: Record<string, any>) => Promise<any>;
  onTeamMessage?: (msg: { to: "meera"; message: string }) => Promise<any> | any;
  onBackoffWait?: (info: { jobId: string; pass: number; waitSec: number; stepsDone: number }) => void;
  logTrace: (event: string, data?: Record<string, any>) => void;
  logError: (msg: string) => void;
  onFinished: (job: Slot3JobRecord) => void;
}): Slot3JobRecord {
  const explicitContinueId = String(params.continueJobId || "").trim();
  const requestedMode = params.mode === "fast" ? "fast" : "deep";

  // Prevent stacking a second deep job when a non-cron engineering job is already running:
  // merge updated permissions + inject instruction into the live running job inbox instead.
  if (requestedMode !== "fast" && !params.freshStart && !isScheduledCronGoal(params.goal)) {
    const activeDeep = slot3Jobs.find(
      (j) => j.status === "running" && !isScheduledCronGoal(j.goal) && !cancelledJobIds.has(j.jobId)
    );
    if (activeDeep) {
      if (params.autoApplyAfterVerify) activeDeep.autoApplyAfterVerify = true;
      if (params.continuousLoop) activeDeep.continuousLoop = true;
      injectTeamMessageToSlot3(
        `[MERGED FOLLOW-UP INSTRUCTION]: ${String(params.goal || "").trim()}${activeDeep.autoApplyAfterVerify ? " (full permission auto_apply is ON)" : ""}`,
        "Meera",
        activeDeep.jobId
      );
      void persistSlot3Job(activeDeep);
      params.logTrace("SLOT3_JOB_MERGED_INTO_RUNNING", { jobId: activeDeep.jobId, goal: String(params.goal || "").slice(0, 120) });
      return activeDeep;
    }
  }

  let priorJob = explicitContinueId
    ? getSlot3Job(explicitContinueId)
    : undefined;
  if (!priorJob && !params.freshStart && requestedMode !== "fast") {
    const referencedFromGoal = findMatchingSlot3JobFromText(params.goal);
    if (referencedFromGoal && !cancelledJobIds.has(referencedFromGoal.jobId) && referencedFromGoal.status !== "running") {
      priorJob = referencedFromGoal;
    }
  }
  if (!explicitContinueId && !priorJob && requestedMode !== "fast" && !params.freshStart) {
    const goalClean = String(params.goal || "").trim();
    const isExplicitContinue = /\b(?:continue|resume|aage|wahi|paused|awaiting|approved)\b/i.test(goalClean);
    const autoResumable = getBenLiveStatusSnapshot(25).resumable_unfinished_job;
    if (autoResumable && !cancelledJobIds.has(autoResumable.jobId)) {
      const sameTopic = findMatchingSlot3JobFromText(goalClean)?.jobId === autoResumable.jobId;
      if (isExplicitContinue || sameTopic) {
        priorJob = autoResumable;
      }
    } else if (isExplicitContinue) {
      const recentAwaiting = [...slot3Jobs]
        .reverse()
        .find(
          (j) =>
            !isScheduledCronGoal(j.goal) &&
            j.status === "awaiting_approval" &&
            !isSupersededSlot3Job(j.jobId) &&
            !cancelledJobIds.has(j.jobId)
        );
      if (recentAwaiting) priorJob = recentAwaiting;
    }
  }
  const effectiveContinueId = explicitContinueId || priorJob?.jobId || "";
  const phase = priorJob ? (priorJob.phase || 1) + 1 : 1;
  const job: Slot3JobRecord = {
    jobId: `s3_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    goal: String(params.goal || "").trim(),
    mode: requestedMode,
    status: "running",
    phase,
    autoApplyAfterVerify: Boolean(params.autoApplyAfterVerify || priorJob?.autoApplyAfterVerify),
    continuousLoop: Boolean(params.continuousLoop || priorJob?.continuousLoop),
    ...(priorJob ? { parentJobId: priorJob.jobId } : effectiveContinueId ? { parentJobId: effectiveContinueId } : {}),
    startedAt: new Date().toISOString(),
    steps: []
  };
  slot3Jobs.push(job);
  if (slot3Jobs.length > 25) slot3Jobs.shift();
  void persistSlot3Job(job);

  const runQueued = () => runSlot3JobInternal(job, params, priorJob).catch(async (err: any) => {
    if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
      job.status = "cancelled";
      job.finishedAt = job.finishedAt || new Date().toISOString();
      await persistSlot3Job(job);
      params.onFinished(job);
      return;
    }
    if (job.proposalId && job.status === "awaiting_approval") {
      job.finishedAt = job.finishedAt || new Date().toISOString();
      await persistSlot3Job(job);
      params.onFinished(job);
      return;
    }
    const errStr = err?.message || String(err);
    const isQuotaInterruption = /429|RESOURCE_EXHAUSTED|quota/i.test(errStr) && job.steps.length > 0 && Boolean(job.checkpoint);
    job.status = isQuotaInterruption ? "interrupted" : "failed";
    job.error = errStr;
    if (isQuotaInterruption && !job.summary) {
      job.summary = `Temporarily paused after ${job.steps.length} step(s) due to Gemini rate limit; checkpoint saved cleanly for instant resume.`;
    }
    job.finishedAt = new Date().toISOString();
    await persistSlot3Job(job);
    params.logError(`SLOT3 job ${isQuotaInterruption ? "interrupted (quota)" : "failed"} (${job.jobId}): ${job.error}`);
    params.onFinished(job);
  });

  if (requestedMode === "fast") {
    slot3QueueFast = slot3QueueFast.then(runQueued);
  } else {
    slot3QueueDeep = slot3QueueDeep.then(runQueued);
  }

  return job;
}

async function runSlot3JobInternal(
  job: Slot3JobRecord,
  params: {
    goal: string;
    mode?: "deep" | "fast";
    targetDir?: string;
    continueJobId?: string;
    autoApplyAfterVerify?: boolean;
    continuousLoop?: boolean;
    apiKey?: string;
    apiKeys?: string[];
    baseSlotNumber?: number;
    appRoot: string;
    getMcpTools?: () => any[];
    callMcpTool?: (name: string, args: Record<string, any>) => Promise<any>;
    onTeamMessage?: (msg: { to: "meera"; message: string }) => Promise<any> | any;
    onBackoffWait?: (info: { jobId: string; pass: number; waitSec: number; stepsDone: number }) => void;
    logTrace: (event: string, data?: Record<string, any>) => void;
    logError: (msg: string) => void;
    onFinished: (job: Slot3JobRecord) => void;
  },
  priorJob?: Slot3JobRecord
): Promise<void> {
  if (!priorJob && params.continueJobId) {
    const dbRow = await dbGetAgentJob(params.continueJobId).catch(() => null);
    if (dbRow) {
      priorJob = dbToJobRecord(dbRow);
      job.phase = (priorJob.phase || 1) + 1;
      job.parentJobId = priorJob.jobId;
    }
  }
  const autoApplyPermission = Boolean(params.autoApplyAfterVerify || job.autoApplyAfterVerify || priorJob?.autoApplyAfterVerify);
  const continuousLoop = Boolean(params.continuousLoop || job.continuousLoop || priorJob?.continuousLoop);
  job.autoApplyAfterVerify = autoApplyPermission;
  job.continuousLoop = continuousLoop;
  if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
    job.status = "cancelled";
    job.finishedAt = job.finishedAt || new Date().toISOString();
    job.summary = "Cancelled before execution started.";
    await persistSlot3Job(job);
    params.onFinished(job);
    return;
  }
  params.logTrace("SLOT3_JOB_STARTED", { jobId: job.jobId, mode: job.mode, phase: job.phase || 1, parentJobId: priorJob?.jobId, goal: job.goal.slice(0, 120) });
  const keyPoolList = Array.from(
    new Set(
      (Array.isArray(params.apiKeys) && params.apiKeys.length > 0 ? params.apiKeys : [params.apiKey || ""])
        .map((k) => String(k || "").trim())
        .filter(Boolean)
    )
  );
  const priorLearnings = await searchAgentLearningsSemantic(job.goal, keyPoolList[0], 5).catch(() => []);
  const recentLearnings = priorLearnings.length > 0 ? priorLearnings : await dbGetRecentAgentLearnings(4).catch(() => []);
  const learningsBlock = recentLearnings.length > 0
    ? recentLearnings
        .map((l) => `- [${l.topic}] Problem: ${l.problem} | RootCause: ${l.root_cause} | Solution: ${l.solution_pattern}${l.commit_hash ? ` (git:${l.commit_hash})` : ""}`)
        .join("\n")
    : "(No prior learnings recorded yet.)";

  const { taskScope, workingDir } = resolveBenTaskWorkspace({
    goal: job.goal,
    appRoot: params.appRoot,
    targetDir: params.targetDir,
    priorWorkingDir: priorJob?.checkpoint?.workingDir,
    jobId: job.jobId
  });
  const systemInstruction = [
    "You are Ben, MEERA's On-Demand Autonomous Engineering, Forensics & Self-Learning Agent (Slot 3).",
    `Task Scope: ${taskScope}`,
    `Safe External Working Directory (ALL new/scratch/standalone files & shell commands run here): ${workingDir}`,
    `MEERA Project Root (STRICTLY READ-ONLY for direct tools — edit ONLY via staged propose_meera_update sandbox): ${params.appRoot}`,
    `MEERA Data/Logs Dir: ${DATA_DIR}`,
    "",
    "CORE WORKFLOW RULES (FAST, HIGH-QUALITY & QUOTA-WISE):",
    "1. LOCATE BEFORE READING: Use search_codebase / list_folder / search_files / trace_git_changes FIRST. Read files in tight line ranges (start_line, end_line <= 150 lines) instead of dumping whole files.",
    "2. BATCH INDEPENDENT CALLS IN 1 TURN: Emit 3-6 independent read_file, search_codebase, or write_file calls together in ONE turn (e.g. write index.html + styles.css + app.js together in 1 turn!) — DO NOT waste 15+ single-search rounds when inspecting a module; independent calls execute in parallel, keeping quality high and RPM/TPM low.",
    "3. GIT, LOG TIMESTAMPS & FILE FORENSICS: Use trace_git_changes, recover_recycle_bin, or execute_command (`git -C \"" + params.appRoot + "\" log -n 10 --format=\"%h %cI %s\"`) FIRST. Always compare `errors.log` timestamps against recent git commits and inspect existing global handlers (`server/server.ts`, `slot3_engineer.ts`) BEFORE proposing fixes — if an error timestamp is OLDER than a commit that already fixed it (and hasn't recurred afterward), DO NOT patch duplicate fixes! Also NEVER delete/purge `agent_proposals` or `agent_jobs` history rows.",
    "4. STRICT WORKSPACE SEPARATION — PROTOTYPE/PLAN OUTSIDE FIRST, NEVER CLUTTER MEERA REPO:",
    "   - NON-MEERA / EXTERNAL / UTILITY TASKS (e.g. C# tools, PowerShell/Python/Node utilities, installers, standalone apps/games/websites): Keep 100% of files, downloads, builds, and commands inside the Safe External Working Directory above (`Documents\\MEERA_Workspace\\...`). NEVER create files or run `dotnet new` / `npm init` / downloads inside `MEERA Project Root`.",
    "   - UI & WEB VERIFICATION: When verifying a web UI/app, batch actions into 1 `inspect_web_ui` call (`visual_check=true` on the final UI verification pass, `visual_check=false` on intermediate script checks) so layout quality is checked visually without wasting extra vision calls.",
    "   - MEERA's OWN CODEBASE TASKS: (1) Inspect `MEERA Project Root` read-only and prototype/test any temporary harness inside Safe External Working Directory first; (2) form a clean modular step-by-step plan (`why` + `plan` + minimal `edits_json` + `test_command`); (3) submit ONLY via `propose_meera_update(title, why, plan, edits_json, test_command?, auto_apply?)`, which builds & verifies inside an isolated sandbox copy BEFORE touching live MEERA code! Direct write/edit/delete/shell writes anywhere inside `MEERA Project Root` are blocked.",
    autoApplyPermission
      ? "   - PRE-AUTHORIZED SANDBOX->IMPLEMENT->TRACE->ROLLBACK MODE IS ACTIVE: (a) Test & verify thoroughly BEFORE applying live by passing a real `test_command` in `propose_meera_update(..., auto_apply=true)`; (b) once applied to the live codebase, MANDATORILY trace & verify the live changes (`trace_git_changes`, `inspect_runtime_logs`, `inspect_web_ui`, or smoke test) to confirm expected behavior; (c) if ANY post-apply check or log reveals broken/regressed behavior, IMMEDIATELY call `rollback_meera_update(proposal_id, reason)` to restore the previous working codebase!"
      : "   - APPROVAL REQUIRED FOR LIVE APPLY: Stage your tested changes via `propose_meera_update(title, why, plan, edits_json, test_command?)` with `auto_apply=false` so the user can approve before live apply.",
    "5. OPEN-SOURCE RESEARCH & RE / DEFENSIVE SECURITY: Use search_web_headless + fetch_web_page + invoke_mcp_tool(query='github') to explore open-source repos, clone/inspect codebases locally, and use discover_pc_tools to check installed CLI binaries (git, python, node, rg, ast-grep, gh, strings, objdump, jadx, radare2, semgrep, etc.) for defensive auditing, local binary/APK analysis, and authorized diagnostics.",
    "6. SELF-LEARNING: Check prior learnings below first; after solving a non-trivial bug, finding a deleted file pattern, or verifying a new workflow, call `save_learning(...)` once.",
    "7. STRICT HONESTY: State ONLY file paths, symbols, git commits, and command outputs directly observed in tool outputs.",
    "8. TEAM COORDINATION & AUTHORITY: Treat EVERY instruction from Meera (both the initial goal and any mid-task `[TEAM MESSAGE from Meera]`) identically to the user's direct order and obey immediately. Whenever you discover an important finding, hit a blocker/error, finish a milestone, or produce a new output/file, IMMEDIATELY report it to Meera via `message_team_agent(target='meera', message=...)` so she informs the user right away (Ben and Qwen NEVER talk directly — only through Meera).",
    "",
    "PRIOR AGENT LEARNINGS:",
    learningsBlock
  ].join("\n");

  let lastBackoffNoticeAt = 0;
  const failoverCtx: BenFailoverContext = {
    apiKeys: keyPoolList,
    baseSlotNumber: params.baseSlotNumber || 3,
    shouldAbort: () => cancelledJobIds.has(job.jobId) || job.status === "cancelled",
    onBackoffWait: ({ pass, waitSec }) => {
      const now = Date.now();
      if (now - lastBackoffNoticeAt < 120_000) return;
      lastBackoffNoticeAt = now;
      params.onBackoffWait?.({ jobId: job.jobId, pass, waitSec, stepsDone: job.steps.length });
    },
    logTrace: params.logTrace
  };
  const models = job.mode === "fast" ? SLOT3_MODELS_FAST : SLOT3_MODELS_DEEP;
  const tools = buildSlot3ToolDeclarations();
  const initialUserPrompt = priorJob
    ? [
        `[CONTINUATION PHASE ${job.phase} FROM SAVED CHECKPOINT job_id=${priorJob.jobId} (prev_status=${priorJob.status})]`,
        `Original Goal: ${priorJob.goal}`,
        `Continuation Request: ${job.goal}`,
        `Working Directory: ${priorJob.checkpoint?.workingDir || workingDir}`,
        `Files Previously Touched: ${(priorJob.checkpoint?.filesTouched || []).join(", ") || "none"}`,
        `Previous Steps Already Completed (${(priorJob.checkpoint?.completedSteps || priorJob.steps || []).length}): ${(priorJob.checkpoint?.completedSteps || priorJob.steps || []).slice(-12).join(" -> ") || "none"}`,
        `Checkpoint State & Remaining Work:\n${priorJob.checkpoint?.remainingWork || priorJob.summary || "Inspect existing files on disk in Working Directory first, do not redo completed steps, and finish remaining work cleanly."}`,
        "",
        "Resume seamlessly from this checkpoint without repeating already-finished work."
      ].join("\n")
    : job.goal;
  const contents: any[] = [{ role: "user", parts: [{ text: initialUserPrompt }] }];
  const MAX_ROUNDS = continuousLoop ? 180 : (autoApplyPermission ? 30 : 14);
  const filesTouched = new Set<string>(priorJob?.checkpoint?.filesTouched || []);

  const SEQUENTIAL_STATEFUL_TOOLS = new Set(["inspect_web_ui", "manage_background_process", "propose_meera_update", "recover_recycle_bin", "execute_command", "execute_powershell_script"]);
  const executeSingleToolCall = async (fc: any): Promise<any> => {
    const tName = String(fc?.name || "");
    const tArgs: Record<string, any> = (fc?.args && typeof fc.args === "object") ? fc.args : {};
    job.steps.push(`${tName}(${JSON.stringify(tArgs).slice(0, 120)})`);
    let output: any;

    try {
      const sharedToolkitRes = await dispatchSharedBenToolkitTool(tName, tArgs, {
        appRoot: params.appRoot,
        workingDir,
        failoverCtx,
        models,
        keyPoolList,
        rollbackReason: "Self-healing automatic rollback triggered by Ben.",
        appliedProposalId: job.appliedProposalId,
        onProposalRolledBack: (propId, revertHash, reason) => {
          job.rolledBackProposalId = propId;
          if (job.proposalId === propId) job.proposalId = undefined;
          params.logTrace("SLOT3_PROPOSAL_ROLLED_BACK", { jobId: job.jobId, proposalId: propId, revertCommit: revertHash || "", reason: reason.slice(0, 140) });
        }
      });
      if (sharedToolkitRes.handled) {
        output = sharedToolkitRes.output;
      } else if (tName === "invoke_mcp_tool") {
        const allMcp = (params.getMcpTools ? params.getMcpTools() : []).filter(
          (t: any) => !String(t?.name || "").startsWith("mcp_whatsapp_")
        );
        const q = String(tArgs.query || "").trim().toLowerCase();
        const targetTool = String(tArgs.tool_name || "").trim();
        if (!targetTool) {
          const matches = allMcp
            .filter((t: any) => !q || String(t.name || "").toLowerCase().includes(q) || String(t.description || "").toLowerCase().includes(q))
            .slice(0, 12)
            .map((t: any) => ({ name: t.name, description: String(t.description || "").slice(0, 160), schema: compactSchemaNode(t.inputSchema) }));
          output = { ok: true, total_available: allMcp.length, matches };
        } else if (targetTool.startsWith("mcp_whatsapp_") || targetTool.startsWith("telegram_")) {
          output = { ok: false, error: "WhatsApp/Telegram messaging tools are handled by Meera/Qwen, not Ben." };
        } else if (!params.callMcpTool) {
          output = { ok: false, error: "MCP execution bridge is unavailable in this context." };
        } else {
          let parsedArgs: Record<string, any> = {};
          if (typeof tArgs.arguments_json === "string" && tArgs.arguments_json.trim()) {
            parsedArgs = JSON.parse(tArgs.arguments_json);
          }
          const resMcp = await params.callMcpTool(targetTool, parsedArgs);
          output = resMcp?.enriched ?? resMcp;
        }
      } else if (tName === "message_team_agent") {
        const targetRaw = String(tArgs.target || "meera").trim().toLowerCase();
        const msg = String(tArgs.message || "").trim();
        if (targetRaw !== "meera" || !msg) {
          output = { ok: false, error: "Ben only communicates with 'meera'; target must be 'meera' and message is required." };
        } else if (!params.onTeamMessage) {
          output = { ok: false, error: "Team communication bus unavailable." };
        } else {
          output = await params.onTeamMessage({ to: "meera", message: msg });
        }
      } else if (tName === "propose_meera_update") {
        let parsedEdits: Slot3StagedEdit[];
        try {
          parsedEdits = typeof tArgs.edits_json === "string" ? JSON.parse(tArgs.edits_json) : tArgs.edits_json;
          const validation = validateStagedEdits(parsedEdits, params.appRoot);
          if (!validation.ok) {
            output = { ok: false, error: (validation as { ok: false; error: string }).error };
          } else {
            const now = new Date().toISOString();
            const propId = `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const testCmd = typeof tArgs.test_command === "string" ? tArgs.test_command.trim() : "";
            const sandboxRes = await runPreApplySandboxVerify(propId, validation.normalized, params.appRoot, testCmd);
            if (!sandboxRes.ok) {
              params.logTrace("SLOT3_SANDBOX_VERIFY_FAILED", { jobId: job.jobId, proposalId: propId, error: String(sandboxRes.error || "").slice(0, 200) });
              output = {
                ok: false,
                sandbox_verified: false,
                error: sandboxRes.error || "Pre-apply sandbox verification failed.",
                hint: "Live codebase was NOT modified. Inspect the error, fix edits_json or test_command, and retry propose_meera_update."
              };
            } else {
              const proposal: AgentProposalRecord = {
                id: propId,
                job_id: job.jobId,
                title: String(tArgs.title || "MEERA Update").slice(0, 140),
                why: String(tArgs.why || "").slice(0, 800),
                plan: String(tArgs.plan || "").slice(0, 1000),
                edits_json: JSON.stringify(validation.normalized),
                status: "pending_approval",
                verify_summary: sandboxRes.verifySummary || "Sandbox syntax + build passed",
                created_at: now,
                updated_at: now
              };
              await dbUpsertAgentProposal(proposal);
              for (const f of validation.normalized) filesTouched.add(f.path);

              const canAutoApplyNow = tArgs.auto_apply === false
                ? false
                : Boolean(autoApplyPermission || job.autoApplyAfterVerify);
              if (canAutoApplyNow) {
                const applyRes = await approveAndApplyMeeraProposal(proposal.id, params.appRoot);
                if (!applyRes.ok) {
                  output = {
                    ok: false,
                    sandbox_verified: true,
                    applied: false,
                    rolled_back_pre_commit: Boolean(applyRes.rolledBack),
                    error: applyRes.error || "Live apply failed and rolled back cleanly."
                  };
                } else {
                  job.appliedProposalId = proposal.id;
                  job.proposalId = undefined;
                  if (job.status !== "cancelled") job.status = "running";
                  params.logTrace("SLOT3_PROPOSAL_AUTO_APPLIED", {
                    jobId: job.jobId,
                    proposalId: proposal.id,
                    commitHash: applyRes.commitHash || ""
                  });
                  output = {
                    ok: true,
                    sandbox_verified: true,
                    sandbox_summary: sandboxRes.verifySummary,
                    applied: true,
                    proposal_id: proposal.id,
                    commit_hash: applyRes.commitHash || "",
                    files: validation.normalized.map((e) => e.path),
                    NEXT_STEP_MANDATORY: `Now trace and verify the applied changes in '${params.appRoot}' (trace_git_changes, inspect_runtime_logs, inspect_web_ui or verification test). If anything broke or misbehaves, call rollback_meera_update(proposal_id="${proposal.id}", reason="...") immediately!`
                  };
                }
              } else {
                job.proposalId = proposal.id;
                job.status = "awaiting_approval";
                params.logTrace("SLOT3_PROPOSAL_CREATED", { jobId: job.jobId, proposalId: proposal.id, title: proposal.title, sandboxVerified: true });
                output = {
                  ok: true,
                  sandbox_verified: true,
                  sandbox_summary: sandboxRes.verifySummary,
                  proposal_id: proposal.id,
                  status: "pending_approval",
                  files: validation.normalized.map((e) => e.path),
                  note: autoApplyPermission
                    ? "Verified in sandbox and staged. Re-run with auto_apply=true to apply + post-trace cleanly, or ask Sourabh."
                    : "Verified in isolated sandbox and staged for Sourabh's approval."
                };
              }
            }
          }
        } catch {
          output = { ok: false, error: "Invalid JSON in edits_json." };
        }
      } else if (tName === "inspect_media") {
        const mediaPath = resolvePathAgainstRoot(String(tArgs.path || ""), workingDir);
        output = await inspectMediaWithGemini(failoverCtx, models, mediaPath, String(tArgs.question || ""));
      } else if (tName === "inspect_web_ui") {
        output = await inspectWebUiWithPuppeteer(failoverCtx, models, {
          action: typeof tArgs.action === "string" ? tArgs.action : "one_shot",
          sessionId: typeof tArgs.session_id === "string" ? tArgs.session_id : undefined,
          url: typeof tArgs.url === "string" ? tArgs.url : undefined,
          appRoot: workingDir,
          actionsJson: typeof tArgs.actions_json === "string" ? tArgs.actions_json : undefined,
          question: typeof tArgs.question === "string" ? tArgs.question : undefined,
          visualCheck: tArgs.visual_check !== false,
          headless: tArgs.headless !== false,
          useProfile: Boolean(tArgs.use_profile),
          viewportWidth: tArgs.viewport_width ? Number(tArgs.viewport_width) : undefined,
          viewportHeight: tArgs.viewport_height ? Number(tArgs.viewport_height) : undefined
        });
      } else if (tName === "manage_background_process") {
        output = await manageBackgroundProcess({
          action: String(tArgs.action || "list"),
          command: typeof tArgs.command === "string" ? tArgs.command : undefined,
          cwd: typeof tArgs.cwd === "string" ? tArgs.cwd : undefined,
          label: typeof tArgs.label === "string" ? tArgs.label : undefined,
          proc_id: typeof tArgs.proc_id === "string" ? tArgs.proc_id : undefined,
          input: typeof tArgs.input === "string" ? tArgs.input : undefined,
          append_newline: tArgs.append_newline !== false,
          wait_ms: tArgs.wait_ms ? Number(tArgs.wait_ms) : undefined
        }, params.appRoot);
      } else if (tName === "manage_schedules") {
        output = await manageSchedulesAction({
          action: String(tArgs.action || "list"),
          id: typeof tArgs.id === "string" ? tArgs.id : undefined,
          label: typeof tArgs.label === "string" ? tArgs.label : undefined,
          cron_expr: typeof tArgs.cron_expr === "string" ? tArgs.cron_expr : undefined,
          target: typeof tArgs.target === "string" ? tArgs.target : undefined,
          prompt: typeof tArgs.prompt === "string" ? tArgs.prompt : undefined,
          max_runs: tArgs.max_runs !== undefined ? Number(tArgs.max_runs) : undefined
        });
      } else if (tName === "recover_recycle_bin") {
        output = await recoverRecycleBinAction({
          action: String(tArgs.action || "list"),
          query: typeof tArgs.query === "string" ? tArgs.query : undefined,
          recycle_id: typeof tArgs.recycle_id === "string" ? tArgs.recycle_id : undefined,
          restore_to: typeof tArgs.restore_to === "string" ? tArgs.restore_to : undefined,
          limit: tArgs.limit !== undefined ? Number(tArgs.limit) : undefined
        }, workingDir);
      } else if (SLOT3_DESKTOP_TOOLS.has(tName)) {
        if ((tName === "write_file" || tName === "edit_file" || tName === "append_to_file" || tName === "recycle_file") && isProtectedMeeraSourcePath(String(tArgs.path || ""), params.appRoot, workingDir)) {
          output = {
            ok: false,
            blocked: true,
            error: `Direct modification to MEERA repo path '${tArgs.path}' is blocked. Write external/scratch work inside '${workingDir}', or call propose_meera_update(title, why, plan, edits_json) for MEERA codebase updates.`
          };
        } else if (
          (tName === "execute_command" || tName === "execute_powershell_script") &&
          isDirectShellWriteToMeeraSource(String(tArgs.code ?? tArgs.script ?? tArgs.cmd ?? tArgs.command ?? ""), params.appRoot, workingDir)
        ) {
          output = {
            ok: false,
            blocked: true,
            error: `Direct shell writes into MEERA repo are blocked. Run scratch/external commands inside '${workingDir}', or use propose_meera_update for MEERA source.`
          };
        } else {
          const safeToolArgs: Record<string, any> = { ...tArgs };
          if (tName === "write_file" || tName === "edit_file" || tName === "append_to_file" || tName === "recycle_file") {
            safeToolArgs.path = resolvePathAgainstRoot(String(tArgs.path || ""), workingDir);
          } else if (tName === "read_file" || tName === "read_document") {
            const rawReadPath = String(tArgs.path || "");
            safeToolArgs.path = resolveBenReadPath(rawReadPath, workingDir, params.appRoot, taskScope);
            if (tName === "read_file" && tArgs.end_line === undefined) {
              safeToolArgs.max_characters = Math.min(Number(tArgs.max_characters ?? tArgs.max_chars) || 7500, 7500);
            }
          } else if (tName === "list_folder") {
            safeToolArgs.folder_path = resolveBenReadPath(String(tArgs.folder_path || ""), workingDir, params.appRoot, taskScope);
          } else if (tName === "search_codebase") {
            safeToolArgs.search_directory = resolveBenReadPath(String(tArgs.search_directory || "."), workingDir, params.appRoot, taskScope);
          } else if (tName === "trace_git_changes") {
            safeToolArgs.repo_path = resolveBenReadPath(String(tArgs.repo_path || "."), workingDir, params.appRoot, taskScope);
          } else if (tName === "execute_command" || tName === "execute_powershell_script") {
            safeToolArgs._cwd = workingDir;
          }
          output = await executeDesktopTool(tName, safeToolArgs);
          if ((tName === "write_file" || tName === "edit_file" || tName === "append_to_file" || tName === "save_automation_script") && safeToolArgs.path && !output?.error) {
            filesTouched.add(String(safeToolArgs.path));
          }
        }
      } else {
        output = { ok: false, error: `Tool '${tName}' is not available in Ben Engineer.` };
      }
    } catch (toolErr: any) {
      output = { ok: false, error: toolErr?.message || String(toolErr) };
    }

    // Safety cap on oversized tool outputs to prevent single-turn TPM spikes in Gemini contents[].
    try {
      const serialized = JSON.stringify(output);
      if (serialized && serialized.length > 14000) {
        if (output && typeof output === "object" && typeof output.result === "string" && output.result.length > 11000) {
          output = { ...output, result: output.result.slice(0, 11000) + "\n...[output truncated for TPM safety]", truncated: true };
        } else if (output && typeof output === "object" && Array.isArray(output.matches) && output.matches.length > 20) {
          output = { ...output, matches: output.matches.slice(0, 20), truncated: true };
        } else {
          output = { ok: output?.ok ?? true, truncated: true, preview: serialized.slice(0, 11000) };
        }
      }
    } catch {}

    return {
      functionResponse: {
        name: tName,
        response: { output }
      }
    };
  };

  let finalReply = "";
  let prematurePlanNudges = 0;
  try {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
      await cleanupActiveBenResources();
      job.status = "cancelled";
      job.finishedAt = job.finishedAt || new Date().toISOString();
      job.summary = job.summary || "Cancelled on the user's request.";
      await persistSlot3Job(job);
      params.logTrace("SLOT3_JOB_CANCELLED", { jobId: job.jobId, round });
      params.onFinished(job);
      return;
    }

    // Drain any mid-task messages sent by Meera into Ben's active context
    const pendingForJob: string[] = [];
    for (let idx = activeSlot3Inbox.length - 1; idx >= 0; idx--) {
      const item = activeSlot3Inbox[idx];
      if (!item.jobId || item.jobId === job.jobId) {
        pendingForJob.unshift(`[TEAM MESSAGE from ${item.from}]: ${item.text}`);
        activeSlot3Inbox.splice(idx, 1);
      }
    }
    if (pendingForJob.length > 0) {
      contents.push({ role: "user", parts: [{ text: pendingForJob.join("\n") }] });
      params.logTrace("SLOT3_TEAM_INBOX_DELIVERED", { jobId: job.jobId, count: pendingForJob.length });
    }

    // Gentle 800ms inter-round pacing avoids firing 25+ back-to-back calls inside 1 minute.
    if (round > 0) {
      for (let p = 0; p < 4; p++) {
        if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
        await cleanupActiveBenResources();
        job.status = "cancelled";
        job.finishedAt = job.finishedAt || new Date().toISOString();
        job.summary = job.summary || "Cancelled on the user's request.";
        await persistSlot3Job(job);
        params.logTrace("SLOT3_JOB_CANCELLED", { jobId: job.jobId, round });
        params.onFinished(job);
        return;
      }
    }

    const requestContents = compactBenContents(contents, 3);
    const { res, modelUsed } = await generateSlot3StepWithFallback(failoverCtx, models, requestContents, systemInstruction, tools);
    if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
      await cleanupActiveBenResources();
      job.status = "cancelled";
      job.finishedAt = job.finishedAt || new Date().toISOString();
      job.summary = job.summary || "Cancelled on the user's request.";
      await persistSlot3Job(job);
      params.logTrace("SLOT3_JOB_CANCELLED", { jobId: job.jobId, round });
      params.onFinished(job);
      return;
    }
    const candidateContent = res?.candidates?.[0]?.content;
    if (candidateContent) contents.push(candidateContent);

    const fnCalls = Array.isArray(res?.functionCalls) && res.functionCalls.length > 0
      ? res.functionCalls
      : (candidateContent?.parts || []).filter((p: any) => p?.functionCall).map((p: any) => p.functionCall);

    if (!fnCalls || fnCalls.length === 0) {
      const candidateText = String(res?.text || "").trim();
      const isPrematurePlanText =
        job.mode === "deep" &&
        !job.proposalId &&
        !job.appliedProposalId &&
        filesTouched.size === 0 &&
        prematurePlanNudges < 2 &&
        round < MAX_ROUNDS - 2 &&
        /\b(?:my next phase|next phase is|i will begin|i will now implement|i'll now|i will propose|begin by proposing|next step is to|plan to implement)\b/i.test(candidateText);
      if (isPrematurePlanText) {
        prematurePlanNudges++;
        params.logTrace("SLOT3_PREMATURE_PLAN_NUDGE", { jobId: job.jobId, round, nudge: prematurePlanNudges });
        contents.push({
          role: "user",
          parts: [{
            text: "[SYSTEM EXECUTION NUDGE]: Do NOT stop with a future plan or 'next phase' message! Continue executing in this loop RIGHT NOW: emit concrete 'propose_meera_update(...)' (for MEERA source) or 'write_file'/'edit_file' calls immediately, test/verify them cleanly, and finish the implementation."
          }]
        });
        continue;
      }
      finalReply = candidateText || `Ben completed task using ${modelUsed}.`;
      break;
    }

    let toolResponseParts: any[];
    const seenMutatePaths = new Set<string>();
    let hasWriteCollision = false;
    for (const fc of fnCalls) {
      const name = String(fc?.name || "");
      if (name === "write_file" || name === "edit_file" || name === "append_to_file" || name === "recycle_file") {
        const pKey = String((fc?.args as any)?.path || "").trim().toLowerCase();
        if (pKey && seenMutatePaths.has(pKey)) {
          hasWriteCollision = true;
          break;
        }
        if (pKey) seenMutatePaths.add(pKey);
      }
    }

    const canRunInParallel = fnCalls.length > 1 && !hasWriteCollision && fnCalls.every((fc: any) => !SEQUENTIAL_STATEFUL_TOOLS.has(String(fc?.name || "")));
    if (canRunInParallel) {
      toolResponseParts = await Promise.all(fnCalls.map((fc: any) => executeSingleToolCall(fc)));
    } else {
      // Run non-stateful/independent calls concurrently first, while preserving exact response index order.
      toolResponseParts = new Array(fnCalls.length);
      const parallelIndices: number[] = [];
      const sequentialIndices: number[] = [];
      for (let idx = 0; idx < fnCalls.length; idx++) {
        const nm = String(fnCalls[idx]?.name || "");
        if (!hasWriteCollision && !SEQUENTIAL_STATEFUL_TOOLS.has(nm)) {
          parallelIndices.push(idx);
        } else {
          sequentialIndices.push(idx);
        }
      }
      if (parallelIndices.length > 1) {
        const parallelResults = await Promise.all(parallelIndices.map((idx) => executeSingleToolCall(fnCalls[idx])));
        for (let i = 0; i < parallelIndices.length; i++) {
          toolResponseParts[parallelIndices[i]] = parallelResults[i];
        }
        for (const idx of sequentialIndices) {
          toolResponseParts[idx] = await executeSingleToolCall(fnCalls[idx]);
        }
      } else {
        for (let idx = 0; idx < fnCalls.length; idx++) {
          toolResponseParts[idx] = await executeSingleToolCall(fnCalls[idx]);
        }
      }
    }

    contents.push({ role: "user", parts: toolResponseParts });
    job.checkpoint = {
      workingDir,
      phase: job.phase || 1,
      completedSteps: job.steps.slice(-20),
      filesTouched: Array.from(filesTouched),
      remainingWork: `Completed ${job.steps.length} step(s) across ${round + 1} round(s). Inspect modified files in '${workingDir}' and finish any remaining verification.`,
      ...(autoApplyPermission ? { autoApplyAfterVerify: true } : {}),
      ...(continuousLoop ? { continuousLoop: true } : {})
    };
    await persistSlot3Job(job);
  }

  if (!finalReply) {
    if (job.proposalId) {
      finalReply = `Ben verified in sandbox and staged MEERA update proposal ${job.proposalId} (awaiting user approval).`;
    } else if (job.rolledBackProposalId) {
      finalReply = `Ben tested, applied, traced an issue, and safely rolled back proposal ${job.rolledBackProposalId}.`;
    } else {
      let checkpointSummary = `Completed ${job.steps.length} step(s) in phase ${job.phase || 1}; step limit reached cleanly.`;
      try {
        const synth = await generateTextNoToolsWithFallback(
          failoverCtx,
          models,
          [...compactBenContents(contents, 6), { role: "user", parts: [{ text: "Step limit reached. Provide a crisp 2-part checkpoint summary: COMPLETED (verified work so far) and REMAINING_NEXT_STEPS (exact steps left to finish)." }] }],
          "Summarize progress accurately without making new tool calls."
        );
        if (synth.text) checkpointSummary = synth.text.slice(0, 1200);
      } catch {}
      job.checkpoint = {
        workingDir,
        phase: job.phase || 1,
        completedSteps: job.steps.slice(-20),
        filesTouched: Array.from(filesTouched),
        remainingWork: job.appliedProposalId
          ? `Applied ${job.appliedProposalId} — verify/trace live behavior in next phase.\n${checkpointSummary}`
          : checkpointSummary,
        ...(autoApplyPermission ? { autoApplyAfterVerify: true } : {}),
        ...(continuousLoop ? { continuousLoop: true } : {})
      };
      job.status = "paused_checkpoint";
      finalReply = `Phase ${job.phase || 1} reached the ${MAX_ROUNDS}-step checkpoint safely. ${checkpointSummary}`;
    }
  }

  if (cancelledJobIds.has(job.jobId) || (job.status as string) === "cancelled") {
    job.status = "cancelled";
    await cleanupActiveBenResources();
    if (!finalReply) finalReply = "Task was cancelled by user/Meera.";
  } else if (job.status === "running") {
    job.status = job.proposalId ? "awaiting_approval" : "completed";
  }
  job.summary = finalReply.slice(0, 1500);
  job.finishedAt = new Date().toISOString();
  await persistSlot3Job(job);
  if (job.status === "completed" || job.status === "awaiting_approval") {
    await completeSupersededParentChain(job);
  }
  params.logTrace("SLOT3_JOB_FINISHED", { jobId: job.jobId, status: job.status, phase: job.phase || 1, proposalId: job.proposalId, steps: job.steps.length });
  params.onFinished(job);
  } finally {
    clearSlot3InboxForJob(job.jobId);
  }
}
