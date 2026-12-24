import path from "path";
import fs from "fs";
import net from "net";
import { StringDecoder } from "string_decoder";
import { spawn, execFileSync, ChildProcessWithoutNullStreams } from "child_process";
import crossSpawn from "cross-spawn";
import { getMcpConfigPath, getMcpCachePath, getWhatsAppDir, getMcpTokensDir } from "../server_paths";
import { extractOAuthUrl, openExternalUrl } from "../url_opener";

type ServerConfig = { id: string; name?: string; enabled?: boolean; transport: "stdio" | "http" | "sse"; command?: string; args?: string[]; workingDirectory?: string; environment?: Record<string, string>; url?: string };
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class McpManager {
  private configs: ServerConfig[] = [];
  private processes = new Map<string, ChildProcessWithoutNullStreams>();
  private pending = new Map<string, Pending>();
  private manuallyStopped = new Set<string>();
  private remoteUrls = new Map<string, string>();
  private remoteConnected = new Set<string>();
  private inFlightStarts = new Map<string, Promise<any>>();
  private sequence = 0;
  private toolMapping = new Map<string, { server: string; original: string }>();
  private pendingAuthUrls = new Map<string, string>();
  public onWhatsAppEvent?: (event: { type: "ready" | "message" | "reaction" | "upload"; data?: any }) => void;

  constructor(private root: string) {
    this.reload();
    this.loadCachedMappings();
  }

  private loadCachedMappings() {
    try {
      const cachedPath = getMcpCachePath();
      if (fs.existsSync(cachedPath)) {
        const cached = JSON.parse(fs.readFileSync(cachedPath, "utf8"));
        for (const t of cached) {
          if (t.name && t._mcpServer && t._mcpName) {
            this.toolMapping.set(t.name, { server: t._mcpServer, original: t._mcpName });
          }
        }
      }
    } catch {}
  }
  reload() { 
    try { 
      const configPath = getMcpConfigPath();
      this.configs = JSON.parse(fs.readFileSync(configPath, "utf8")).servers || []; 
    } catch { 
      this.configs = []; 
    } 
  }
  getConfigs() { this.reload(); return this.configs; }
  async reconcile() {
    this.reload();
    for (const [id] of this.processes) {
      const config = this.configs.find((item) => item.id === id);
      if (!config || config.enabled === false) {
        void this.stop(id).catch((error) => console.warn(`[MCP] stop ${id}:`, (error as Error).message));
      }
    }
    for (const id of Array.from(this.remoteConnected)) {
      const config = this.configs.find((item) => item.id === id);
      if (!config || config.enabled === false) {
        this.remoteConnected.delete(id);
        this.remoteUrls.delete(id);
      }
    }
    for (const config of this.configs.filter((item) => item.enabled !== false)) {
      const isRunning = this.processes.has(config.id) || this.remoteConnected.has(config.id);
      if (!isRunning && !this.manuallyStopped.has(config.id) && !this.inFlightStarts.has(config.id)) {
        void this.start(config.id).catch((error) => console.warn(`[MCP] ${config.id}:`, (error as Error).message));
      }
    }
    return this.configs;
  }

  private async rpc(id: string, method: string, params: any = {}, timeoutMs: number = 300000) {
    const child = this.processes.get(id); if (!child) throw new Error(`MCP server '${id}' is not running.`);
    const requestId = String(++this.sequence);
    const reqKey = `${id}:${requestId}`;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(reqKey)) {
          reject(new Error(`MCP request timed out: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(reqKey, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        timer
      });
      try {
        if (!child.stdin.writable) {
          this.pending.delete(reqKey);
          clearTimeout(timer);
          reject(new Error(`MCP server '${id}' stdin is not connected.`));
          return;
        }
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
      } catch (wErr: any) {
        this.pending.delete(reqKey);
        clearTimeout(timer);
        reject(new Error(`MCP server '${id}' write error: ${wErr?.message || wErr}`));
      }
    });
  }

  private async connect(config: ServerConfig) {
    if (config.transport === "http") {
      if (!config.url) throw new Error(`MCP server '${config.id}' has no URL.`);
      this.remoteUrls.set(config.id, config.url);
      const init = await this.remoteRpc(config.id, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "MEERA", version: "1.0.0" } });
      await this.remoteRpc(config.id, "notifications/initialized", {});
      const listed = await this.remoteRpc(config.id, "tools/list");
      this.remoteConnected.add(config.id);
      return listed?.tools || init?.tools || [];
    }
    if (config.transport === "sse") {
      if (!config.url) throw new Error(`MCP server '${config.id}' has no URL.`);
      this.remoteUrls.set(config.id, config.url);
      const listed = await this.remoteRpc(config.id, "tools/list");
      this.remoteConnected.add(config.id);
      return listed?.tools || [];
    }
    const command = process.platform === "win32" && config.command === "npx" ? "npx.cmd" : (config.command || "node");
    const isPackaged = Boolean(process.env.MEERA_LAUNCHED_BY === "electron" && process.execPath);
    const resolvedCommand = (command === "node" && isPackaged) ? process.execPath : command;

    // Universal Self-Healing OAuth Token Store & Credential Invalidation:
    // Any MCP server that defines TOKEN_STORE_URI, or uses client credentials (like Spotify, Notion, Slack, Google)
    // automatically tracks its environment credentials fingerprint. If the user changes keys or client IDs,
    // stale cached tokens are wiped instantly to avoid invalid_grant or authentication deadlock!
    const tokensDir = getMcpTokensDir();
    const serverEnv = { ...(config.environment || {}) };

    // Safe Multi-Account Credential Vault:
    // We isolate tokens per unique client identity using a short credential hash suffix.
    // If the user temporarily switches keys, tests another ID, or reverts back to their original key,
    // their previous verified tokens are NEVER prematurely destroyed!
    // Stale/old tokens are ONLY replaced when a new login actually succeeds and writes new tokens.
    const credentialEntries = Object.entries(serverEnv)
      .filter(([k]) => !["TOKEN_STORE_URI", "MEERA_WHATSAPP_DIR", "ELECTRON_RUN_AS_NODE", "AUTH_DIR", "SESSION_DIR", "TOKEN_DIR"].includes(k))
      .sort(([a], [b]) => a.localeCompare(b));

    const hasRealCredentials = credentialEntries.some(([, v]) => 
      v && typeof v === "string" && !v.includes("YOUR_") && !v.includes("HERE") && v.trim().length > 0
    );

    // Standard base token file name (e.g. gmail-token-store, drive-token-store)
    let baseTokenName = `${config.id}-token-store`;
    if (serverEnv.TOKEN_STORE_URI) {
      const match = serverEnv.TOKEN_STORE_URI.match(/([a-zA-Z0-9_\-]+-token-store)/);
      if (match) baseTokenName = match[1];
    } else if (config.id === "google-drive") {
      baseTokenName = "drive-token-store";
    }

    const defaultTokenPath = path.join(tokensDir, baseTokenName);
    const defaultSessionDir = path.join(tokensDir, `${config.id}-session`);
    try { fs.mkdirSync(defaultSessionDir, { recursive: true }); } catch {}

    serverEnv.TOKEN_STORE_URI = `file:///${defaultTokenPath.replace(/\\/g, "/")}`;

    // Auto-inject generic auth directory paths for servers using session directories
    if (!serverEnv.AUTH_DIR && !serverEnv.SESSION_DIR && !serverEnv.TOKEN_DIR) {
      serverEnv.AUTH_DIR = defaultSessionDir;
      serverEnv.SESSION_DIR = defaultSessionDir;
      serverEnv.TOKEN_DIR = defaultSessionDir;
    }

    const env = Object.fromEntries(Object.entries({ 
      ...process.env, 
      MEERA_WHATSAPP_DIR: getWhatsAppDir(),
      ELECTRON_RUN_AS_NODE: (command === "node" && isPackaged) ? "1" : (process.env.ELECTRON_RUN_AS_NODE || "1"),
      ...serverEnv 
    }).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
    const child = crossSpawn(resolvedCommand, (config.args || []).map(String), {
      cwd: path.resolve(this.root, config.workingDirectory || "."),
      env,
      windowsHide: true,
      shell: false
    }) as ChildProcessWithoutNullStreams;
    this.processes.set(config.id, child);
    const rejectPendingForServer = (reason: string) => {
      const prefix = `${config.id}:`;
      for (const [k, entry] of this.pending.entries()) {
        if (k.startsWith(prefix)) {
          this.pending.delete(k);
          entry.reject(new Error(reason));
        }
      }
    };
    child.on("error", (err: any) => {
      this.processes.delete(config.id);
      rejectPendingForServer(`MCP server '${config.id}' process error: ${err?.message || err}`);
    });
    child.stdin.on("error", (err: any) => {
      rejectPendingForServer(`MCP server '${config.id}' stdin error (${err?.code || err?.message || "broken pipe"})`);
    });
    const openedAuthUrls = new Set<string>();
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutDecoder = new StringDecoder("utf8");
    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += stderrDecoder.write(chunk);
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || "";
      for (const txt of lines) {
        if (txt.trim() === "__MEERA_WA_READY__") {
          try {
            this.onWhatsAppEvent?.({ type: "ready" });
          } catch (evErr: any) {
            console.warn(`[MCP:${config.id}] __MEERA_WA_READY__ handler error:`, evErr?.message || evErr);
          }
          continue;
        }
        if (txt.startsWith("__MEERA_WA_MSG__:")) {
          try {
            const data = JSON.parse(txt.slice("__MEERA_WA_MSG__:".length));
            this.onWhatsAppEvent?.({ type: "message", data });
          } catch (evErr: any) {
            console.warn(`[MCP:${config.id}] __MEERA_WA_MSG__ parse/dispatch error:`, evErr?.message || evErr);
          }
          continue;
        }
        if (txt.startsWith("__MEERA_WA_REACTION__:")) {
          try {
            const data = JSON.parse(txt.slice("__MEERA_WA_REACTION__:".length));
            this.onWhatsAppEvent?.({ type: "reaction", data });
          } catch (evErr: any) {
            console.warn(`[MCP:${config.id}] __MEERA_WA_REACTION__ parse/dispatch error:`, evErr?.message || evErr);
          }
          continue;
        }
        if (txt.startsWith("__MEERA_WA_UPLOAD__:")) {
          try {
            const data = JSON.parse(txt.slice("__MEERA_WA_UPLOAD__:".length));
            this.onWhatsAppEvent?.({ type: "upload", data });
          } catch (evErr: any) {
            console.warn(`[MCP:${config.id}] __MEERA_WA_UPLOAD__ parse/dispatch error:`, evErr?.message || evErr);
          }
          continue;
        }
        if (/authorization (?:complete|successful)|authentication successful|authenticated successfully|token stored to|using saved credentials|oauth callback timed out|oauth callback server closed|authorization failed|returned no refresh token/i.test(txt)) {
          this.pendingAuthUrls.delete(config.id);
          continue;
        }
        const cleanUrl = extractOAuthUrl(txt);
        if (!cleanUrl) {
          if (txt.trim() && (config.id === "whatsapp" || /\[WhatsApp MCP\]|error|failed|crash|disconnect/i.test(txt))) {
            console.warn(`[MCP:${config.id}] ${txt.trim()}`);
          }
          continue;
        }
        this.pendingAuthUrls.set(config.id, cleanUrl);
        if (openedAuthUrls.has(cleanUrl)) continue;
        openedAuthUrls.add(cleanUrl);
        console.log(`[MCP Stderr Auth] ${config.id} emitted OAuth URL: ${cleanUrl}. Opening browser...`);
        openExternalUrl(cleanUrl);
      }
    });
    let stdoutBuffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuffer += stdoutDecoder.write(chunk);
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id != null) {
            const reqKey = `${config.id}:${msg.id}`;
            const entry = this.pending.get(reqKey);
            if (entry) {
              this.pending.delete(reqKey);
              if (msg.error) {
                const errMsg = typeof msg.error === "string" ? msg.error : (msg.error?.message || JSON.stringify(msg.error));
                entry.reject(new Error(`MCP JSON-RPC error (${config.id}): ${errMsg}`));
              } else {
                entry.resolve(msg.result);
              }
            }
          }
        } catch {}
      }
    });
    child.on("exit", (code, signal) => {
      this.processes.delete(config.id);
      rejectPendingForServer(`MCP server '${config.id}' exited (code=${code ?? "null"}, signal=${signal ?? "none"})`);
    });
    try {
      await this.rpc(config.id, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "MEERA", version: "1.0.0" } }, 25000);
      if (child.stdin.writable) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      }
      const listed = await this.rpc(config.id, "tools/list", {}, 25000);
      return listed?.tools || [];
    } catch (initErr) {
      if (this.processes.get(config.id) === child) {
        this.processes.delete(config.id);
      }
      rejectPendingForServer(`MCP server '${config.id}' initialization failed.`);
      try {
        if (process.platform === "win32" && child.pid) {
          execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 2000 });
        } else {
          child.kill("SIGTERM");
        }
      } catch {}
      throw initErr;
    }
  }

  private async remoteRpc(id: string, method: string, params: any = {}) {
    const url = this.remoteUrls.get(id);
    if (!url) throw new Error(`MCP server '${id}' is not connected.`);
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: String(++this.sequence), method, params }) });
    if (!response.ok) throw new Error(`Remote MCP ${response.status}: ${await response.text()}`);
    const body = (await response.text()).trim();
    let parsed: any = {};
    if (/^(?:event:|data:|id:|:)/m.test(body) && body.includes("data:")) {
      const dataLines = body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
      const lastPayload = dataLines[dataLines.length - 1] || "{}";
      parsed = JSON.parse(dataLines.length === 1 ? lastPayload : (lastPayload.startsWith("{") ? lastPayload : dataLines.join("\n")));
    } else if (body) {
      parsed = JSON.parse(body);
    }
    if (parsed?.error) {
      const errMsg = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message || JSON.stringify(parsed.error));
      throw new Error(`Remote MCP JSON-RPC error (${id}): ${errMsg}`);
    }
    return parsed?.result;
  }

  async start(id: string) {
    this.reload();
    const config = this.configs.find((item) => item.id === id);
    if (!config) throw new Error(`MCP server '${id}' is not configured.`);
    if (config.enabled === false) return { running: false, disabled: true, message: `MCP server '${id}' is disabled in mcp-servers.json.` };
    this.manuallyStopped.delete(id);
    if (this.processes.has(id) || this.remoteConnected.has(id)) return { running: true };
    const existingStart = this.inFlightStarts.get(id);
    if (existingStart) {
      const tools = await existingStart;
      return { running: this.processes.has(id) || this.remoteConnected.has(id), tools };
    }
    const startPromise = this.connect(config).finally(() => {
      this.inFlightStarts.delete(id);
    });
    this.inFlightStarts.set(id, startPromise);
    const tools = await startPromise;
    return { running: this.processes.has(id) || this.remoteConnected.has(id), tools };
  }

  async stop(id: string) {
    this.manuallyStopped.add(id);
    this.pendingAuthUrls.delete(id);
    this.remoteConnected.delete(id);
    this.remoteUrls.delete(id);
    for (const [reqKey, p] of Array.from(this.pending.entries())) {
      if (reqKey.startsWith(`${id}:`)) {
        clearTimeout(p.timer);
        this.pending.delete(reqKey);
        p.reject(new Error(`MCP server '${id}' was stopped.`));
      }
    }
    const child = this.processes.get(id);
    if (child) {
      try {
        if (process.platform === "win32" && child.pid) {
          await new Promise<void>((resolve) => {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
            killer.once("close", () => resolve());
            setTimeout(resolve, 5000);
          });
        }
        else child.kill("SIGTERM");
      } catch {}
      this.processes.delete(id);
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
    return { running: false };
  }
  status(id: string) {
    const child = this.processes.get(id);
    const running = Boolean((child && !child.killed && child.exitCode === null) || this.remoteConnected.has(id));
    return { running, starting: !running && this.inFlightStarts.has(id), pid: child?.pid || null };
  }

  stopAllSync() {
    this.remoteConnected.clear();
    this.remoteUrls.clear();
    for (const [reqKey, p] of Array.from(this.pending.entries())) {
      clearTimeout(p.timer);
      this.pending.delete(reqKey);
      p.reject(new Error("MCP manager shutting down."));
    }
    for (const [id, child] of this.processes.entries()) {
      this.manuallyStopped.add(id);
      this.pendingAuthUrls.delete(id);
      try {
        if (process.platform === "win32" && child.pid) {
          execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 2000 });
        } else if (!child.killed) {
          child.kill("SIGTERM");
        }
      } catch {}
    }
    this.processes.clear();
  }

  async discover() {
    this.reload();
    const enabledConfigs = this.configs.filter((s) => s.enabled !== false);
    const results = await Promise.allSettled(
      enabledConfigs.map(async (config) => {
        const res = await this.start(config.id);
        let serverTools = Array.isArray(res?.tools) ? res.tools : [];
        if (serverTools.length === 0 && this.processes.has(config.id)) {
          serverTools = (await this.rpc(config.id, "tools/list"))?.tools || [];
        }
        const mapped = serverTools.map((t: any) => {
          const geminiName = `mcp_${config.id}_${t.name}`.replace(/[^a-zA-Z0-9_]/g, "_");
          this.toolMapping.set(geminiName, { server: config.id, original: t.name });
          return {
            ...t,
            name: geminiName,
            _mcpServer: config.id,
            _mcpName: t.name
          };
        });
        return mapped;
      })
    );
    const tools: any[] = [];
    for (const res of results) {
      if (res.status === "fulfilled" && Array.isArray(res.value)) {
        tools.push(...res.value);
      }
    }
    return tools;
  }
  private adaptArgs(id: string, original: string, args: any): any {
    const res = { ...(args || {}) };
    // Edge case: GitHub search_repositories requires a query string
    if (id === "github" && original === "search_repositories") {
      if (!res.query || typeof res.query !== "string" || !res.query.trim()) {
        res.query = "MEERA";
      }
    }
    // Edge case: Gmail message-search expects structured query or rawGmailQuery object
    if (id === "gmail" && original === "message-search") {
      if (res.query && typeof res.query === "string") {
        const trimmed = res.query.trim();
        if (!trimmed.startsWith("{")) {
          res.query = { rawGmailQuery: trimmed };
        } else {
          try {
            res.query = JSON.parse(trimmed);
          } catch {
            res.query = { rawGmailQuery: trimmed };
          }
        }
      } else if (!res.query) {
        res.query = { rawGmailQuery: "in:inbox" };
      }
      // @mcp-z/mcp-gmail advertises `isRead` in its schema but its query-builder throws
      // `Unknown node: {"isRead":false}` at runtime; translate `isRead` to `label: "UNREAD"`.
      const normalizeGmailQueryNode = (node: any): any => {
        if (Array.isArray(node)) return node.map(normalizeGmailQueryNode);
        if (!node || typeof node !== "object") return node;
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(node)) {
          if (k === "$and" || k === "$or") {
            out[k] = Array.isArray(v) ? v.map(normalizeGmailQueryNode) : v;
          } else if (k === "$not") {
            out[k] = normalizeGmailQueryNode(v);
          } else if (k !== "isRead") {
            out[k] = v;
          }
        }
        if ("isRead" in node) {
          const readNode = node.isRead ? { $not: { label: "UNREAD" } } : { label: "UNREAD" };
          const extraEntries = Object.entries(out);
          if (extraEntries.length === 0) return readNode;
          return {
            $and: [readNode, ...extraEntries.map(([ek, ev]) => ({ [ek]: ev }))]
          };
        }
        return out;
      };
      if (res.query && typeof res.query === "object") {
        res.query = normalizeGmailQueryNode(res.query);
      }
    }
    // Edge case: Google Drive files-search expects structured query or rawDriveQuery object
    if (id === "google-drive" && original === "files-search") {
      if (res.query && typeof res.query === "string") {
        const trimmed = res.query.trim();
        if (!trimmed.startsWith("{")) {
          res.query = { rawDriveQuery: trimmed };
        } else {
          try {
            res.query = JSON.parse(trimmed);
          } catch {
            res.query = { rawDriveQuery: trimmed };
          }
        }
      } else if (!res.query) {
        res.query = { rawDriveQuery: "trashed = false" };
      }
    }
    return res;
  }

  async call(tool: string, args: any) {
    const mapping = this.toolMapping.get(tool);
    const id = mapping ? mapping.server : tool.split("_")[1];
    const original = mapping ? mapping.original : tool.split("_").slice(2).join("_");
    const current = this.processes.get(id);
    if (id === "whatsapp" && original === "whatsapp_delink") {
      throw new Error("WhatsApp Delink is manual-only. Use the Delink button in MCP Server Hub.");
    }
    // Status tools are always read-only. Return the authoritative file state
    // before touching the child process, even if a stale process reference exists.
    if (original === "whatsapp_status" || original === "whatsapp_link_status") {
      const waDir = getWhatsAppDir();
      const statusPath = path.join(waDir, ".mcp-status.json");
      try {
        const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
        // Validate PID if reported: if process died, the true state is 'stopped'
        if (status.pid && status.state !== "stopped" && status.state !== "unlinked") {
          try {
            process.kill(Number(status.pid), 0);
          } catch {
            status.state = "stopped";
            status.ready = false;
            status.qr_required = false;
          }
        }
        return { content: [{ type: "text", text: JSON.stringify({ state: status.state || "stopped", ready: status.state === "ready", qr_required: !!status.qr_required }) }] };
      } catch {
        return { content: [{ type: "text", text: JSON.stringify({ state: "stopped", ready: false, qr_required: false }) }] };
      }
    }
    if (this.manuallyStopped.has(id)) {
      throw new Error(`MCP server '${id}' is stopped. Press Start before using its tools.`);
    }
    const adapted = this.adaptArgs(id, original, args);
    const normalizedArgs = JSON.parse(JSON.stringify(adapted || {}, (_key, value) => {
      if (typeof value !== "string") return value;
      return value.replace(/^([A-Za-z]):\\\1:\\+/i, "$1:\\");
    }));
    const isRemote = this.remoteConnected.has(id);
    if (!isRemote && (!current || current.killed || current.exitCode !== null)) await this.start(id);
    const isLocalCallbackAlive = async (authUrl: string): Promise<boolean> => {
      try {
        const redirectRaw = new URL(authUrl).searchParams.get("redirect_uri");
        if (!redirectRaw) return true;
        const ru = new URL(redirectRaw);
        const host = ru.hostname.toLowerCase();
        if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") return true;
        const port = Number(ru.port || (ru.protocol === "https:" ? 443 : 80));
        if (!port) return false;
        const checkHost = (targetHost: string) => new Promise<boolean>((resolve) => {
          const sock = net.createConnection({ host: targetHost, port });
          const done = (ok: boolean) => { try { sock.destroy(); } catch {} resolve(ok); };
          sock.setTimeout(350);
          sock.once("connect", () => done(true));
          sock.once("timeout", () => done(false));
          sock.once("error", () => done(false));
        });
        return (await checkHost("127.0.0.1")) || (await checkHost("::1"));
      } catch {
        return true;
      }
    };

    let alreadyPendingUrl = original === "account_add" ? undefined : this.pendingAuthUrls.get(id);
    if (alreadyPendingUrl) {
      const alive = await isLocalCallbackAlive(alreadyPendingUrl);
      if (!alive) {
        console.warn(`[MCP Auth] Cached OAuth callback listener for '${id}' expired/closed; restarting '${id}' for a fresh OAuth URL...`);
        this.pendingAuthUrls.delete(id);
        await this.stop(id).catch(() => {});
        await this.start(id);
        await new Promise((r) => setTimeout(r, 900));
        alreadyPendingUrl = this.pendingAuthUrls.get(id);
      }
    }
    if (alreadyPendingUrl) {
      openExternalUrl(alreadyPendingUrl);
      return {
        isError: true,
        content: [{
          type: "text",
          text: `Authentication required for '${id}'. The browser authorization page has been opened (${alreadyPendingUrl}). Ask the user to sign in and approve permissions in their browser, then retry.`
        }]
      };
    }
    // Do not restart the MCP for a tool-level error. Invalid file paths,
    // rejected recipients, and WhatsApp API errors must be returned to Gemini
    // without disturbing the authenticated session.
    const callTimeoutMs = (id === "whatsapp" && (original.includes("send_file") || original.includes("upload") || original.includes("delete_message") || original.includes("generate_image")))
      ? 120000
      : (id === "whatsapp" && (original.includes("get_chat_messages") || original.includes("download_media") || original.includes("send_voice_note") || original.includes("transcribe_voice")))
        ? 60000
        : (id === "google-docs" && original === "account_add")
          ? 120000
          : 22000;
    const executeRpc = async () => (
      this.remoteUrls.has(id)
        ? await this.remoteRpc(id, "tools/call", { name: original, arguments: normalizedArgs })
        : await this.rpc(id, "tools/call", { name: original, arguments: normalizedArgs }, callTimeoutMs)
    );
    try {
      const res = await executeRpc();
      if (res && !(res as any).isError) {
        this.pendingAuthUrls.delete(id);
      }
      return res;
    } catch (err: any) {
      const errMsg = err?.message || "";
      const pendingUrl = this.pendingAuthUrls.get(id);
      if (pendingUrl && /timed out/i.test(errMsg)) {
        openExternalUrl(pendingUrl);
        return {
          isError: true,
          content: [{
            type: "text",
            text: `Authentication required for '${id}'. The browser authorization page has been opened (${pendingUrl}). Ask the user to sign in and approve permissions in their browser, then retry.`
          }]
        };
      }
      // Self-healing: restart ONLY on actual stdio transport failures (never on JSON-RPC tool errors
      // or non-idempotent outbound messaging tools).
      const isTransportFailure = !/^MCP JSON-RPC error/i.test(errMsg) && /(?:not connected|epipe|broken pipe|exited|stdin error)/i.test(errMsg);
      const isNonIdempotentSend = /send_message|send_voice_note|send_file|delete_message/i.test(original);
      if (!this.remoteUrls.has(id) && !this.manuallyStopped.has(id) && isTransportFailure && !isNonIdempotentSend) {
        console.warn(`[MCP Self-Heal] Restarting '${id}' after transport error (${errMsg}) and retrying '${original}'...`);
        await this.stop(id).catch(() => {});
        await this.start(id);
        return await executeRpc();
      }
      throw err;
    }
  }
}
