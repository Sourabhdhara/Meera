// Minimal WhatsApp MCP server over stdio.
// The saved .wwebjs_auth directory is intentionally preserved between runs.
import readline from "node:readline";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import whatsappPkg from "../node_modules/whatsapp-web.js/index.js";
import qrcode from "qrcode-terminal";
import { TOOL_DEFINITIONS, executeWhatsAppTool, saveWhatsAppMediaToTemp, extractMessageBodyText, resolveMessageBodyText } from "./whatsapp-tools.mjs";

const { Client, LocalAuth } = whatsappPkg;
const appDir = path.dirname(fileURLToPath(import.meta.url));
const storageDir = process.env.MEERA_WHATSAPP_DIR || appDir;
try { fsSync.mkdirSync(storageDir, { recursive: true }); } catch {}

let state = "starting";
let lastQr = false;
let qrText = "";
let client;
let recoverPromise = null;
let startInFlightPromise = null;
let activePollStoppers = [];
const seenIncomingIds = new Set();
const statusFile = path.join(storageDir, ".mcp-status.json");
const lockFile = path.join(storageDir, ".mcp.lock");
const authSessionDir = path.join(storageDir, "session");
const userDataDir = path.join(authSessionDir, "session");
let relinkRequired = false;
try { relinkRequired = JSON.parse(fsSync.readFileSync(statusFile, "utf8")).state === "unlinked"; } catch {}

function cleanupOwnedBrowser() {
  if (process.platform !== "win32") return;
  const escaped = userDataDir.replace(/'/g, "''");
  const command = `$profile='${escaped}'; Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'chrome*' -and $_.CommandLine -and $_.CommandLine.Contains($profile) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, stdio: "ignore" }); } catch {}
}

function writeStatus() {
  try { fsSync.writeFileSync(statusFile, JSON.stringify({ state, qr_required: lastQr, qr: qrText, pid: process.pid, updated_at: new Date().toISOString() }, null, 2)); } catch {}
}

function isOwnedWhatsAppProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue).CommandLine`],
        { windowsHide: true, encoding: "utf8", timeout: 3000 }
      );
      return /WhatsApp_MCP_New/i.test(out || "");
    } catch {
      return false;
    }
  }
  return true;
}

function acquireLock() {
  try {
    if (fsSync.existsSync(lockFile)) {
      let previousPid = 0;
      try {
        const previous = JSON.parse(fsSync.readFileSync(lockFile, "utf8"));
        previousPid = Number(previous?.pid) || 0;
      } catch {
        // Corrupt/truncated lock file from abrupt shutdown -> treat as stale.
        previousPid = 0;
      }
      const alive = isOwnedWhatsAppProcess(previousPid);
      let previousState = "";
      let fresh = false;
      try {
        const st = JSON.parse(fsSync.readFileSync(statusFile, "utf8"));
        previousState = st?.state || "";
        fresh = Date.now() - new Date(st?.updated_at).getTime() < 30000;
      } catch {}
      if (alive && fresh && previousState !== "stopped" && previousState !== "unlinked") return false;
      if (alive && (previousState === "stopped" || previousState === "unlinked")) {
        try { execFileSync("taskkill", ["/pid", String(previousPid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }); } catch {}
      }
      try { fsSync.unlinkSync(lockFile); } catch {}
    }
    fsSync.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));
    return true;
  } catch { return false; }
}

if (!acquireLock()) {
  process.stderr.write("[WhatsApp MCP] Another WhatsApp MCP process is already running.\n");
  process.exit(11);
}
writeStatus();
const statusHeartbeatTimer = setInterval(() => {
  if (state !== "stopped" && state !== "unlinked") writeStatus();
}, 10000);
if (typeof statusHeartbeatTimer.unref === "function") statusHeartbeatTimer.unref();
const cleanup = () => {
  clearInterval(statusHeartbeatTimer);
  try { fsSync.unlinkSync(lockFile); } catch {}
  writeStatus();
};
process.once("exit", cleanup);
process.once("SIGTERM", () => { cleanup(); process.exit(0); });
process.once("SIGINT", () => { cleanup(); process.exit(0); });

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function result(text, structuredContent) {
  return { content: [{ type: "text", text }], ...(structuredContent ? { structuredContent } : {}) };
}

function stopActivePolls() {
  for (const stop of activePollStoppers) {
    try { stop(); } catch {}
  }
  activePollStoppers = [];
}

async function startWhatsApp() {
  if (startInFlightPromise) return startInFlightPromise;
  const curBoot = (async () => {
  stopActivePolls();
  cleanupOwnedBrowser();
  if (relinkRequired) {
    try { await fs.rm(authSessionDir, { recursive: true, force: true }); } catch {}
    try { await fs.rm(path.join(appDir, ".wwebjs_auth"), { recursive: true, force: true }); } catch {}
    relinkRequired = false;
  }
  client = new Client({
    authStrategy: new LocalAuth({ dataPath: authSessionDir }),
    puppeteer: {
      timeout: 600000,
      protocolTimeout: 600000,
      args: [
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--js-flags=--max-old-space-size=4096"
      ]
    }
  });
  let readyPoll;
  let incomingPoll;
  let pollInFlight = false;
  let consecutivePollFailures = 0;
  let readyAnnounced = false;
  let readyAtEpochSec = 0;
  activePollStoppers.push(() => {
    clearInterval(readyPoll);
    clearInterval(incomingPoll);
  });

  const rememberSeenId = (key) => {
    if (!key) return;
    seenIncomingIds.add(key);
    if (seenIncomingIds.size > 500) {
      const oldest = seenIncomingIds.values().next().value;
      if (oldest) seenIncomingIds.delete(oldest);
    }
  };

  const emitIncomingMessage = async (msg, knownChat = null) => {
    try {
      if (state !== "ready" || !readyAtEpochSec) return;
      if (!msg || msg.fromMe || msg.from === "status@broadcast" || msg.id?.remote === "status@broadcast") return;
      if (msg.timestamp && Number(msg.timestamp) < readyAtEpochSec - 5) return;
      if (["revoked", "e2e_notification", "notification_template", "gp2", "ciphertext"].includes(String(msg.type || ""))) return;
      let targetMsg = msg;
      let bodyText = (await resolveMessageBodyText(targetMsg)) || (targetMsg.hasMedia ? `[${targetMsg.type || "media"}]` : "");
      if (!bodyText && (targetMsg.type === "rich_response" || targetMsg._data?.type === "rich_response")) {
        // Meta AI rich_response messages stream over ~1.5-2s; briefly wait & re-fetch before dropping.
        await new Promise((r) => setTimeout(r, 1800));
        if (targetMsg.id?._serialized && client) {
          const refreshed = await Promise.race([
            client.getMessageById(targetMsg.id._serialized),
            new Promise((r) => setTimeout(() => r(null), 1500))
          ]).catch(() => null);
          if (refreshed) targetMsg = refreshed;
        }
        bodyText = (await resolveMessageBodyText(targetMsg)) || extractMessageBodyText(targetMsg);
      }
      if (!bodyText) return;
      const msgKey = targetMsg.id?._serialized || `${targetMsg.from || targetMsg.id?.remote || ""}_${targetMsg.timestamp || 0}_${bodyText.slice(0, 40)}`;
      if (seenIncomingIds.has(msgKey)) return;
      rememberSeenId(msgKey);

      const c = knownChat || await Promise.race([targetMsg.getChat(), new Promise((r) => setTimeout(() => r(null), 1500))]).catch(() => null);
      const sender = await Promise.race([targetMsg.getContact(), new Promise((r) => setTimeout(() => r(null), 1500))]).catch(() => null);
      let voiceInfo = null;
      if (targetMsg.type === "ptt" || targetMsg.type === "audio" || /^audio\//i.test(String(targetMsg?._data?.mimetype || ""))) {
        try {
          voiceInfo = await saveWhatsAppMediaToTemp(targetMsg, "wa_in");
        } catch (voiceErr) {
          process.stderr.write(`[WhatsApp MCP] Voice download notice: ${voiceErr?.message || voiceErr}\n`);
        }
      }
      const payload = {
        chat_id: c?.id?._serialized || targetMsg.id?.remote || targetMsg.from,
        chat_name: c?.name || sender?.pushname || sender?.name || targetMsg.from,
        is_group: Boolean(c?.isGroup),
        sender: sender?.pushname || sender?.name || targetMsg.author || targetMsg.from,
        body: bodyText.slice(0, 800),
        message_id: targetMsg.id?._serialized || undefined,
        ...(voiceInfo ? { is_voice_note: true, voice_audio_path: voiceInfo.filePath, voice_mime_type: voiceInfo.mimeType } : {})
      };
      process.stderr.write(`__MEERA_WA_MSG__:${JSON.stringify(payload)}\n`);
    } catch (err) {
      process.stderr.write(`[WhatsApp MCP] Incoming message handler notice: ${err?.message || err}\n`);
    }
  };

  const handleUnreadChatEvent = async (chatObj) => {
    if (state !== "ready" || !client || client?.pupPage?.isClosed?.()) return;
    if (!chatObj || (chatObj.unreadCount || 0) <= 0 || chatObj?.id?._serialized === "status@broadcast") return;
    try {
      const limit = Math.min(Math.max(Number(chatObj.unreadCount) || 1, 1) + 1, 5);
      const msgs = await Promise.race([chatObj.fetchMessages({ limit }), new Promise((r) => setTimeout(() => r([]), 3500))]).catch(() => []);
      for (const m of (msgs || [])) {
        if (!m || m.fromMe) continue;
        if ((m.timestamp || 0) < readyAtEpochSec - 5) continue;
        await emitIncomingMessage(m, chatObj);
      }
    } catch (err) {
      process.stderr.write(`[WhatsApp MCP] Unread event handler notice: ${err?.message || err}\n`);
    }
  };

  const runIncomingFallbackScan = async () => {
    if (pollInFlight || state !== "ready" || !client || recoverPromise) return;
    if (!client.pupPage || client.pupPage.isClosed()) {
      void triggerRecover("WhatsApp browser tab closed during poll");
      return;
    }
    pollInFlight = true;
    try {
      const seenSample = Array.from(seenIncomingIds).slice(-300);
      const minTs = Math.max(0, (readyAtEpochSec || Math.floor(Date.now() / 1000)) - 5);
      const scan = await Promise.race([
        client.pupPage.evaluate((minEpochSec, seenArr) => {
          try {
            const cols = window.require("WAWebCollections");
            const sock = window.require("WAWebSocketModel")?.Socket;
            const sockState = sock?.state || "";
            const ChatCol = cols?.Chat;
            const MsgCol = cols?.Msg;
            if (!ChatCol || !MsgCol) return { ok: false, reason: "missing_collections", sockState, chatIds: [] };
            const seenSet = new Set(seenArr || []);
            const ignoredTypes = new Set(["revoked", "e2e_notification", "notification_template", "gp2", "ciphertext"]);
            const allChats = ChatCol.getModelsArray();
            const recentTop = [...allChats]
              .sort((a, b) => Number(b.t || 0) - Number(a.t || 0))
              .slice(0, 20);
            const checkSet = new Set(recentTop);
            for (const c of allChats) {
              if ((c.unreadCount || 0) > 0 && Number(c.t || 0) >= minEpochSec) checkSet.add(c);
            }
            const candidateChatIds = [];
            for (const c of checkSet) {
              const cid = c?.id?._serialized || c?.id?.$1 || "";
              if (!cid || cid === "status@broadcast") continue;
              const sliceCount = Math.min(Math.max(Number(c.unreadCount) || 1, 1) + 3, 6);
              const recentMsgs = c.msgs?.getModelsArray ? c.msgs.getModelsArray().slice(-sliceCount) : [];
              if (recentMsgs.length === 0 && c.lastReceivedKey) {
                const lkey = c.lastReceivedKey._serialized || c.lastReceivedKey.$1;
                const lm = lkey ? MsgCol.get(lkey) : null;
                if (lm) recentMsgs.push(lm);
              }
              if (recentMsgs.length === 0 && (c.unreadCount || 0) > 0 && Number(c.t || 0) >= minEpochSec) {
                candidateChatIds.push(cid);
                continue;
              }
              let hasNew = false;
              for (const m of recentMsgs) {
                const mid = m?.id?._serialized || m?.id?.$1 || "";
                const mtype = String(m?.type || "");
                const mt = Number(m?.t || 0);
                if (!m || m?.id?.fromMe || ignoredTypes.has(mtype)) continue;
                if (mt >= minEpochSec && mid && !seenSet.has(mid)) {
                  hasNew = true;
                  break;
                }
              }
              if (hasNew) candidateChatIds.push(cid);
            }
            return { ok: true, sockState, chatIds: candidateChatIds };
          } catch (e) {
            return { ok: false, reason: String(e?.message || e), sockState: "", chatIds: [] };
          }
        }, minTs, seenSample),
        new Promise((r) => setTimeout(() => r({ ok: false, reason: "eval_timeout", sockState: "", chatIds: [] }), 4500))
      ]);

      if (!scan || !scan.ok) {
        consecutivePollFailures++;
        if (consecutivePollFailures >= 3) {
          process.stderr.write(`[WhatsApp MCP] Fallback poll unhealthy (${scan?.reason || "unknown"}); recovering...\n`);
          consecutivePollFailures = 0;
          void triggerRecover(`poll unhealthy: ${scan?.reason || "timeout"}`);
        }
        return;
      }

      if (["CONFLICT", "UNPAIRED", "UNPAIRED_IDLE", "UNLAUNCHED", "SMB_TOS_BLOCK", "TOS_BLOCK"].includes(String(scan.sockState || ""))) {
        process.stderr.write(`[WhatsApp MCP] Socket state=${scan.sockState}; recovering...\n`);
        void triggerRecover(`socket state ${scan.sockState}`);
        return;
      }

      consecutivePollFailures = 0;
      for (const cid of (scan.chatIds || []).slice(0, 8)) {
        try {
          const chatObj = await Promise.race([
            client.getChatById(cid),
            new Promise((r) => setTimeout(() => r(null), 3000))
          ]).catch(() => null);
          if (!chatObj) continue;
          const msgs = await Promise.race([
            chatObj.fetchMessages({ limit: 5 }),
            new Promise((r) => setTimeout(() => r([]), 3500))
          ]).catch(() => []);
          for (const m of (msgs || [])) {
            if (!m || m.fromMe) continue;
            if ((m.timestamp || 0) < minTs) continue;
            await emitIncomingMessage(m, chatObj);
          }
        } catch (chatErr) {
          process.stderr.write(`[WhatsApp MCP] Fallback poll chat error (${cid}): ${chatErr?.message || chatErr}\n`);
        }
      }
    } catch (pollErr) {
      consecutivePollFailures++;
      if (consecutivePollFailures >= 3) {
        consecutivePollFailures = 0;
        void triggerRecover(pollErr?.message || "fallback poll failed");
      }
    } finally {
      pollInFlight = false;
    }
  };

  const onClientReady = (source = "ready_event") => {
    clearInterval(readyPoll);
    state = "ready";
    lastQr = false;
    qrText = "";
    writeStatus();
    if (readyAnnounced) return;
    readyAnnounced = true;
    readyAtEpochSec = Math.floor(Date.now() / 1000);
    process.stderr.write(`[WhatsApp MCP] Client ready via ${source} (readyAt=${readyAtEpochSec}).\n`);
    try {
      client.pupPage?.once?.("close", () => {
        if (state === "ready") void triggerRecover("WhatsApp browser tab closed");
      });
      client.pupPage?.once?.("crash", () => {
        if (state === "ready") void triggerRecover("WhatsApp browser tab crashed");
      });
    } catch {}
    clearInterval(incomingPoll);
    incomingPoll = setInterval(() => {
      void runIncomingFallbackScan();
    }, 3000);
    process.stderr.write("__MEERA_WA_READY__\n");
  };

  const beginReadyPoll = () => {
    clearInterval(readyPoll);
    const started = Date.now();
    let connectedSinceMs = 0;
    readyPoll = setInterval(async () => {
      try {
        const connectionState = await client.getState();
        if (connectionState === "CONNECTED") {
          if (!connectedSinceMs) connectedSinceMs = Date.now();
          const listenersReady = await client.pupPage?.evaluate?.(
            () => Boolean(window.WWebJS && typeof window.onAddMessageEvent === "function")
          ).catch(() => false);
          // Prefer client.on("ready"); only promote via poll once listeners are injected or after 10s grace.
          if (listenersReady || (Date.now() - connectedSinceMs >= 10000)) {
            onClientReady(listenersReady ? "poll_listeners_ready" : "poll_grace_timeout");
          }
        } else {
          connectedSinceMs = 0;
          if (Date.now() - started > 90000) {
            state = `authenticated_waiting_for_ready:${connectionState || "unknown"}`; writeStatus(); clearInterval(readyPoll);
            void triggerRecover("ready_timeout");
          }
        }
      } catch {}
    }, 2000);
  };
  client.on("qr", (qr) => {
    lastQr = true;
    state = "qr_required";
    writeStatus();
    qrcode.generate(qr, { small: true }, (code) => { qrText = code; writeStatus(); });
  });
  client.on("authenticated", () => { state = "authenticated"; writeStatus(); beginReadyPoll(); });
  client.on("ready", () => { onClientReady("ready_event"); });
  client.on("message", async (msg) => { await emitIncomingMessage(msg); });
  client.on("message_create", async (msg) => {
    if (msg && !msg.fromMe) await emitIncomingMessage(msg);
  });
  client.on("unread_count", async (chatObj) => {
    await handleUnreadChatEvent(chatObj);
  });
  client.on("message_reaction", async (reaction) => {
    try {
      if (!reaction || reaction?.id?.fromMe) return;
      const emoji = String(reaction.reaction || "").trim();
      if (!emoji) return;
      const chatId = reaction?.id?.remote || reaction?.msgId?.remote || "";
      if (!chatId || chatId === "status@broadcast") return;
      const c = await client.getChatById(chatId).catch(() => null);
      const sender = reaction.senderId ? await client.getContactById(reaction.senderId).catch(() => null) : null;
      const targetMsg = reaction?.msgId?._serialized ? await client.getMessageById(reaction.msgId._serialized).catch(() => null) : null;
      const payload = {
        chat_id: c?.id?._serialized || chatId,
        chat_name: c?.name || sender?.pushname || sender?.name || chatId,
        sender: sender?.pushname || sender?.name || reaction.senderId || chatId,
        reaction: emoji,
        target_body: String(targetMsg?.body || "").slice(0, 140)
      };
      process.stderr.write(`__MEERA_WA_REACTION__:${JSON.stringify(payload)}\n`);
    } catch {}
  });
  client.on("change_state", (nextState) => {
    process.stderr.write(`[WhatsApp MCP] Connection state changed: ${nextState}\n`);
    if (["CONFLICT", "UNPAIRED", "UNLAUNCHED", "TIMEOUT"].includes(String(nextState || ""))) {
      void triggerRecover(`change_state:${nextState}`);
    }
  });
  client.on("auth_failure", (message) => { state = `auth_failure: ${message}`; writeStatus(); });
  client.on("disconnected", (reason) => {
    process.stderr.write(`[WhatsApp MCP] Disconnected (${reason}); recovering...\n`);
    state = `disconnected: ${reason}`;
    writeStatus();
    if (!/LOGOUT/i.test(String(reason || ""))) {
      void triggerRecover(`disconnected:${reason}`);
    }
  });
  await client.initialize();
  })().finally(() => {
    if (startInFlightPromise === curBoot) startInFlightPromise = null;
  });
  startInFlightPromise = curBoot;
  return curBoot;
}

async function triggerRecover(reason = "browser tab disconnected") {
  if (recoverPromise) return recoverPromise;
  recoverPromise = (async () => {
    try {
      if (startInFlightPromise) {
        let settledInTime = false;
        try {
          await Promise.race([
            startInFlightPromise.then(() => { settledInTime = true; }),
            new Promise((r) => setTimeout(r, 4000))
          ]);
        } catch {
          settledInTime = true;
        }
        if (!settledInTime) {
          startInFlightPromise = null;
        }
      }
      process.stderr.write(`[WhatsApp MCP] Auto-recovering browser (${reason})...\n`);
      stopActivePolls();
      state = "reconnecting";
      writeStatus();
      try { await Promise.race([client?.destroy(), new Promise((r) => setTimeout(r, 4000))]); } catch {}
      cleanupOwnedBrowser();
      await startWhatsApp();
    } catch (err) {
      process.stderr.write(`[WhatsApp MCP] Auto-recovery failed: ${err?.message || err}\n`);
      state = `error: ${err?.message || String(err)}`;
      writeStatus();
    } finally {
      recoverPromise = null;
    }
  })();
  return recoverPromise;
}

async function callTool(name, args = {}) {
  try {
    if (TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
      const response = await executeWhatsAppTool(name, args, client, state, { triggerRecover, stopActivePolls });
      if (name === "whatsapp_delink") { state = "unlinked"; lastQr = true; writeStatus(); }
      return response;
    }
  } catch (toolErr) {
    if (/Target closed|detached Frame|Session closed|Execution context was destroyed|Protocol error.*(?:Target|Session)/i.test(toolErr?.message || String(toolErr || ""))) {
      void triggerRecover(toolErr?.message || String(toolErr));
      return result("WhatsApp browser tab disconnected and is automatically reconnecting now. Retry in 5-10 seconds.");
    }
    throw toolErr;
  }
  return result(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once("close", () => {
  cleanup();
  cleanupOwnedBrowser();
  process.exit(0);
});
rl.on("line", async (line) => {
  let requestId = null;
  let isToolsCall = false;
  try {
    const request = JSON.parse(line);
    requestId = request?.id ?? null;
    isToolsCall = request?.method === "tools/call";
    if (request.method === "initialize") {
      send({ jsonrpc: "2.0", id: requestId, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "meera-whatsapp", version: "1.0.0" } } });
    } else if (request.method === "tools/list") {
      send({ jsonrpc: "2.0", id: requestId, result: { tools: TOOL_DEFINITIONS } });
    } else if (isToolsCall) {
      send({ jsonrpc: "2.0", id: requestId, result: await callTool(request.params?.name, request.params?.arguments) });
    } else if (request.id !== undefined && request.method !== "notifications/initialized") {
      send({ jsonrpc: "2.0", id: requestId, result: {} });
    }
  } catch (error) {
    if (isToolsCall && requestId !== null) {
      send({ jsonrpc: "2.0", id: requestId, result: { content: [{ type: "text", text: error?.message || String(error) }], isError: true } });
    } else {
      send({ jsonrpc: "2.0", id: requestId, error: { code: -32603, message: error?.message || String(error) } });
    }
  }
});

startWhatsApp().catch(async (error) => {
  process.stderr.write(`[WhatsApp MCP] initialize failed: ${error.stack || error}\n`);
  try { await client?.destroy(); } catch {}
  state = `error: ${error.message}`;
  writeStatus();
});
