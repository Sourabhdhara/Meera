import type { Express } from "express";
import type { WebSocketServer } from "ws";
import * as fs from "fs";
import * as path from "path";
import { GoogleGenAI } from "@google/genai";
import {
  getDb,
  dbGetAllSettings,
  dbSetSettingsPatch,
  dbRemoveObsoleteSettings,
  dbGetLearnedProcedure,
  dbUpsertLearnedProcedure,
  dbDeleteLearnedProcedure
} from "../server_db";
import {
  getGeminiKeyPool,
  setGeminiApiKey,
  clearGeminiApiKey
} from "../server_paths";
import {
  decryptKeyBundle,
  encryptKeyBundle,
  isEncryptedKeyBundle,
  parseRawApiKeyList,
  resolveGeminiKeyPool
} from "../key_vault";
import {
  setCachedExtLlmConfig,
  getCachedExtLlmConfig,
  getExtLlmDefaultModel,
  normalizeExtLlmProvider,
  validateExtLlmConfig,
  isExtLlmConfigured,
  callExtLlmText,
  setCachedBenLlmConfig,
  getCachedBenLlmConfig,
  getBenLlmDefaultModel,
  normalizeBenLlmProvider,
  validateBenLlmConfig
} from "../ext_llm";
import {
  getLocalRagStatus,
  indexLocalFolders,
  localDeepResearch,
  clearLocalRagIndex
} from "../local_rag";
import { runProcedureSqlAudit } from "../procedures";
import { voiceIdManager } from "../voice_id";
import { getWindowsAutoStartEnabled } from "../utils/win_startup";
import { LOGS_DIR, logCommand, logError } from "../utils/logger";
import type { ToolResult } from "../desktop/index";

export interface SettingsAndConfigRoutesDeps {
  wss: WebSocketServer;
  callDesktopAgent: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>;
  getDesktopToolCount: () => number;
  getTriggerGracefulShutdown: () => (() => void) | null;
}

export function registerSettingsAndConfigRoutes(app: Express, deps: SettingsAndConfigRoutesDeps): void {
  const { wss, callDesktopAgent, getDesktopToolCount, getTriggerGracefulShutdown } = deps;

  app.get("/api/settings", async (_req, res) => {
    try {
      await dbRemoveObsoleteSettings();
      const settings = await dbGetAllSettings();
      if ("extLlmApiKey" in settings) delete settings.extLlmApiKey;
      if ("benLlmApiKey" in settings) delete settings.benLlmApiKey;
      if (process.platform === "win32") {
        settings.autoStart = await getWindowsAutoStartEnabled();
      }
      res.json(settings);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object") {
        return res.status(400).json({ error: "Request body must be a JSON object." });
      }
      if ("autoStart" in patch) {
        const autoRes = await callDesktopAgent(patch.autoStart ? "enableAutoStart" : "disableAutoStart", {});
        if (!autoRes.ok) {
          throw new Error(autoRes.error || "Failed to update Windows startup configuration.");
        }
      }
      const next = await dbSetSettingsPatch(patch);
      logCommand(`SETTINGS_UPDATED ${JSON.stringify(patch)}`);
      res.json(next);
    } catch (e: any) {
      logError(`SETTINGS_SAVE_ERROR: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/voice-id/status", (_req, res) => {
    res.json(voiceIdManager.getStatus());
  });

  app.post("/api/voice-id/download-model", async (_req, res) => {
    const out = await voiceIdManager.ensureModelDownloaded();
    if (!out.ok) return res.status(500).json(out);
    await voiceIdManager.warmup();
    res.json({ ...out, status: voiceIdManager.getStatus() });
  });

  app.post("/api/voice-id/toggle", (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    voiceIdManager.setEnabled(enabled);
    logCommand(`VOICE_ID_TOGGLE enabled=${enabled}`);
    res.json(voiceIdManager.getStatus());
  });

  app.post("/api/voice-id/forget", (req, res) => {
    const role = String(req.body?.role || "owner").toLowerCase();
    const name = String(req.body?.name || "").trim();
    const ok = role === "relation" && name
      ? voiceIdManager.forgetRelation(name)
      : voiceIdManager.forgetOwner();
    logCommand(`VOICE_ID_FORGET role=${role} name=${name || "-"} ok=${ok}`);
    res.json({ ok, status: voiceIdManager.getStatus() });
  });

  app.get("/api/procedures", async (_req, res) => {
    try {
      const report = await runProcedureSqlAudit(30);
      res.json({ ok: true, ...report });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/procedures/:id/toggle", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const row = await dbGetLearnedProcedure(id);
      if (!row) return res.status(404).json({ ok: false, error: "Procedure not found." });
      const enable = Boolean(req.body?.enabled);
      row.status = enable ? (row.success_count >= 2 ? "verified" : "draft") : "disabled";
      row.updated_at = new Date().toISOString();
      await dbUpsertLearnedProcedure(row);
      logCommand(`PROCEDURE_TOGGLE id=${row.id} status=${row.status}`);
      res.json({ ok: true, id: row.id, status: row.status });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/procedures/:id/reverify", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const row = await dbGetLearnedProcedure(id);
      if (!row) return res.status(404).json({ ok: false, error: "Procedure not found." });
      row.status = "verified";
      row.consecutive_fails = 0;
      row.last_verified_at = new Date().toISOString();
      row.updated_at = row.last_verified_at;
      await dbUpsertLearnedProcedure(row);
      logCommand(`PROCEDURE_REVERIFY id=${row.id}`);
      res.json({ ok: true, id: row.id, status: row.status });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || String(e) });
    }
  });

  app.delete("/api/procedures/:id", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const deleted = await dbDeleteLearnedProcedure(id);
      if (!deleted) return res.status(404).json({ ok: false, error: "Procedure not found." });
      logCommand(`PROCEDURE_DELETE id=${id}`);
      res.json({ ok: true, id });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || String(e) });
    }
  });

  app.get("/api/config/apikey", async (_req, res) => {
    try { await getDb(); } catch { }
    const pool = getGeminiKeyPool();
    res.json({
      hasApiKey: pool.keys.length > 0,
      isBundle: pool.isBundle,
      keyCount: pool.keys.length,
      slots: pool.slots
    });
  });

  app.post("/api/config/key-bundle/encrypt", (req, res) => {
    try {
      const rawKeys = req.body?.keys ?? req.body?.apiKey ?? "";
      const passphrase = typeof req.body?.passphrase === "string" ? req.body.passphrase : "";
      const keys = parseRawApiKeyList(rawKeys);
      if (keys.length === 0) {
        return res.status(400).json({ error: "Enter at least one valid API key to merge and encrypt." });
      }
      const masterKey = encryptKeyBundle(keys, passphrase);
      const pool = resolveGeminiKeyPool(masterKey, passphrase);
      res.json({
        ok: true,
        masterKey,
        keyCount: pool.keys.length,
        isLocked: Boolean(passphrase.trim()),
        slots: pool.slots
      });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Failed to encrypt API key bundle." });
    }
  });

  app.post("/api/config/key-bundle/decrypt", (req, res) => {
    try {
      const masterKey = String(req.body?.masterKey ?? req.body?.apiKey ?? "").trim();
      const passphrase = typeof req.body?.passphrase === "string" ? req.body.passphrase : "";
      if (!masterKey) {
        return res.status(400).json({ error: "Master Key string is required." });
      }
      const keys = isEncryptedKeyBundle(masterKey)
        ? decryptKeyBundle(masterKey, passphrase)
        : parseRawApiKeyList(masterKey);
      if (keys.length === 0) {
        return res.status(400).json({ error: "No API keys found inside the supplied input." });
      }
      const pool = resolveGeminiKeyPool(keys.join("\n"));
      res.json({
        ok: true,
        keys,
        keyCount: pool.keys.length,
        slots: pool.slots
      });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Failed to decrypt Master Key." });
    }
  });

  app.post("/api/config/apikey", async (req, res) => {
    try {
      const rawInput: string = (req.body?.apiKey ?? "").toString().trim();
      const passphrase: string = typeof req.body?.passphrase === "string" ? req.body.passphrase : "";
      if (!rawInput) {
        return res.status(400).json({ error: "API key or Master Key is required." });
      }
      let pool;
      try {
        pool = resolveGeminiKeyPool(rawInput, passphrase);
      } catch (parseErr: any) {
        return res.status(400).json({ error: parseErr?.message || "Invalid Master Key bundle." });
      }
      if (!pool.voiceKey) {
        return res.status(400).json({ error: "No valid API key found." });
      }
      const checkCount = Math.min(pool.keys.length, 4);
      const slotHealth: Array<{ slot: number; status: "ok" | "quota_zero" | "soft_fail" | "auth_error"; message: string }> = [];
      const warnings: string[] = [];
      const validationResults = await Promise.all(
        pool.keys.slice(0, checkCount).map(async (candidateKey, i) => {
          try {
            const test = new GoogleGenAI({ apiKey: candidateKey });
            const pager = await test.models.list();
            await pager[Symbol.asyncIterator]().next();
            return { slot: i + 1, status: "ok" as const, message: "Healthy", authRejected: false };
          } catch (e: any) {
            const msg = String(e?.message || e);
            if (/API[_ ]?KEY|PERMISSION_DENIED|UNAUTHENTICATED|invalid|401|403/i.test(msg)) {
              logError(`APIKEY_VALIDATION_REJECTED (slot ${i + 1}): ${msg}`);
              return { slot: i + 1, status: "auth_error" as const, message: "Rejected by Google (invalid key).", authRejected: true };
            }
            if (/quota_limit_value["']?\s*:\s*["']?0\b/i.test(msg)) {
              const locMatch = msg.match(/"quota_location"\s*:\s*"([^"]+)"/i);
              const projMatch = msg.match(/project_number:(\d+)/i);
              const detail = `Slot ${i + 1} has 0 quota in ${locMatch?.[1] || "this region"}${projMatch?.[1] ? ` (project ${projMatch[1]})` : ""} — create a key in a NEW Google Cloud project.`;
              logError(`APIKEY_VALIDATION_ZERO_QUOTA (slot ${i + 1}): ${msg}`);
              return { slot: i + 1, status: "quota_zero" as const, message: detail, authRejected: false };
            }
            logError(`APIKEY_VALIDATION_SOFT_FAIL (slot ${i + 1}, saving anyway): ${msg}`);
            return { slot: i + 1, status: "soft_fail" as const, message: `Slot ${i + 1} check warning (saved anyway).`, authRejected: false };
          }
        })
      );
      for (const r of validationResults) {
        if (r.authRejected) {
          return res.status(400).json({ error: `Key in Slot ${r.slot} was rejected by Google. Check it and try again.` });
        }
        slotHealth.push({ slot: r.slot, status: r.status, message: r.message });
        if (r.status === "quota_zero" || r.status === "soft_fail") warnings.push(r.message);
      }
      const valueToStore =
        pool.keys.length > 1 || isEncryptedKeyBundle(rawInput)
          ? encryptKeyBundle(pool.keys)
          : pool.keys[0];
      await setGeminiApiKey(valueToStore);
      logCommand(`APIKEY_SAVED (slots=${pool.keys.length}, bundle=${pool.isBundle}, warnings=${warnings.length})`);
      wss.clients.forEach((client) => {
        try { client.close(1000, "API key updated"); } catch { }
      });
      res.json({
        ok: true,
        hasApiKey: true,
        isBundle: pool.isBundle,
        keyCount: pool.keys.length,
        slots: pool.slots,
        slotHealth,
        warnings,
        ...(pool.keys.length > 1 ? { masterKey: valueToStore } : {})
      });
    } catch (e: any) {
      logError(`APIKEY_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save API key." });
    }
  });

  app.get("/api/config/ext-llm", async (_req, res) => {
    const cfg = getCachedExtLlmConfig();
    res.json({
      provider: cfg.provider,
      hasKey: Boolean(cfg.apiKey),
      model: cfg.model || getExtLlmDefaultModel(cfg.provider)
    });
  });

  app.post("/api/config/ext-llm", async (req, res) => {
    try {
      const provider = normalizeExtLlmProvider(req.body?.provider);
      const rawKey = String(req.body?.apiKey || "").trim();
      const rawModel = String(req.body?.model || "").trim();
      if (provider === "none") {
        setCachedExtLlmConfig({ provider: "none", apiKey: "", model: "" });
        await dbSetSettingsPatch({ extLlmProvider: "none", extLlmApiKey: "", extLlmModel: "" });
        return res.json({ ok: true, provider: "none", hasKey: false, model: "" });
      }
      const existing = getCachedExtLlmConfig();
      const finalKey = rawKey || existing.apiKey;
      if (!finalKey) return res.status(400).json({ error: "API key is required for the selected provider." });
      const finalModel = rawModel || getExtLlmDefaultModel(provider);
      const check = await validateExtLlmConfig({ provider, apiKey: finalKey, model: finalModel });
      if (!check.ok) return res.status(400).json({ error: check.error || "Provider validation failed." });
      const savedModel = check.resolvedModel || finalModel;
      setCachedExtLlmConfig({ provider, apiKey: finalKey, model: savedModel });
      await dbSetSettingsPatch({ extLlmProvider: provider, extLlmApiKey: finalKey, extLlmModel: savedModel });
      logCommand(`EXT_LLM_SAVED (provider=${provider}, model=${savedModel})`);
      res.json({ ok: true, provider, hasKey: true, model: savedModel });
    } catch (e: any) {
      logError(`EXT_LLM_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save external LLM config." });
    }
  });

  app.delete("/api/config/ext-llm", async (_req, res) => {
    try {
      setCachedExtLlmConfig({ provider: "none", apiKey: "", model: "" });
      await dbSetSettingsPatch({ extLlmProvider: "none", extLlmApiKey: "", extLlmModel: "" });
      logCommand("EXT_LLM_REMOVED");
      res.json({ ok: true, provider: "none", hasKey: false, model: "" });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || "Failed to remove external LLM config." });
    }
  });

  app.get("/api/config/ben-llm", async (_req, res) => {
    const cfg = getCachedBenLlmConfig();
    res.json({
      provider: cfg.provider,
      hasKey: Boolean(cfg.apiKey),
      model: cfg.model || getBenLlmDefaultModel(cfg.provider),
      primary: Boolean(cfg.primary)
    });
  });

  app.post("/api/config/ben-llm", async (req, res) => {
    try {
      const provider = normalizeBenLlmProvider(req.body?.provider);
      const rawKey = String(req.body?.apiKey || "").trim();
      const rawModel = String(req.body?.model || "").trim();
      const primary = req.body?.primary !== undefined ? Boolean(req.body.primary) : true;
      if (provider === "none") {
        setCachedBenLlmConfig({ provider: "none", apiKey: "", model: "", primary: true });
        await dbSetSettingsPatch({ benLlmProvider: "none", benLlmApiKey: "", benLlmModel: "", benLlmPrimary: true });
        return res.json({ ok: true, provider: "none", hasKey: false, model: "", primary: true });
      }
      const existing = getCachedBenLlmConfig();
      const finalKey = rawKey || (existing.provider === provider ? existing.apiKey : "");
      if (!finalKey) return res.status(400).json({ error: "NVIDIA NIM API key (nvapi-...) is required for Ben." });
      const finalModel = rawModel || getBenLlmDefaultModel(provider);
      const check = await validateBenLlmConfig({ provider, apiKey: finalKey, model: finalModel, primary });
      if (!check.ok) return res.status(400).json({ error: check.error || "NVIDIA NIM validation failed." });
      const savedModel = check.resolvedModel || finalModel;
      setCachedBenLlmConfig({ provider, apiKey: finalKey, model: savedModel, primary });
      await dbSetSettingsPatch({ benLlmProvider: provider, benLlmApiKey: finalKey, benLlmModel: savedModel, benLlmPrimary: primary });
      logCommand(`BEN_LLM_SAVED (provider=${provider}, model=${savedModel}, primary=${primary})`);
      res.json({ ok: true, provider, hasKey: true, model: savedModel, primary });
    } catch (e: any) {
      logError(`BEN_LLM_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save Ben NVIDIA LLM config." });
    }
  });

  app.delete("/api/config/ben-llm", async (_req, res) => {
    try {
      setCachedBenLlmConfig({ provider: "none", apiKey: "", model: "", primary: true });
      await dbSetSettingsPatch({ benLlmProvider: "none", benLlmApiKey: "", benLlmModel: "", benLlmPrimary: true });
      logCommand("BEN_LLM_REMOVED");
      res.json({ ok: true, provider: "none", hasKey: false, model: "", primary: true });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || "Failed to remove Ben NVIDIA LLM config." });
    }
  });

  app.get("/api/rag/status", async (_req, res) => {
    try {
      res.json(await getLocalRagStatus());
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Failed checking RAG status." });
    }
  });

  app.post("/api/rag/index", async (req, res) => {
    try {
      const folders = Array.isArray(req.body?.folders) ? req.body.folders : undefined;
      const maxFiles = typeof req.body?.maxFiles === "number" ? req.body.maxFiles : 150;
      const r = await indexLocalFolders(folders, maxFiles);
      logCommand(`LOCAL_RAG_INDEX indexed=${r.files_indexed} chunks=${r.chunks_indexed} skipped=${r.files_skipped_unchanged}`);
      res.json(r);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Failed indexing local folders." });
    }
  });

  app.post("/api/rag/search", async (req, res) => {
    try {
      const query = String(req.body?.query || "").trim();
      const folderPath = typeof req.body?.folderPath === "string" ? req.body.folderPath : undefined;
      const topK = typeof req.body?.topK === "number" ? req.body.topK : 6;
      const r = await localDeepResearch(query, {
        folderPath,
        topK,
        autoIndexIfEmpty: true,
        synthesize: async (prompt) => isExtLlmConfigured()
          ? callExtLlmText({ prompt, timeoutMs: 12000 }).catch(() => null)
          : null
      });
      res.json(r);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Local RAG search failed." });
    }
  });

  app.delete("/api/rag/index", async (req, res) => {
    try {
      const folder = typeof req.body?.folderPath === "string" ? req.body.folderPath : undefined;
      res.json(await clearLocalRagIndex(folder));
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Failed clearing RAG index." });
    }
  });

  app.delete("/api/config/apikey", async (_req, res) => {
    try {
      await clearGeminiApiKey();
      logCommand("APIKEY_REMOVED");
      wss.clients.forEach((client) => {
        try {
          client.send(JSON.stringify({
            type: "error",
            error: "NO_API_KEY: Gemini API key removed. Add your Gemini API key in Settings."
          }));
          client.close(1000, "API key removed");
        } catch { }
      });
      res.json({ ok: true, hasApiKey: false });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || "Failed to remove API key." });
    }
  });

  app.get("/api/agent-health", async (_req, res) => {
    res.json({
      online: true,
      pid: process.pid,
      tool_count: getDesktopToolCount(),
      engine: "native_node"
    });
  });

  app.post("/api/agent-shutdown", (_req, res) => {
    res.json({ ok: true, pid: process.pid });
    const fn = getTriggerGracefulShutdown();
    if (fn) fn();
    else setTimeout(() => process.exit(0), 60).unref();
  });

  app.get("/api/logs/:file", async (req, res) => {
    try {
      const fileName = String(req.params.file);
      if (!["commands", "startup", "errors", "live_trace"].includes(fileName)) {
        return res.status(400).json({ error: "Invalid log file. Use: live_trace, commands, startup, or errors." });
      }
      const rawLimit = Number(req.query.limit || 150);
      const limit = Number.isFinite(rawLimit) ? Math.min(400, Math.max(20, rawLimit)) : 150;
      const logPath = path.join(LOGS_DIR, `${fileName}.log`);
      if (!fs.existsSync(logPath)) {
        return res.json({ lines: [], file: fileName });
      }
      const content = fs.readFileSync(logPath, "utf-8");
      res.json({ lines: content.split("\n").filter(Boolean).slice(-limit), file: fileName });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });
}
