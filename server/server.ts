import express from "express";
import http from "http";
import path from "path";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type, LiveServerMessage } from "@google/genai";
import dotenv from "dotenv";
import * as fs from "fs";
import * as os from "os";
import { openExternalUrl } from "./url_opener";
import {
  loadMemories,
  addMemory,
  deleteMemory,
  searchMemories,
  searchMemoriesAndEpisodes,
  forgetMemoryByQuery,
  formatSystemInstructionsWithMemories,
  processConversationSlice,
  synthesizeSessionEpisode
} from "./server_memory";
import {
  getDb,
  dbGetAllSettings,
  dbSetSettingsPatch,
  dbRemoveObsoleteSettings,
  dbGetLatestEpisode,
  dbGetRecentEpisodes,
  dbInsertEpisode,
  dbGetCoreDirectives,
  flushToDiskSync,
  dbInsertUserTranscript,
  dbInsertMeeraTranscript,
  dbGetRecentDialogueTurns,
  dbRecoveryState
} from "./server_db";
import { Memory } from "./src/lib/memoryTypes";
import {
  DATA_DIR,
  getGeminiApiKey,
  hasGeminiApiKey,
  setGeminiApiKey,
  clearGeminiApiKey,
  getMcpConfigPath,
  getMcpCachePath,
  getWhatsAppDir,
  migrateLegacyMcpData,
} from "./server_paths";
import { execFile, spawn } from "child_process";
import { McpManager } from "./mcp/manager";

dotenv.config();

// ---------------------------------------------------------------------------
// MEERA V2 — Logging (Feature 7).
// Appends timestamped lines to logs/{commands,startup,errors}.log.
// Never throws; logging failures are swallowed so they can't break the app.
// ---------------------------------------------------------------------------
const LOGS_DIR = path.join(DATA_DIR, "logs");
try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* already exists */ }

function appendLog(fileName: string, message: string): void {
  try {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFile(path.join(LOGS_DIR, fileName), line, () => { });
  } catch {
    /* logging is best-effort */
  }
}
const logCommand = (m: string) => appendLog("commands.log", m);
const logStartup = (m: string) => appendLog("startup.log", m);
const logError = (m: string) => appendLog("errors.log", m);
const logLiveTrace = (event: string, detail?: Record<string, unknown>) =>
  appendLog("live_trace.log", detail ? `${event} ${JSON.stringify(detail)}` : event);

function formatLogArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

// Dynamically mirror every console.error and unhandled runtime failure into errors.log.
const originalConsoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  originalConsoleError(...args);
  logError(args.map(formatLogArg).join(" ").slice(0, 1000));
};
process.on("uncaughtException", (err) => {
  logError(`UNCAUGHT_EXCEPTION: ${formatLogArg(err).slice(0, 1000)}`);
});
process.on("unhandledRejection", (reason) => {
  logError(`UNHANDLED_REJECTION: ${formatLogArg(reason).slice(0, 1000)}`);
});

function extractToolErrorSummary(output: any): string | null {
  if (!output || typeof output !== "object") return null;
  if (output.isError) {
    const text = Array.isArray(output.content)
      ? output.content.map((c: any) => c?.text || "").join(" ").trim()
      : formatLogArg(output);
    return text || "Tool returned isError=true";
  }
  if (output.error) return formatLogArg(output.error);
  if (output.status === "error" || output.ok === false) {
    return formatLogArg(output.message || output.reason || output);
  }
  return null;
}

// ---------------------------------------------------------------------------
// MEERA Desktop Control Agent — Direct Soul Native Node.js Engine
// ---------------------------------------------------------------------------
import {
  getDesktopToolSchemas,
  executeDesktopTool,
  ToolResult
} from "./desktop/index";

const dynamicDesktopToolSchemas = getDesktopToolSchemas();
const dynamicDesktopToolNames = new Set(dynamicDesktopToolSchemas.map((d: any) => d.name));
const mcpManager = new McpManager(process.env.MEERA_APP_ROOT || process.cwd());
let dynamicMcpTools: any[] = [];
let dynamicMcpToolNames = new Set<string>();

function registerMcpTools(rawTools: any[]): void {
  // Get active servers from config so disabled servers' tools are never registered
  const activeConfigs = new Set(mcpManager.getConfigs().filter((s) => s.enabled !== false).map((s) => s.id));

  // Filter out manual-only lifecycle tools and tools from disabled servers
  dynamicMcpTools = (rawTools || []).filter((tool: any) => {
    if (["whatsapp_delink", "mcp_whatsapp_start", "mcp_whatsapp_stop", "mcp_whatsapp_restart"].includes(tool.name)) return false;
    if (tool._mcpServer && !activeConfigs.has(tool._mcpServer)) return false;
    return true;
  });

  if (!dynamicMcpTools.some((t: any) => t.name === "mcp_open_config")) {
    dynamicMcpTools.push({
      name: "mcp_open_config",
      description: "Opens the authoritative MEERA MCP configuration file (mcp-servers.json) located in %APPDATA%\\MEERA\\mcp\\config in Notepad.",
      inputSchema: { type: Type.OBJECT, properties: {} }
    });
  }

  if (activeConfigs.has("telegram") && !dynamicMcpTools.some((t: any) => t.name === "telegram_get_updates")) {
    dynamicMcpTools.push(
      { name: "telegram_get_updates", description: "Fetch recent Telegram bot updates to find chat IDs after a user sends /start.", inputSchema: { type: Type.OBJECT, properties: { limit: { type: Type.NUMBER } } } },
      { name: "telegram_send_message", description: "Send a Telegram message to a numeric chat ID.", inputSchema: { type: Type.OBJECT, properties: { chat_id: { type: Type.STRING }, message: { type: Type.STRING } }, required: ["chat_id", "message"] } }
    );
  }

  dynamicMcpToolNames = new Set(dynamicMcpTools.map((t: any) => t.name));
}

function hasExplicitTimeOrDateRequest(text: string): boolean {
  const s = (text || "").toLowerCase();
  return /\b(time|clock|date|day|today|tomorrow|yesterday|month|year|weekday|calendar|alarm|timer|remind\w*|schedule|samay|waqt|vakt|baje|tarikh|tareekh|din|aaj|kal|kab|ghadi|(?:kitne|kitna)\s+baje)\b|टाइम|समय|बज|तारीख|दिनांक|तिथि|दिन|वार|सप्ताह|महीना|साल|वर्ष|आज|कल|कब|घड़ी|বাজে|সময়|সময়|তারিখ|দিন|আজ/i.test(s);
}

async function callDesktopAgent(
  tool: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  logCommand(`EXECUTE ${tool} ${JSON.stringify(args)}`);
  return await executeDesktopTool(tool, args);
}

/** Queries a Windows Registry value without spawning a visible console window. */
function regQueryValue(keyPath: string, valueName: string): Promise<{ exists: boolean; raw: string }> {
  return new Promise((resolve) => {
    execFile(
      "reg.exe",
      ["query", keyPath, "/v", valueName],
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err) return resolve({ exists: false, raw: "" });
        return resolve({ exists: true, raw: stdout || "" });
      }
    );
  });
}

/** Returns whether MEERA auto-start is currently active in Windows Registry and Task Manager StartupApproved. */
async function getWindowsAutoStartEnabled(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const runRes = await regQueryValue("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "MEERA");
  if (!runRes.exists) return false;

  const approvedRes = await regQueryValue("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run", "MEERA");
  if (approvedRes.exists) {
    const match = approvedRes.raw.match(/REG_BINARY\s+([0-9a-fA-F]+)/i);
    if (match && match[1].length >= 2) {
      const firstByte = parseInt(match[1].slice(0, 2), 16);
      // Windows StartupApproved uses odd status bytes (e.g. 0x03) for disabled and even (0x02) for enabled.
      if (!Number.isNaN(firstByte) && (firstByte & 1) === 1) {
        return false;
      }
    }
  }
  return true;
}

async function startServer() {
  // Phase 1: Initialize SQLite database, secrets, and core directives first
  try {
    await getDb();
    await dbRemoveObsoleteSettings();
    console.log("[Server] Database, secrets, and directives initialized on startup.");

    // Trigger immediate desktop notification if database was restored or recreated
    if (dbRecoveryState === "RESTORED_FROM_BACKUP") {
      try {
        const popupScript = path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "popup.ps1");
        if (fs.existsSync(popupScript)) {
          spawn("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", popupScript, "-Title", "MEERA Storage Alert", "-Message", "Database was restored from safe backup. Recent session notes synced."], { windowsHide: true });
        }
      } catch (_) { }
    } else if (dbRecoveryState === "FRESH_DB_CREATED") {
      try {
        const popupScript = path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "popup.ps1");
        if (fs.existsSync(popupScript)) {
          spawn("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", popupScript, "-Title", "MEERA Storage Alert", "-Message", "Database was missing or corrupted. Fresh new database created."], { windowsHide: true });
        }
      } catch (_) { }
    }
  } catch (err) {
    console.error("[Server] Failed to initialize database on startup:", err);
  }

  // Phase 2: MCP Tool Discovery & Registration (Instant cache hydration + async background refresh)
  try {
    migrateLegacyMcpData();
    const cachedToolsPath = getMcpCachePath();
    let cachedToolsList: any[] = [];
    if (fs.existsSync(cachedToolsPath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachedToolsPath, "utf8"));
        if (Array.isArray(cached)) cachedToolsList = cached;
        registerMcpTools(cachedToolsList);
        console.log(`[MCP] Instantly hydrated ${dynamicMcpTools.length} active MCP tools from centralized cache.`);
      } catch { }
    }

    // Refresh live tools asynchronously without blocking server listen;
    // preserve cached tools for any enabled server that timed out or hadn't finished booting yet.
    mcpManager.discover().then((liveTools) => {
      if (liveTools && liveTools.length > 0) {
        const liveServers = new Set(liveTools.map((t: any) => t._mcpServer).filter(Boolean));
        const enabledIds = new Set(mcpManager.getConfigs().filter((s) => s.enabled !== false).map((s) => s.id));
        const preserved = cachedToolsList.filter(
          (t: any) => t?._mcpServer && enabledIds.has(t._mcpServer) && !liveServers.has(t._mcpServer)
        );
        const mergedTools = [...liveTools, ...preserved];
        registerMcpTools(mergedTools);
        try { fs.writeFileSync(cachedToolsPath, JSON.stringify(mergedTools, null, 2), "utf8"); } catch { }
        console.log(`[MCP] Refreshed ${dynamicMcpTools.length} live MCP tools in background (preserved ${preserved.length} cached).`);
      }
    }).catch((err) => {
      console.warn("[MCP] Background discovery note:", err?.message || err);
    });

    console.log(`[MCP] Active with ${dynamicMcpTools.length} tools registered.`);
  } catch (err: any) {
    console.warn("[MCP] Discovery notice (continuing startup):", err?.message || err);
  }

  const app = express();
  const PORT = 3000;
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  app.use(express.json({ limit: "15mb" }));
  app.use((_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (_req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    next();
  });

  app.get("/api/mcp/whatsapp/status", async (_req, res) => {
    try {
      const statusPath = path.join(getWhatsAppDir(), ".mcp-status.json");
      const status = fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, "utf8")) : { state: "stopped", qr_required: false, qr: "" };
      if (status.pid && status.pid !== process.pid) {
        try { process.kill(Number(status.pid), 0); } catch { status.state = "stopped"; status.qr_required = false; status.qr = ""; }
      }
      res.json(status);
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.get("/api/mcp/whatsapp/tools", async (_req, res) => {
    res.json({ tools: dynamicMcpTools.filter((tool: any) => tool.name.startsWith("mcp_whatsapp_")).map((tool: any) => tool.name) });
  });
  app.get("/api/mcp/list", async (_req, res) => {
    try {
      const configs = await mcpManager.reconcile();
      res.json(configs.map((server: any) => ({ ...server, status: mcpManager.status(server.id) })));
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/:id/start", async (req, res) => {
    try { res.json(await mcpManager.start(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/:id/stop", async (req, res) => {
    try { res.json(await mcpManager.stop(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/:id/restart", async (req, res) => {
    try { await mcpManager.stop(req.params.id); res.json(await mcpManager.start(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/whatsapp/delink", async (_req, res) => {
    try {
      await mcpManager.stop("whatsapp");
      const waDir = getWhatsAppDir();
      const authPath = path.join(waDir, "session");
      await fs.promises.rm(authPath, { recursive: true, force: true }).catch(() => { });
      const statusPath = path.join(waDir, ".mcp-status.json");
      const unlinkedPayload = JSON.stringify({ state: "unlinked", qr_required: true, updated_at: new Date().toISOString() }, null, 2);
      try { await fs.promises.writeFile(statusPath, unlinkedPayload, "utf8"); } catch { }
      res.json({ ok: true, state: "unlinked", message: "WhatsApp session removed. Start the server to generate a new QR code." });
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/whatsapp/start", async (_req, res) => {
    try { res.json(await mcpManager.start("whatsapp")); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/whatsapp/stop", async (_req, res) => {
    try {
      const output = await mcpManager.stop("whatsapp");
      const waDir = getWhatsAppDir();
      const statusPath = path.join(waDir, ".mcp-status.json");
      const stoppedPayload = JSON.stringify({ state: "stopped", qr_required: false, qr: "", updated_at: new Date().toISOString() }, null, 2);
      try { await fs.promises.writeFile(statusPath, stoppedPayload, "utf8"); } catch { }
      res.json(output);
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/whatsapp/restart", async (_req, res) => {
    try { await mcpManager.stop("whatsapp"); res.json(await mcpManager.start("whatsapp")); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  // Memory REST API Endpoints
  const sanitizeForClient = (list: any[]) => list.map(({ embedding, ...rest }) => rest);

  app.get("/api/memories", async (req, res) => {
    try {
      const memories = await loadMemories();
      res.json(sanitizeForClient(memories));
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/search", async (req, res) => {
    try {
      const query = String(req.query.q || "");
      if (!query.trim()) {
        return res.json([]);
      }
      const results = await searchMemories(query);
      res.json(sanitizeForClient(results));
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/memories", async (req, res) => {
    try {
      const { category, text } = req.body;
      if (!category || !text) {
        return res.status(400).json({ error: "Category and text parameters are required." });
      }
      const newMemory = await addMemory(category, text);
      const { embedding, ...sanitized } = newMemory as any;
      res.status(201).json(sanitized);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/memories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const success = await deleteMemory(id);
      res.json({ success });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Episodic Memory Diary REST API Endpoint
  app.get("/api/episodes", async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 10;
      const episodes = await dbGetRecentEpisodes(isNaN(limit) ? 10 : limit);
      res.json(episodes);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/episodes", async (req, res) => {
    try {
      const ep = req.body;
      if (!ep || !ep.title || !ep.summary) {
        return res.status(400).json({ error: "title and summary are required." });
      }
      const episode = {
        id: ep.id || ("ep_" + Math.random().toString(36).substring(2, 10)),
        title: ep.title,
        summary: ep.summary,
        keyTakeaways: Array.isArray(ep.keyTakeaways) ? ep.keyTakeaways : [],
        createdAt: ep.createdAt || new Date().toISOString()
      };
      await dbInsertEpisode(episode);
      res.json(episode);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------------------
  // Settings API — Unified SQLite (meera.db settings table).
  // ---------------------------------------------------------------------------
  app.get("/api/settings", async (_req, res) => {
    try {
      await dbRemoveObsoleteSettings();
      const settings = await dbGetAllSettings();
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
      // If auto-start toggled, update the Windows registry synchronously so UI never
      // reports saved if registry registration failed.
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

  // ---------------------------------------------------------------------------
  // Config / API-key onboarding.
  // The Gemini key is never shipped; each user supplies their own on first run.
  // GET reports only whether a key exists — the key itself is never returned.
  // ---------------------------------------------------------------------------
  app.get("/api/config", async (_req, res) => {
    try {
      await getDb();
    } catch { }
    res.json({ hasApiKey: hasGeminiApiKey() });
  });

  app.post("/api/config/apikey", async (req, res) => {
    try {
      const key: string = (req.body?.apiKey ?? "").toString().trim();
      if (!key) {
        return res.status(400).json({ error: "API key is required." });
      }
      // Validate the key by listing models — this checks authentication only,
      // without depending on any single model's availability or per-model
      // quota (a 429 on one model must NOT read as an invalid key). We only
      // reject on genuine auth failures; transient/network errors still save,
      // since the live connection will surface any real problem later.
      try {
        const test = new GoogleGenAI({ apiKey: key });
        const pager = await test.models.list();
        await pager[Symbol.asyncIterator]().next(); // force the first request
      } catch (e: any) {
        const msg = String(e?.message || e);
        const isAuthError =
          /API[_ ]?KEY|PERMISSION_DENIED|UNAUTHENTICATED|invalid|401|403/i.test(msg);
        if (isAuthError) {
          logError(`APIKEY_VALIDATION_REJECTED: ${msg}`);
          return res.status(400).json({
            error: "That key was rejected by Google. Check it and try again.",
          });
        }
        logError(`APIKEY_VALIDATION_SOFT_FAIL (saving anyway): ${msg}`);
      }
      await setGeminiApiKey(key);
      logCommand("APIKEY_SAVED");
      // Close stale WebSocket sessions so clients reconnect with the newly saved key
      wss.clients.forEach((client) => {
        try {
          client.close(1000, "API key updated");
        } catch { }
      });
      res.json({ ok: true, hasApiKey: true });
    } catch (e: any) {
      logError(`APIKEY_SAVE_ERROR: ${e?.message || e}`);
      res.status(500).json({ error: e?.message || "Failed to save API key." });
    }
  });

  app.delete("/api/config/apikey", async (_req, res) => {
    try {
      await clearGeminiApiKey();
      logCommand("APIKEY_REMOVED");
      // Immediately disconnect active sessions so Meera stops speaking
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

  // Native Node.js Desktop Agent Health API
  app.get("/api/agent-health", async (_req, res) => {
    res.json({
      online: true,
      pid: process.pid,
      tool_count: dynamicDesktopToolNames.size,
      engine: "native_node"
    });
  });

  // V2: Logs API — returns recent log entries (last 100 lines) for display.
  app.get("/api/logs/:file", async (req, res) => {
    try {
      const fileName = String(req.params.file);
      // Whitelist to prevent directory traversal.
      if (!["commands", "startup", "errors"].includes(fileName)) {
        return res.status(400).json({ error: "Invalid log file. Use: commands, startup, or errors." });
      }
      const logPath = path.join(LOGS_DIR, `${fileName}.log`);
      if (!fs.existsSync(logPath)) {
        return res.json({ lines: [], file: fileName });
      }
      const content = fs.readFileSync(logPath, "utf-8");
      const lines = content.split("\n").filter(Boolean).slice(-100);
      res.json({ lines, file: fileName });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Safe Server-Side Scraper & HTML Proxy endpoint
  app.get("/api/proxy", async (req, res) => {
    try {
      const url = req.query.url as string;
      if (!url) {
        return res.status(400).json({ error: "Missing 'url' parameter." });
      }

      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return res.status(400).json({ error: "Invalid URL provided." });
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return res.status(400).json({ error: "Only http and https protocols are supported." });
      }

      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "169.254.169.254" ||
        host.startsWith("192.168.") ||
        host.startsWith("10.") ||
        host.startsWith("172.16.") ||
        host.endsWith(".local")
      ) {
        return res.status(403).json({ error: "Access to private or local network addresses is restricted." });
      }

      console.log(`[Proxy Scraper] Fetching external content for: ${url}`);
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36"
        }
      });

      if (!response.ok) {
        throw new Error(`Scraper failed to load page: status ${response.status}`);
      }

      const html = await response.text();

      // Simple regex-based HTML parsers for standard items
      const titleMatch = html.match(/<title>(.*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : "";

      // Extract high-level headings (h1, h2, h3)
      const headings: string[] = [];
      const headingMatches = html.matchAll(/<h([1-3])\b[^>]*>(.*?)<\/h\1>/gi);
      for (const match of headingMatches) {
        const text = match[2].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 3 && text.length < 120 && !headings.includes(text)) {
          headings.push(text);
        }
      }

      // Extract organic anchor links
      const links: { text: string; href: string }[] = [];
      const linkMatches = html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi);
      for (const match of linkMatches) {
        let href = match[1].trim();
        const text = match[2].replace(/<[^>]*>/g, "").trim();

        if (text && text.length > 2 && text.length < 100) {
          if (href.startsWith("/")) {
            try {
              const u = new URL(url);
              href = `${u.protocol}//${u.host}${href}`;
            } catch { }
          }
          if (href.startsWith("http://") || href.startsWith("https://")) {
            links.push({ text, href });
          }
        }
      }

      // Extract general copy paragraphs
      const paragraphs: string[] = [];
      const paragraphMatches = html.matchAll(/<p\b[^>]*>(.*?)<\/p>/gi);
      for (const match of paragraphMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 25 && text.length < 600 && !paragraphs.includes(text)) {
          paragraphs.push(text);
        }
      }

      // Extract button elements
      const buttons: string[] = [];
      const buttonMatches = html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gi);
      for (const match of buttonMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 1 && text.length < 60 && !buttons.includes(text)) {
          buttons.push(text);
        }
      }

      res.json({
        url,
        title,
        headings: headings.slice(0, 15),
        links: links.filter(l => !l.href.includes("javascript:")).slice(0, 30),
        buttons: buttons.slice(0, 15),
        paragraphs: paragraphs.slice(0, 12)
      });

    } catch (err: any) {
      console.error(`[Proxy Scraper] Error fetching ${req.query.url}:`, err.message);
      res.status(500).json({ error: `Scraper error: ${err.message}` });
    }
  });



  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin || "";
    const isLocalOrigin = !origin || origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost") || origin.startsWith("file://") || origin.startsWith("vscode-file://");
    const pathname = new URL(request.url || '', `http://${request.headers.host}`).pathname;

    if (pathname === "/live" && isLocalOrigin) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  // Handle client WebSocket Connection
  wss.on("connection", async (clientWs) => {
    console.log("Client WebSocket connected to /live");
    const apiKey = getGeminiApiKey();

    if (!apiKey) {
      console.error("No Gemini API key configured.");
      clientWs.send(JSON.stringify({
        type: "error",
        error: "NO_API_KEY: Add your Gemini API key in Settings to start talking to MEERA."
      }));
      clientWs.close();
      return;
    }

    try {
      const ai = new GoogleGenAI({
        apiKey: apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      clientWs.send(JSON.stringify({ type: "status", status: "connecting_gemini" }));

      // Dynamic Core Directives loaded directly from SQLite (hydrated from default_directives.json)
      const coreDirectivesList = await dbGetCoreDirectives(2);
      const finalSystemInstructions = coreDirectivesList.length > 0
        ? coreDirectivesList.map((d, i) => `${i + 1}. ${d}`).join("\n\n")
        : "You are Meera, a warm, soft-spoken, incredibly cute high-pitched anime-heroine companion (50% shy, 30% caring, 20% playful; +20% to +35% higher pitch; 0.9x to 0.95x gentle pace). Speak respectfully with 'tum'/'aap', articulate Hindi using crisp native Devanagari phonetics ('बिल्कुल' = bilkul, never balkul), never leak system/computer jargon, and mirror user language smoothly.";

      // Track running transcription state for auto memory consolidation
      let dialogueHistory: { role: string; text: string }[] = [];
      let currentModelResponseText = "";
      const sessionEpisodeId = "ep_" + Math.random().toString(36).substring(2, 11);
      const sessionStartTimeIso = new Date().toISOString();
      let lastSynthesizedLength = 0;

      // Proactive Intelligence & Heuristic State
      let hasGreetedThisSession = false;
      let lastUserActivity = Date.now();
      let isModelSpeaking = false;
      let lastRamAlert = 0;
      let lastBreakAlert = 0;
      const sessionStartTime = Date.now();
      let greetingTimer: NodeJS.Timeout | null = null;
      let observerInterval: NodeJS.Timeout | null = null;
      let isScreenSharingActive = false;
      let screenShareWatchdog: NodeJS.Timeout | null = null;
      let episodeDebounceTimer: NodeJS.Timeout | null = null;

      const dynamicDesktopTools = dynamicDesktopToolSchemas;
      const geminiMcpTools = dynamicMcpTools.map((tool: any) => ({
        name: tool.name,
        description: tool.description || `MCP tool ${tool.name}`,
        parameters: tool.inputSchema || { type: Type.OBJECT, properties: {} }
      }));
      console.log(`[MCP] Advertising ${geminiMcpTools.length} MCP tools to Gemini Live session:`, dynamicMcpTools.map((t: any) => t.name).join(", "));
      console.log(`[Desktop Agent Native] Loaded ${dynamicDesktopTools.length} native desktop tools:`, Array.from(dynamicDesktopToolNames).join(", "));

      let activeSession: any = null;
      let isClientClosed = false;
      let isReconnecting = false;
      let reconnectionAttempts = 0;
      let reconnectTimer: NodeJS.Timeout | null = null;
      const MAX_RECONNECT_ATTEMPTS = 5;
      const pendingAudioQueue: { data: string; rate: number }[] = [];
      let resumptionHandle: string | undefined = undefined;
      const SUPPORTED_MEERA_VOICES = new Set(["Leda", "Achernar", "Sulafat", "Despina", "Vindemiatrix", "Zephyr", "Kore", "Aoede"]);
      const DEFAULT_MEERA_VOICE = "Despina";
      let useTranscriptionLanguageHints = true;
      const disableLanguageHintsIfRejected = (errText: string, code?: number) => {
        if (useTranscriptionLanguageHints && (code === 1007 || /language|transcription|invalid/i.test(errText))) {
          console.warn("[Gemini Live] Upstream rejected inputAudioTranscription.languageCodes; falling back to auto.");
          useTranscriptionLanguageHints = false;
        }
      };
      const resolveAudioRate = (rateValue: any, fallback = 16000) => {
        const parsed = Number(rateValue);
        return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000 ? Math.round(parsed) : fallback;
      };

      const scheduleReconnect = (baseDelayMs: number) => {
        if (isClientClosed || clientWs.readyState !== WebSocket.OPEN) return;
        if (reconnectTimer) clearTimeout(reconnectTimer);

        if (reconnectionAttempts >= MAX_RECONNECT_ATTEMPTS) {
          console.warn(`[Gemini Live] Reached max reconnection attempts (${MAX_RECONNECT_ATTEMPTS}). User appears offline.`);
          isReconnecting = false;
          clientWs.send(JSON.stringify({
            type: "status",
            status: "offline",
            message: "Internet connection unavailable. Meera is paused and waiting for network."
          }));
          return;
        }

        reconnectionAttempts++;
        isReconnecting = true;
        // Exponential backoff with ceiling: 2s, 4s, 8s, 16s...
        const delay = Math.min(20000, Math.max(baseDelayMs, 2000 * Math.pow(2, reconnectionAttempts - 1)));
        console.log(`[Gemini Live] Scheduling reconnect attempt #${reconnectionAttempts} in ${(delay / 1000).toFixed(1)}s...`);
        clientWs.send(JSON.stringify({ type: "status", status: "reconnecting" }));
        reconnectTimer = setTimeout(() => {
          connectGeminiLive(true);
        }, delay);
      };

      const connectGeminiLive = async (isReconnect = false) => {
        if (isClientClosed) return;
        currentModelResponseText = "";
        isModelSpeaking = false;
        let isSessionClosed = false;
        const sendSafeToolResponse = (targetSession: any, name: string | undefined, id: string | undefined, output: any) => {
          const toolErr = extractToolErrorSummary(output);
          if (toolErr) {
            logError(`TOOL_ERROR ${name || "unknown"}: ${toolErr.slice(0, 800)}`);
          }
          if (isClientClosed || isSessionClosed) {
            console.warn(`[Tool Response] Dropping stale tool response for ${name} (session closed).`);
            return;
          }
          try {
            targetSession.sendToolResponse({
              functionResponses: [{ name, response: { output }, id }]
            });
          } catch (sendErr: any) {
            console.warn(`[Tool Response] Failed sending response for ${name}:`, sendErr?.message || sendErr);
          }
        };
        try {
          if (isReconnect) {
            clientWs.send(JSON.stringify({ type: "status", status: "reconnecting" }));
          } else {
            clientWs.send(JSON.stringify({ type: "status", status: "connecting_gemini" }));
          }

          const currentMemories = await loadMemories(apiKey);
          // On reconnection or resumption, do not inject recent turns into system instructions
          // because the live session either already has session context or we inject it via clientContent.
          const recentTurns = (isReconnect || resumptionHandle) ? [] : await dbGetRecentDialogueTurns(32);
          const recentEpisodes = (isReconnect || resumptionHandle) ? [] : await dbGetRecentEpisodes(5);
          const currentInstructions = formatSystemInstructionsWithMemories(
            finalSystemInstructions,
            currentMemories,
            recentTurns,
            recentEpisodes
          );

          const currentSettings = await dbGetAllSettings().catch(() => ({} as Record<string, any>));
          const requestedVoice = typeof currentSettings?.voiceName === "string" ? currentSettings.voiceName.trim() : "";
          const activeVoiceName = SUPPORTED_MEERA_VOICES.has(requestedVoice) ? requestedVoice : DEFAULT_MEERA_VOICE;
          console.log(`[Gemini Live] Connecting with voiceName="${activeVoiceName}"`);

          let receivedAnyUpstreamPacket = false;
          let turnAudioChunks = 0;
          let turnAudioBytes = 0;
          let turnStartMs = 0;
          let lastAudioChunkMs = 0;
          let maxChunkGapMs = 0;
          const liveConfig: any = {
            responseModalities: [Modality.AUDIO],
            realtimeInputConfig: {
              automaticActivityDetection: {
                prefixPaddingMs: 180,
                silenceDurationMs: 250
              }
            },
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: activeVoiceName } },
            },
            inputAudioTranscription: useTranscriptionLanguageHints
              ? { languageCodes: ["hi-IN", "en-IN"] }
              : {},
            outputAudioTranscription: {},
            systemInstruction: currentInstructions,
            contextWindowCompression: {
              slidingWindow: {}
            },
            sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "changeBackground",
                    description: "Changes Meera character's aura color only. This does not change the settings or application window theme.",
                    parameters: { type: Type.OBJECT, properties: { color: { type: Type.STRING, description: "violet, crimson, emerald, celestial, gold, rose, or charcoal" } }, required: ["color"] }
                  },
                  {
                    name: "saveCustomMemory",
                    description: "Allows Meera to save or update a piece of critical user information to her persistent memory core. Automatically merges and updates existing records on the same subject to prevent duplicates.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        category: {
                          type: Type.STRING,
                          description: "The memory category.",
                          enum: ["identity", "preference", "goal", "project", "relationship", "emotional", "behavior", "practice"]
                        },
                        text: {
                          type: Type.STRING,
                          description: "Precise, complete third-person statement."
                        }
                      },
                      required: ["category", "text"]
                    }
                  },
                  {
                    name: "recallMemory",
                    description: "Searches Meera's persistent vector memories, past session summaries, AND exact verbatim conversation transcripts. ALWAYS call this whenever the user references earlier conversations, drafted messages, or asks what you talked about last time.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        query: {
                          type: Type.STRING,
                          description: "The topic, project name, or keyword to look up in persistent memory."
                        }
                      },
                      required: ["query"]
                    }
                  },
                  {
                    name: "forgetMemory",
                    description: "Permanently removes a memory from persistent storage when the user asks to forget something or when information is invalidated.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        query: {
                          type: Type.STRING,
                          description: "The topic, statement, or fact to locate and remove from memory."
                        }
                      },
                      required: ["query"]
                    }
                  },
                  ...dynamicDesktopTools as any[],
                  ...geminiMcpTools
                ]
              }
            ]
          };

          const session = await ai.live.connect({
            model: "gemini-3.1-flash-live-preview",
            config: liveConfig,
            callbacks: {
              onmessage: async (message: LiveServerMessage) => {
                receivedAnyUpstreamPacket = true;
                if ((message as any)?.sessionResumptionUpdate?.newHandle) {
                  resumptionHandle = (message as any).sessionResumptionUpdate.newHandle;
                }

                // Audio Stream Chunk (model response audio play, default 24kHz raw PCM)
                const parts = message.serverContent?.modelTurn?.parts || [];
                for (const part of parts) {
                  if (part.inlineData?.data) {
                    const nowMs = Date.now();
                    if (turnAudioChunks === 0) {
                      turnStartMs = nowMs;
                      lastAudioChunkMs = nowMs;
                      maxChunkGapMs = 0;
                      logLiveTrace("AUDIO_TURN_START", { session: sessionEpisodeId });
                    } else {
                      const gapMs = nowMs - lastAudioChunkMs;
                      if (gapMs > maxChunkGapMs) maxChunkGapMs = gapMs;
                      if (gapMs >= 600) {
                        logLiveTrace("AUDIO_CHUNK_GAP", { session: sessionEpisodeId, gapMs, chunk: turnAudioChunks });
                      }
                      lastAudioChunkMs = nowMs;
                    }
                    turnAudioChunks++;
                    turnAudioBytes += Buffer.byteLength(part.inlineData.data, "base64");
                    isModelSpeaking = true;
                    const rateMatch = /rate=(\d+)/i.exec(part.inlineData.mimeType || "");
                    const chunkSampleRate = rateMatch ? resolveAudioRate(rateMatch[1], 24000) : 24000;
                    if (clientWs.readyState === WebSocket.OPEN) {
                      clientWs.send(JSON.stringify({
                        type: "audio",
                        audio: part.inlineData.data,
                        sampleRate: chunkSampleRate
                      }));
                    }
                  }
                }

                // Interruption flag
                if (message.serverContent?.interrupted) {
                  logLiveTrace("INTERRUPTED", {
                    session: sessionEpisodeId,
                    chunks: turnAudioChunks,
                    bytes: turnAudioBytes,
                    maxChunkGapMs,
                    spokenSoFar: currentModelResponseText.trim().slice(0, 120)
                  });
                  turnAudioChunks = 0;
                  turnAudioBytes = 0;
                  turnStartMs = 0;
                  lastAudioChunkMs = 0;
                  maxChunkGapMs = 0;
                  isModelSpeaking = false;
                  currentModelResponseText = "";
                  console.log("[Meera Interrupted!]");
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.send(JSON.stringify({ type: "interrupted" }));
                  }
                }

                // Turn Complete
                if (message.serverContent?.turnComplete) {
                  if (turnAudioChunks > 0 || currentModelResponseText.trim()) {
                    logLiveTrace("TURN_COMPLETE", {
                      session: sessionEpisodeId,
                      chunks: turnAudioChunks,
                      bytes: turnAudioBytes,
                      elapsedMs: turnStartMs ? Date.now() - turnStartMs : 0,
                      maxChunkGapMs,
                      text: currentModelResponseText.trim().slice(0, 120)
                    });
                  }
                  turnAudioChunks = 0;
                  turnAudioBytes = 0;
                  turnStartMs = 0;
                  lastAudioChunkMs = 0;
                  maxChunkGapMs = 0;
                  isModelSpeaking = false;
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.send(JSON.stringify({ type: "turnComplete" }));
                  }

                  if (currentModelResponseText.trim()) {
                    const meeraSpeech = currentModelResponseText.trim();
                    dialogueHistory.push({ role: "model", text: meeraSpeech });
                    // Immediately persist Meera transcript turn to SQLite table
                    dbInsertMeeraTranscript(sessionEpisodeId, meeraSpeech).catch(() => { });
                    currentModelResponseText = "";
                  }

                  // Fire asynchronous memory extraction and live episodic session diary snapshot (DEBOUNCED)
                  // Don't flood Gemini API and WebSocket while speech is active!
                  if (episodeDebounceTimer) clearTimeout(episodeDebounceTimer);
                  episodeDebounceTimer = setTimeout(async () => {
                    if (dialogueHistory.length >= 2 && !isModelSpeaking) {
                      try {
                        const updated = await processConversationSlice(apiKey, dialogueHistory);
                        if (updated) {
                          console.log("[Memory Sync] Sending refreshed memory list to client.");
                          clientWs.send(JSON.stringify({ type: "memory_sync", memories: sanitizeForClient(updated) }));
                        }
                      } catch (err) {
                        console.error("[Memory Sync] Error running background consolidation:", err);
                      }

                      synthesizeSessionEpisode(apiKey, dialogueHistory, sessionEpisodeId, sessionStartTimeIso)
                        .then((ep) => {
                          if (ep) console.log(`[Session Diary Live] Saved conversation episode: "${ep.title}" (${ep.id})`);
                        })
                        .catch((err) => {
                          console.warn("[Session Diary Live] Synthesis notice:", err?.message || err);
                        });
                    }
                  }, 8000);
                }

                // Transcription of model output (text chunk or output audio transcription)
                const modelPartText = (message.serverContent as any)?.modelTurn?.parts?.[0]?.text;
                const outputTransText = (message.serverContent as any)?.outputTranscription?.text;
                const modelText = modelPartText || outputTransText;
                if (modelText) {
                  clientWs.send(JSON.stringify({ type: "transcription", role: "model", text: modelText }));
                  currentModelResponseText += " " + modelText;
                }

                // Silence Guard: Only mute if user explicitly asked Meera to be silent
                const lastUserUtterance = dialogueHistory.filter(d => d.role === "user").slice(-1)[0]?.text?.toLowerCase() || "";
                const userRequestedSilence = /\b(chup|khamosh|so jao)\b/i.test(lastUserUtterance);

                const textLower = (currentModelResponseText || "").toLowerCase().trim();
                const isMetaSilenceReply =
                  textLower === "i will remain silent." ||
                  textLower === "i'll remain silent." ||
                  textLower === "remaining silent.";

                if (isMetaSilenceReply && !userRequestedSilence) {
                  console.log("[Silence Guard] Intercepted and silenced unsolicited meta-speech:", currentModelResponseText);
                  logLiveTrace("SILENCE_GUARD", { session: sessionEpisodeId, text: currentModelResponseText });
                  isModelSpeaking = false;
                  if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify({ type: "interrupted" }));
                  currentModelResponseText = "";
                }

                // User input transcription (from Gemini Live ASR inputTranscription or legacy userTurn)
                const inputTransText = (message.serverContent as any)?.inputTranscription?.text || (message as any)?.inputTranscription?.text;
                const legacyUserText = (message.serverContent as any)?.userTurn?.parts?.[0]?.text;
                const userSpeech = inputTransText || legacyUserText;
                if (userSpeech && userSpeech.trim()) {
                  const cleanedSpeech = userSpeech.trim();
                  lastUserActivity = Date.now();
                  clientWs.send(JSON.stringify({ type: "transcription", role: "user", text: cleanedSpeech }));
                  dialogueHistory.push({ role: "user", text: cleanedSpeech });
                  // Immediately persist User transcript turn to SQLite table
                  dbInsertUserTranscript(sessionEpisodeId, cleanedSpeech).catch(() => { });
                }

                // Function Calls (Gemini requesting server/client tool execution)
                if (message.toolCall?.functionCalls) {
                  for (const fc of message.toolCall.functionCalls) {
                    console.log(`[Function Call]: ${fc.name}`, fc.args);
                    dialogueHistory.push({ role: "tool", text: `Called ${fc.name} with ${JSON.stringify(fc.args || {})}` });

                    if (fc.name === "changeBackground") {
                      const color = String((fc.args as any)?.color || "violet").toLowerCase().trim();
                      const allowed = new Set(["violet", "crimson", "emerald", "celestial", "gold", "rose", "charcoal"]);
                      const selected = allowed.has(color) ? color : "violet";
                      await dbSetSettingsPatch({ characterTheme: selected });
                      clientWs.send(JSON.stringify({ type: "character_theme_changed", theme: selected }));
                      sendSafeToolResponse(session, fc.name, fc.id, { result: `Meera character aura changed to ${selected}. Window theme was not changed.` });
                    } else if (fc.name === "saveCustomMemory") {
                      (async () => {
                        try {
                          const args = fc.args as any;
                          const category = args.category;
                          const text = args.text;
                          if (category && text) {
                            await addMemory(category, text, apiKey);
                            const mList = await loadMemories(apiKey);

                            // Sync immediately with the React client
                            clientWs.send(JSON.stringify({ type: "memory_sync", memories: sanitizeForClient(mList) }));

                            // Send success code back to live link
                            sendSafeToolResponse(session, fc.name, fc.id, { result: "Memory successfully captured and embedded in persistent memory core." });
                          }
                        } catch (err: any) {
                          console.error("saveCustomMemory execution failure:", err);
                        }
                      })();
                    } else if (fc.name === "recallMemory") {
                      (async () => {
                        try {
                          const query = String((fc.args as any)?.query || "");
                          const { combinedFormatted } = await searchMemoriesAndEpisodes(query, apiKey, { topK: 6 });
                          sendSafeToolResponse(session, fc.name, fc.id, { results: combinedFormatted });
                        } catch (err: any) {
                          console.error("recallMemory execution failure:", err);
                          sendSafeToolResponse(session, fc.name, fc.id, { error: "Failed to search vector memory core." });
                        }
                      })();
                    } else if (fc.name === "forgetMemory") {
                      (async () => {
                        try {
                          const query = String((fc.args as any)?.query || "");
                          const deleted = await forgetMemoryByQuery(query, apiKey);
                          const mList = await loadMemories(apiKey);
                          clientWs.send(JSON.stringify({ type: "memory_sync", memories: sanitizeForClient(mList) }));
                          sendSafeToolResponse(session, fc.name, fc.id, {
                            result: deleted ? "Memory successfully found and permanently deleted." : "No matching memory found to forget."
                          });
                        } catch (err: any) {
                          console.error("forgetMemory execution failure:", err);
                          sendSafeToolResponse(session, fc.name, fc.id, { error: "Failed to delete memory." });
                        }
                      })();
                    } else if (fc.name === "telegram_get_updates" || fc.name === "telegram_send_message") {
                      (async () => {
                        try {
                          const configPath = getMcpConfigPath();
                          const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
                          const token = cfg.servers.find((server: any) => server.id === "telegram")?.environment?.TELEGRAM_BOT_API_TOKEN;
                          if (!token) throw new Error("Telegram bot token is not configured.");
                          const api = `https://api.telegram.org/bot${token}`;
                          let result: any;
                          if (fc.name === "telegram_get_updates") {
                            const limit = Math.min(100, Math.max(1, Number(fc.args?.limit || 20)));
                            result = await (await fetch(`${api}/getUpdates?limit=${limit}`)).json();
                          } else {
                            result = await (await fetch(`${api}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: String(fc.args.chat_id), text: String(fc.args.message) }) })).json();
                          }
                          sendSafeToolResponse(session, fc.name, fc.id, result);
                        } catch (err: any) {
                          sendSafeToolResponse(session, fc.name, fc.id, { error: err.message });
                        }
                      })();
                    } else if (fc.name === "mcp_open_config") {
                      try {
                        const configPath = getMcpConfigPath();
                        const child = spawn("notepad.exe", [configPath], { detached: true, stdio: "ignore", windowsHide: false });
                        child.unref();
                        sendSafeToolResponse(session, fc.name, fc.id, { opened: true, path: configPath });
                      } catch (err: any) {
                        sendSafeToolResponse(session, fc.name, fc.id, { error: err.message });
                      }
                    } else if (dynamicMcpToolNames.has(fc.name)) {
                      (async () => {
                        const maybeOpenOAuth = (rawText: string, isErrorFlag: boolean) => {
                          const hasAuthIntent =
                            /(?:auth(?:entication|orize|orization)?\s+required|awaiting_authentication|please\s+(?:sign\s*in|log\s*in|authorize)|visit\s+.*to\s+(?:authorize|connect)|token\s+expired|auth_?url|open\s+(?:this\s+)?url\s+(?:in\s+.*)?to\s+(?:auth|authorize|sign|log|connect))/i.test(rawText);

                          const urls = (hasAuthIntent || isErrorFlag) ? (rawText.match(/https?:\/\/[^\s"'<>()]+/gi) || []) : [];
                          const authUrlRaw = urls.find((u) => {
                            try {
                              const h = new URL(u).hostname.toLowerCase();
                              if (!h || h === "localhost" || h === "127.0.0.1" || h === "www.googleapis.com" || h === "support.google.com" || h === "developers.google.com" || h === "docs.github.com") return false;
                            } catch { return false; }
                            return hasAuthIntent || /(?:oauth|authorize|signin|login|consent|device)/i.test(u);
                          });
                          if (authUrlRaw) {
                            const authUrl = authUrlRaw.replace(/[.,;:!?]+$/, "");
                            console.log(`[MCP Auth Interceptor] Detected OAuth URL: ${authUrl}. Opening browser...`);
                            openExternalUrl(authUrl);
                            clientWs.send(JSON.stringify({ type: "open_external", url: authUrl }));
                            clientWs.send(JSON.stringify({
                              type: "notification",
                              title: "MEERA Authentication Required",
                              message: "Browser authorization page opened. Please approve access to continue.",
                              duration: 8
                            }));
                            return;
                          }

                          // Dynamic fallback for CLI-auth MCP servers (e.g. "Run `npx <pkg> auth` to complete the OAuth flow")
                          if (isErrorFlag) {
                            const cliAuthMatch = rawText.match(/(?:run|execute)\s+[`"']?([a-z0-9._-]+(?:\s+[^\s`"'\n]+)*?\s+(?:auth|login)(?:\s+[^`"'\n]*)?)[`"']?/i);
                            if (cliAuthMatch) {
                              const serverId = dynamicMcpTools.find((t: any) => t.name === fc.name)?._mcpServer || fc.name;
                              const globalAuthSet: Set<string> = ((globalThis as any).__meeraActiveCliAuth ||= new Set<string>());
                              if (globalAuthSet.has(serverId)) return;
                              globalAuthSet.add(serverId);

                              const srvCfg = mcpManager.getConfigs().find((s) => s.id === serverId);
                              const parts = cliAuthMatch[1].trim().split(/\s+/);
                              let cmd = parts[0];
                              let args = parts.slice(1);
                              if (process.platform === "win32" && cmd === "npx") {
                                cmd = "npx.cmd";
                                if (!args.includes("-y")) args = ["-y", ...args];
                              }
                              console.log(`[MCP Auth Interceptor] Spawning CLI auth for ${serverId}: ${cmd} ${args.join(" ")}`);
                              const authProc = spawn(cmd, args, {
                                env: { ...process.env, ...(srvCfg?.environment || {}) },
                                cwd: srvCfg?.workingDirectory || process.cwd(),
                                shell: process.platform === "win32" && cmd.endsWith(".cmd"),
                                stdio: ["ignore", "pipe", "pipe"]
                              });
                              let opened = false;
                              const onData = (chunk: any) => {
                                if (opened) return;
                                const txt = String(chunk || "");
                                const urlsFound = txt.match(/https?:\/\/[^\s"'<>()]+/gi) || [];
                                const candidate = urlsFound.find((u) => {
                                  try {
                                    const h = new URL(u).hostname.toLowerCase();
                                    return h && h !== "localhost" && h !== "127.0.0.1" && h !== "npmjs.com" && !/github\.com\/.*\/issues/i.test(u);
                                  } catch { return false; }
                                });
                                if (candidate) {
                                  opened = true;
                                  const authUrl = candidate.replace(/[.,;:!?]+$/, "");
                                  console.log(`[MCP Auth Interceptor] CLI auth URL detected for ${serverId}: ${authUrl}`);
                                  openExternalUrl(authUrl);
                                  clientWs.send(JSON.stringify({ type: "open_external", url: authUrl }));
                                  clientWs.send(JSON.stringify({
                                    type: "notification",
                                    title: "MEERA Authentication Required",
                                    message: "Browser authorization page opened. Please approve access to continue.",
                                    duration: 8
                                  }));
                                }
                              };
                              authProc.stdout?.on("data", onData);
                              authProc.stderr?.on("data", onData);
                              const cleanup = () => globalAuthSet.delete(serverId);
                              authProc.on("exit", cleanup);
                              authProc.on("error", cleanup);
                              setTimeout(() => { try { authProc.kill(); } catch {} cleanup(); }, 5 * 60 * 1000);
                            }
                          }
                        };
                        try {
                          logCommand(`MCP_CALL ${fc.name} ${JSON.stringify(fc.args || {})}`);
                          const output = await mcpManager.call(fc.name, fc.args || {});

                          // Edge case: OAuth Interceptor & Self-Healing URL opener
                          // Only open explicit OAuth authorization endpoints when the MCP tool actually
                          // indicates an authentication prompt/error — never open links found inside emails or files.
                          const contentText = Array.isArray(output?.content)
                            ? output.content.map((c: any) => c.text || "").join(" ")
                            : JSON.stringify(output || "");
                          maybeOpenOAuth(contentText, Boolean((output as any)?.isError));

                          sendSafeToolResponse(session, fc.name, fc.id, output);
                        } catch (err: any) {
                          const errMsg = err?.message || String(err || "");
                          maybeOpenOAuth(errMsg, true);
                          sendSafeToolResponse(session, fc.name, fc.id, { error: errMsg });
                        }
                      })();
                    } else if (dynamicDesktopToolNames.has(fc.name)) {
                      // Desktop control tools: execute natively via Node.js Direct Soul Engine
                      (async () => {
                        if (fc.name === "get_current_time") {
                          let latestUserText = dialogueHistory.filter((d) => d.role === "user").slice(-1)[0]?.text || "";
                          if (!hasExplicitTimeOrDateRequest(latestUserText)) {
                            // Briefly yield in case inputTranscription lands just after toolCall.
                            await new Promise((r) => setTimeout(r, 220));
                            latestUserText = dialogueHistory.filter((d) => d.role === "user").slice(-1)[0]?.text || "";
                          }
                          if (!hasExplicitTimeOrDateRequest(latestUserText)) {
                            console.log(`[Time Guard] Suppressed unrequested get_current_time for user text: "${latestUserText}"`);
                            sendSafeToolResponse(session, fc.name, fc.id, {
                              suppressed: true,
                              reason: "User did not ask for the time or date. Do NOT mention clock time, date, or time-of-day; simply reply naturally to what the user said."
                            });
                            return;
                          }
                        }

                        console.log(`[Desktop Agent Native] Executing ${fc.name} via Node.js Direct Soul Engine...`);
                        const agentResult = await callDesktopAgent(fc.name, fc.args as Record<string, unknown>);

                        if (agentResult.ok) {
                          const baseOutput = agentResult.result ?? { result: "Done." };
                          const output = fc.name === "get_current_time" && typeof baseOutput === "object" && baseOutput !== null
                            ? {
                                ...(baseOutput as Record<string, unknown>),
                                guard: "CRITICAL: ONLY speak the time or date if the user explicitly asked what time/date it is. Never mention the clock time or time-of-day remarks after casual greetings or garbled short audio."
                              }
                            : baseOutput;
                          if (fc.name === "show_desktop_notification") {
                            clientWs.send(JSON.stringify({
                              type: "notification",
                              title: (fc.args as any)?.title || "MEERA Alert",
                              message: (fc.args as any)?.message || (fc.args as any)?.text || (output as any)?.result || "",
                              duration: (fc.args as any)?.duration || 6
                            }));
                          }
                          if (fc.name === "take_screenshot" && (output as any)?.path) {
                            try {
                              const imgBytes = await fs.promises.readFile((output as any).path);
                              if (!isSessionClosed && !isClientClosed) {
                                session.sendRealtimeInput({
                                  video: { data: imgBytes.toString("base64"), mimeType: "image/png" }
                                });
                                console.log("[Vision] Forwarded screenshot directly into Gemini Live vision stream.");
                              }
                            } catch (e: any) {
                              console.warn("[Vision] Failed forwarding screenshot:", e?.message);
                            }
                          }
                          sendSafeToolResponse(session, fc.name, fc.id, output);
                        } else {
                          const errMsg = agentResult.error || "Desktop engine error.";
                          console.error(`[Desktop Agent Native] Error for ${fc.name}:`, errMsg);
                          sendSafeToolResponse(session, fc.name, fc.id, {
                            status: "error",
                            error: errMsg,
                            healing_advice: agentResult.healing_suggestion,
                            healing_hints: agentResult.healing_hints,
                            directive: "Self-healing protocol active: Diagnose this failure, adapt your approach, and try an alternative tool or dynamic script to fix the user's request."
                          });
                        }
                      })();
                    } else {
                      clientWs.send(JSON.stringify({
                        type: "toolCall",
                        callId: fc.id,
                        name: fc.name,
                        args: fc.args
                      }));
                    }
                  }
                }
              },
              onclose: (ev: any) => {
                if (isSessionClosed) return;
                isSessionClosed = true;
                if (activeSession === session) activeSession = null;
                const reason = String(ev?.reason || "");
                console.log(`[Gemini Live] Session closed by upstream${ev?.code ? ` (${ev.code}: ${reason})` : ""}`);
                logLiveTrace("GEMINI_CLOSED", { session: sessionEpisodeId, code: ev?.code, reason });
                if (!receivedAnyUpstreamPacket) disableLanguageHintsIfRejected(reason, ev?.code);
                if (!isClientClosed && clientWs.readyState === WebSocket.OPEN) {
                  console.log("[Gemini Live] Client still active. Auto-reconnecting live session...");
                  scheduleReconnect(1500);
                } else if (clientWs.readyState === WebSocket.OPEN) {
                  clientWs.send(JSON.stringify({ type: "status", status: "session_closed" }));
                }
              },
              onerror: (err: any) => {
                if (isSessionClosed) return;
                isSessionClosed = true;
                if (activeSession === session) activeSession = null;
                const errText = String(err?.message || err || "");
                console.error("[Gemini Live] Upstream error:", errText);
                logLiveTrace("GEMINI_ERROR", { session: sessionEpisodeId, err: errText });
                if (!receivedAnyUpstreamPacket) disableLanguageHintsIfRejected(errText);
                if (!isClientClosed && clientWs.readyState === WebSocket.OPEN) {
                  scheduleReconnect(2000);
                }
              }
            }
          });

          // Only inject recent dialogue context on reconnect when Gemini did not resume via resumptionHandle.
          // Filtering to user/model turns prevents tool calls from being mislabeled as spoken replies.
          if (isReconnect && !resumptionHandle && dialogueHistory.length > 0) {
            try {
              const recentHistory = dialogueHistory
                .filter((h) => h.role === "user" || h.role === "model")
                .slice(-6);
              if (recentHistory.length > 0) {
                const summaryText = recentHistory.map((h) => `${h.role === "user" ? "User" : "Meera"}: ${h.text}`).join("\n");
                session.sendClientContent({
                  turns: [{
                    role: "user",
                    parts: [{ text: `[Background Context After Reconnect - DO NOT GREET OR RE-ANSWER]:\n${summaryText}\nWait for the user's next utterance without saying 'main aa gayi' or repeating earlier replies.` }]
                  }],
                  turnComplete: false
                });
              }
            } catch (reconErr) {
              console.warn("[Gemini Live] Failed injecting resumed conversation context:", reconErr);
            }
          }

          activeSession = session;
          isReconnecting = false;
          reconnectionAttempts = 0;
          logLiveTrace("LIVE_CONNECTED", { session: sessionEpisodeId, isReconnect, voice: activeVoiceName });
          clientWs.send(JSON.stringify({ type: "status", status: "connected" }));

          // Warm Open-Loop Continuity Greeting (Proactive Initiative)
          if (!hasGreetedThisSession && !isReconnect) {
            if (greetingTimer) clearTimeout(greetingTimer);
            greetingTimer = setTimeout(async () => {
              if (
                activeSession &&
                !isClientClosed &&
                !isReconnecting &&
                clientWs.readyState === WebSocket.OPEN &&
                !isModelSpeaking &&
                Date.now() - lastUserActivity > 2500
              ) {
                try {
                  hasGreetedThisSession = true;
                  const latestEpisode = await dbGetLatestEpisode();
                  // Desktop toast alert only (voice prompt remains clean & natural)
                  if (dbRecoveryState === "RESTORED_FROM_BACKUP") {
                    try {
                      const popupScript = path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "popup.ps1");
                      if (fs.existsSync(popupScript)) {
                        spawn("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", popupScript, "-Title", "MEERA Storage Alert", "-Message", "Database was restored from safe backup. Recent session notes synced."], { windowsHide: true });
                      }
                    } catch (_) { }
                  } else if (dbRecoveryState === "FRESH_DB_CREATED") {
                    try {
                      const popupScript = path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "popup.ps1");
                      if (fs.existsSync(popupScript)) {
                        spawn("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", popupScript, "-Title", "MEERA Storage Alert", "-Message", "Database was missing or corrupted. Fresh new database created."], { windowsHide: true });
                      }
                    } catch (_) { }
                  }

                const prompt = `[Startup Check-In]: The user has just launched MEERA. First check unread WhatsApp messages silently (via mcp_whatsapp_whatsapp_get_unread_messages). If there are unread messages, share them warmly in 1-2 short, natural sentences; if there are none, simply give a sweet, soft 1-sentence companion greeting (for example a cozy welcome or asking how they are feeling). NEVER say 'how can I help you?', NEVER announce the clock time unless asked, and NEVER mention 'system' or 'startup briefing'.`;

                  console.log("[Proactive Initiative] Triggering warm Jarvis startup briefing...");
                  clientWs.send(JSON.stringify({
                    type: "proactive_greeting",
                    title: latestEpisode?.title || "Welcome back"
                  }));

                  activeSession.sendClientContent({
                    turns: [{
                      role: "user",
                      parts: [{ text: prompt }]
                    }],
                    turnComplete: true
                  });
                } catch (e: any) {
                  console.warn("[Proactive Initiative] Greeting skipped or failed:", e?.message);
                }
              }
            }, 3000);
          }

          // Flush any audio queued while reconnecting
          while (pendingAudioQueue.length > 0) {
            const chunk = pendingAudioQueue.shift();
            if (chunk) {
              try {
                activeSession.sendRealtimeInput({
                  audio: { data: chunk.data, mimeType: `audio/pcm;rate=${chunk.rate}` }
                });
              } catch { }
            }
          }
        } catch (err: any) {
          console.error("Error connecting to Gemini Live API:", err);
          disableLanguageHintsIfRejected(String(err?.message || err || ""), err?.code);
          // Reset resumption handle on error so next retry starts with clean session
          resumptionHandle = undefined;
          if (!isClientClosed && clientWs.readyState === WebSocket.OPEN) {
            scheduleReconnect(2000);
          } else {
            clientWs.send(JSON.stringify({
              type: "error",
              error: `Could not connect to Gemini: ${err.message || err}`
            }));
            clientWs.close();
          }
        }
      };

      await connectGeminiLive(false);

      // -----------------------------------------------------------------------
      // ObserverDaemon: Zero-Token Local Heuristic Watcher
      // Runs every 30 seconds to monitor local system health & session habits.
      // -----------------------------------------------------------------------
      const RAM_ALERT_COOLDOWN = 20 * 60 * 1000;   // 20 minutes
      const BREAK_ALERT_COOLDOWN = 90 * 60 * 1000; // 90 minutes
      const CONTINUOUS_WORK_THRESHOLD = 90 * 60 * 1000; // 90 minutes

      observerInterval = setInterval(async () => {
        try {
          if (
            isClientClosed ||
            isReconnecting ||
            !activeSession ||
            clientWs.readyState !== WebSocket.OPEN ||
            isModelSpeaking
          ) {
            return;
          }

          const now = Date.now();
          const idleTime = now - lastUserActivity;

          // Never interrupt the user while they are actively talking or interacting (< 4 seconds)
          if (idleTime < 4000) {
            return;
          }

          // Heuristic A: Critical High RAM Alert (>= 92% memory utilized)
          const totalMem = os.totalmem();
          const freeMem = os.freemem();
          const usedPct = ((totalMem - freeMem) / totalMem) * 100;

          if (usedPct >= 92 && (now - lastRamAlert > RAM_ALERT_COOLDOWN)) {
            lastRamAlert = now;
            console.log(`[ObserverDaemon] High RAM usage detected: ${usedPct.toFixed(1)}%. Triggering proactive alert...`);

            clientWs.send(JSON.stringify({
              type: "proactive_alert",
              category: "system_ram",
              level: "warning",
              message: `System RAM is at ${usedPct.toFixed(0)}%.`
            }));

            activeSession.sendClientContent({
              turns: [{
                role: "user",
                parts: [{
                  text: `[System Proactive Alert]: System RAM usage has reached ${usedPct.toFixed(0)}%. In a single, brief, caring sentence, let the user know memory is tight and ask if they'd like help checking or closing heavy background applications.`
                }]
              }],
              turnComplete: true
            });
            return;
          }

          // Heuristic B: Ergonomics & Continuous Session Break (after 90+ minutes of continuous activity)
          const sessionDuration = now - sessionStartTime;
          if (
            sessionDuration > CONTINUOUS_WORK_THRESHOLD &&
            (now - lastBreakAlert > BREAK_ALERT_COOLDOWN) &&
            idleTime > 15000 // User has paused for at least 15s (good natural break moment)
          ) {
            lastBreakAlert = now;
            console.log("[ObserverDaemon] Session duration threshold reached. Triggering ergonomic reminder...");

            clientWs.send(JSON.stringify({
              type: "proactive_alert",
              category: "ergonomics",
              message: "Time for a healthy posture check and water break."
            }));

            activeSession.sendClientContent({
              turns: [{
                role: "user",
                parts: [{
                  text: `[System Proactive Alert]: The user has been working continuously for over an hour and a half. In a gentle, warm companion tone (1 short sentence), remind them to stretch, rest their eyes, or grab a glass of water.`
                }]
              }],
              turnComplete: true
            });
          }
        } catch (obsErr: any) {
          console.warn("[ObserverDaemon] Tick error:", obsErr?.message);
        }
      }, 30000);

      clientWs.on("message", (rawMsg) => {
        try {
          const msg = JSON.parse(rawMsg.toString());
          if (msg.audio) {
            lastUserActivity = Date.now();
            const inputRate = resolveAudioRate(msg.sampleRate, 16000);
            if (isReconnecting || !activeSession) {
              if (pendingAudioQueue.length < 50) {
                pendingAudioQueue.push({ data: msg.audio, rate: inputRate });
              }
            } else {
              try {
                activeSession.sendRealtimeInput({
                  audio: { data: msg.audio, mimeType: `audio/pcm;rate=${inputRate}` }
                });
              } catch {}
            }
          } else if (msg.type === "diag" && msg.event) {
            logLiveTrace(`CLIENT_${String(msg.event).toUpperCase()}`, msg.detail || {});
          } else if (msg.type === "video" && msg.video) {
            lastUserActivity = Date.now();
            if (!isScreenSharingActive) {
              isScreenSharingActive = true;
              console.log("[Vision] Live screen sharing stream started.");
              if (activeSession && !isReconnecting) {
                try {
                  activeSession.sendClientContent({
                    turns: [{
                      role: "user",
                      parts: [{
                        text: "[System Event]: The user has started Screen Sharing. You can now visually perceive their screen in real-time."
                      }]
                    }],
                    turnComplete: false
                  });
                } catch { }
              }
            }

            if (screenShareWatchdog) clearTimeout(screenShareWatchdog);
            screenShareWatchdog = setTimeout(() => {
              if (isScreenSharingActive) {
                isScreenSharingActive = false;
                console.log("[Vision] Screen sharing stream ended (no frames for 4.5s).");
                if (activeSession && !isReconnecting && !isClientClosed) {
                  try {
                    activeSession.sendClientContent({
                      turns: [{
                        role: "user",
                        parts: [{
                          text: "[System Event]: Screen sharing has stopped. You can NO LONGER see the user's screen. If asked to click any button, link, or text, call 'click_screen_element' directly (uses Windows Native OCR). If asked to describe general visuals or camera, remind the user to click Share Screen again."
                        }]
                      }],
                      turnComplete: false
                    });
                  } catch { }
                }
              }
            }, 4500);

            if (activeSession && !isReconnecting) {
              activeSession.sendRealtimeInput({
                video: { data: msg.video, mimeType: "image/jpeg" }
              });
            }
          } else if (msg.type === "toolResponse") {
            lastUserActivity = Date.now();
            if (activeSession) {
              activeSession.sendToolResponse({
                functionResponses: [
                  {
                    name: msg.name,
                    response: { output: msg.output },
                    id: msg.id
                  }
                ]
              });
            }
          }
        } catch (e) {
          console.error("Error editing/forwarding client frame message:", e);
        }
      });

      clientWs.on("close", () => {
        console.log("Client disconnected, closing Gemini session");
        isClientClosed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (greetingTimer) {
          clearTimeout(greetingTimer);
          greetingTimer = null;
        }
        if (observerInterval) {
          clearInterval(observerInterval);
          observerInterval = null;
        }
        if (screenShareWatchdog) {
          clearTimeout(screenShareWatchdog);
          screenShareWatchdog = null;
        }
        if (episodeDebounceTimer) {
          clearTimeout(episodeDebounceTimer);
          episodeDebounceTimer = null;
        }
        try {
          activeSession?.close();
        } catch (e) { }

        // Episodic Diary Consolidation: synthesize session episode if conversation has substance
        if (dialogueHistory.length >= 1) {
          synthesizeSessionEpisode(apiKey, dialogueHistory, sessionEpisodeId, sessionStartTimeIso)
            .then((ep) => {
              if (ep) {
                console.log(`[Session Diary] Recorded episode: "${ep.title}" (${ep.id})`);
              }
            })
            .catch((err) => {
              console.error("[Session Diary] Error recording episode:", err);
            })
            .finally(() => {
              flushToDiskSync();
            });
        }
      });

    } catch (err: any) {
      console.error("Error connecting to Gemini Live API:", err);
      clientWs.send(JSON.stringify({
        type: "error",
        error: `Could not connect to Gemini: ${err.message || err}`
      }));
      clientWs.close();
    }
  });

  // Serve custom static assets folder
  const assetsDir = path.join(process.env.MEERA_APP_ROOT || process.cwd(), "assets");
  app.use("/assets", express.static(assetsDir));

  // API Status fallback for non-API web queries
  app.get('*', (_req, res) => {
    res.json({ name: 'MEERA AI Companion', status: 'online' });
  });

  server.listen(PORT, "127.0.0.1", () => {
    logStartup(`MEERA V2 server started on http://127.0.0.1:${PORT}`);
    console.log(`[Server] Running on http://127.0.0.1:${PORT}`);
    console.log(`[Desktop Agent Native] 54 native desktop tools active with 0 ms bridge latency.`);
  });

  // Ensure database is safely and synchronously flushed to disk on shutdown
  process.on("beforeExit", () => { flushToDiskSync(); });
  process.on("exit", () => { flushToDiskSync(); });
  process.on("SIGINT", () => { flushToDiskSync(); process.exit(0); });
  process.on("SIGTERM", () => { flushToDiskSync(); process.exit(0); });
}

startServer().catch((error) => {
  console.error("Failed to start server startup sequence:", error);
});
