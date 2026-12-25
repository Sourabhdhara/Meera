import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
let mimeLookup = null;
try { mimeLookup = require("mime"); } catch {
  try { mimeLookup = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/mime")); } catch { }
}
let ffmpegBinary = null;
try { ffmpegBinary = require("ffmpeg-static"); } catch {
  try { ffmpegBinary = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/ffmpeg-static")); } catch { }
}

const FALLBACK_MIME = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".rar": "application/vnd.rar",
  ".7z": "application/x-7z-compressed",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime"
};

const detectMimeType = (filePath) => {
  try {
    const t = mimeLookup?.getType?.(filePath);
    if (t) return t;
  } catch { }
  return FALLBACK_MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
};

const isBrowserCrashError = (err) =>
  /Target closed|detached Frame|Session closed|Execution context was destroyed|Protocol error.*(?:Target|Session)/i.test(err?.message || String(err || ""));

const sendLargeFileChunked = async (client, targetId, resolvedPath, fileSize, caption, job, emitUploadEvent) => {
  const page = client?.pupPage;
  if (!page || page.isClosed?.()) {
    throw new Error("WhatsApp browser page is unavailable.");
  }
  const fileName = path.basename(resolvedPath);
  const mimeType = detectMimeType(resolvedPath);
  const uploadId = job.job_id;
  const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB raw -> ~2.67 MB base64 per small CDP call

  job.status = "uploading";
  job.stage = "streaming_to_browser";
  job.progress_pct = 0;
  emitUploadEvent(job);

  await page.evaluate((id) => {
    window.__meeraChunkBuffers = window.__meeraChunkBuffers || {};
    window.__meeraPrebuiltFiles = window.__meeraPrebuiltFiles || {};
    window.__meeraChunkBuffers[id] = [];
  }, uploadId);

  const fh = await fs.open(resolvedPath, "r");
  let offset = 0;
  try {
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    while (offset < fileSize) {
      const toRead = Math.min(CHUNK_SIZE, fileSize - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const chunkB64 = buf.subarray(0, bytesRead).toString("base64");
      await withTimeout(
        page.evaluate((id, b64) => {
          const bin = window.atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          window.__meeraChunkBuffers[id].push(bytes);
        }, uploadId, chunkB64),
        30000,
        "stream_chunk"
      );
      offset += bytesRead;
      job.bytes_transferred = offset;
      job.progress_pct = Math.min(90, Math.round((offset / Math.max(fileSize, 1)) * 90));
      job.stage = `streaming_to_browser (${job.progress_pct}%)`;
    }
  } catch (streamErr) {
    await withTimeout(
      page.evaluate((id) => {
        try { delete window.__meeraChunkBuffers?.[id]; } catch { }
        try { delete window.__meeraPrebuiltFiles?.[id]; } catch { }
      }, uploadId),
      5000,
      "stream_cleanup"
    ).catch(() => { });
    throw streamErr;
  } finally {
    await fh.close().catch(() => { });
  }

  job.stage = "sending_to_whatsapp_servers";
  job.progress_pct = 92;
  emitUploadEvent(job);

  const sendAsDoc = fileSize > 12 * 1024 * 1024 || mimeType === "application/pdf";
  await withTimeout(
    page.evaluate(async (chatId, id, fName, mType, cap, asDoc) => {
      try {
        const parts = window.__meeraChunkBuffers?.[id] || [];
        const fileObj = new File(parts, fName, { type: mType });
        if (window.__meeraChunkBuffers) delete window.__meeraChunkBuffers[id];
        window.__meeraPrebuiltFiles[id] = fileObj;

        if (!window.WWebJS.__meeraWrappedMediaToFile) {
          const origMediaInfoToFile = window.WWebJS.mediaInfoToFile;
          window.WWebJS.mediaInfoToFile = (mediaInfo) => {
            if (mediaInfo && mediaInfo.__meeraUploadId && window.__meeraPrebuiltFiles?.[mediaInfo.__meeraUploadId]) {
              const f = window.__meeraPrebuiltFiles[mediaInfo.__meeraUploadId];
              delete window.__meeraPrebuiltFiles[mediaInfo.__meeraUploadId];
              return f;
            }
            return origMediaInfoToFile(mediaInfo);
          };
          window.WWebJS.__meeraWrappedMediaToFile = true;
        }

        const targetChat = await window.WWebJS.getChat(chatId, { getAsModel: false });
        if (!targetChat) throw new Error(`Chat not found: ${chatId}`);
        await window.WWebJS.sendSeen(chatId).catch(() => { });
        await window.WWebJS.sendMessage(targetChat, "", {
          caption: cap || undefined,
          sendMediaAsDocument: !!asDoc,
          media: { __meeraUploadId: id, mimetype: mType, filename: fName }
        });
      } finally {
        if (window.__meeraChunkBuffers) delete window.__meeraChunkBuffers[id];
        if (window.__meeraPrebuiltFiles) delete window.__meeraPrebuiltFiles[id];
      }
    }, targetId, uploadId, fileName, mimeType, String(caption || ""), sendAsDoc),
    600000,
    "whatsapp_send_file_chunked"
  );
};

const empty = { type: "object", properties: {} };
const appDir = path.dirname(fileURLToPath(import.meta.url));
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const required = (properties, keys) => ({ type: "object", properties, required: keys });

export const TOOL_DEFINITIONS = [
  ["whatsapp_status", "Get WhatsApp connection status.", empty],
  ["whatsapp_link_status", "Check whether WhatsApp is linked and ready.", empty],
  ["whatsapp_delink", "Log out and remove the saved WhatsApp session.", empty],
  ["whatsapp_list_chats", "List WhatsApp chats.", empty],
  ["whatsapp_get_chat_messages", "Get messages from a WhatsApp chat (including older server-synced history). Pass limit up to 1000 or fetch_all: true for full history; returns message id for reacting/editing/deleting.", required({ chat_id: { type: "string" }, limit: { type: "integer" }, fetch_all: { type: "boolean" } }, ["chat_id"])],
  ["whatsapp_search_contacts", "Search WhatsApp contacts by name or number.", required({ query: { type: "string" } }, ["query"])],
  ["whatsapp_get_contact", "Get contact details.", required({ contact_id: { type: "string" } }, ["contact_id"])],
  ["whatsapp_send_message", "Send a WhatsApp text message.", required({ chat_id: { type: "string" }, message: { type: "string" } }, ["chat_id", "message"])],
  ["whatsapp_send_voice_note", "Send a WhatsApp voice note (green-mic PTT with waveform) spoken in Meera's voice. Pass chat_id and text (or audio_path).", required({ chat_id: { type: "string" }, text: { type: "string" }, audio_path: { type: "string" } }, ["chat_id"])],
  ["whatsapp_transcribe_voice", "Download and listen/transcribe a voice note (PTT) or audio message in a WhatsApp chat. Omit message_id to listen to the latest incoming voice note.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, from_me: { type: "boolean" } }, ["chat_id"])],
  ["whatsapp_send_file", "Send a local file to a WhatsApp chat. Large files upload asynchronously in the background and return status='uploading' with job_id.", required({ chat_id: { type: "string" }, file_path: { type: "string" }, caption: { type: "string" } }, ["chat_id", "file_path"])],
  ["whatsapp_download_media", "Download one or more existing photos/images from a WhatsApp chat (including previously generated Meta AI images in '13135550002@c.us') to local storage (defaults to ~/Pictures/MEERA_Images). Use THIS (NOT whatsapp_generate_image!) whenever re-downloading already generated/sent images. Pass count (1..5, default 1) for multiple recent images, and open_after_download: true ONLY if user asks to view the image.", { type: "object", properties: { chat_id: { type: "string" }, message_id: { type: "string" }, from_me: { type: "boolean" }, count: { type: "integer" }, save_dir: { type: "string" }, open_after_download: { type: "boolean" } } }],
  ["whatsapp_generate_image", "Generate a NEW AI image using Meta AI on WhatsApp, save it locally (to ~/Pictures/MEERA_Images), and optionally send/forward it to another WhatsApp chat_id or contact name. Only call ONCE per distinct image (do NOT use to re-download already generated images — use whatsapp_download_media instead). Set open_after_download: true ONLY if user asks to open/show the image itself (default false).", required({ prompt: { type: "string" }, send_to_chat_id: { type: "string" }, caption: { type: "string" }, save_dir: { type: "string" }, open_after_download: { type: "boolean" } }, ["prompt"])],
  ["whatsapp_upload_status", "Check real-time progress and status of active or recent WhatsApp file uploads (pass job_id, or omit to list recent uploads).", { type: "object", properties: { job_id: { type: "string" } } }],
  ["whatsapp_send_location", "Send a location pin.", required({ chat_id: { type: "string" }, latitude: { type: "number" }, longitude: { type: "number" }, description: { type: "string" } }, ["chat_id", "latitude", "longitude"])],
  ["whatsapp_mark_chat_read", "Mark a chat as read.", required({ chat_id: { type: "string" } }, ["chat_id"])],
  ["whatsapp_archive_chat", "Archive or unarchive a chat.", required({ chat_id: { type: "string" }, archive: { type: "boolean" } }, ["chat_id", "archive"])],
  ["whatsapp_mute_chat", "Mute or unmute a chat.", required({ chat_id: { type: "string" }, duration: { type: "string" } }, ["chat_id", "duration"])],
  ["whatsapp_get_unread_messages", "List chats with unread messages (pass include_read_unreplied=true to also include recent 24h read-but-unreplied 1-on-1 chats).", { type: "object", properties: { include_read_unreplied: { type: "boolean" }, lookback_hours: { type: "number" } } }],
  ["whatsapp_get_group_info", "Get group metadata and participants.", required({ group_id: { type: "string" } }, ["group_id"])],
  ["whatsapp_add_group_member", "Add a participant to a group.", required({ group_id: { type: "string" }, contact_id: { type: "string" } }, ["group_id", "contact_id"])],
  ["whatsapp_remove_group_member", "Remove a participant from a group.", required({ group_id: { type: "string" }, contact_id: { type: "string" } }, ["group_id", "contact_id"])],
  ["whatsapp_leave_group", "Leave a WhatsApp group.", required({ group_id: { type: "string" } }, ["group_id"])],
  ["whatsapp_create_group", "Create a new WhatsApp group with a title and participant numbers or contact IDs.", required({ title: { type: "string" }, participants: { type: "array", items: { type: "string" } } }, ["title", "participants"])],
  ["whatsapp_delete_message", "Delete one or many WhatsApp messages with full control over side ('me', 'them', or 'both'), mode (for_everyone=true vs for_everyone=false 'delete for me'), exact message_id/message_ids, count (up to 500) or all=true, time range (after_time / before_time e.g. '12:02 AM', '23:45', '30m ago'), and text anchors (since_text, until_text, target_text). Automatically chunks large deletes (80 per batch) and handles revoked placeholders cleanly when for_everyone=false.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, message_ids: { type: "array", items: { type: "string" } }, count: { type: "integer" }, all: { type: "boolean" }, side: { type: "string", enum: ["me", "them", "both"] }, from_me: { type: "boolean" }, for_everyone: { type: "boolean" }, after_time: { type: "string" }, before_time: { type: "string" }, since_text: { type: "string" }, until_text: { type: "string" }, target_text: { type: "string" } }, ["chat_id"])],
  ["whatsapp_clear_chat", "LOCAL CLEAR ONLY (Delete for Me): Clears chat messages only on this device (NEVER deletes for everyone!). Do NOT use this when user asks 'delete for everyone' — use whatsapp_delete_message(for_everyone=true, count=..., from_me=true) first instead.", required({ chat_id: { type: "string" } }, ["chat_id"])],
  ["whatsapp_delete_chat", "LOCAL DELETE ONLY (Delete for Me): Removes chat thread only from this device (NEVER deletes messages for everyone!).", required({ chat_id: { type: "string" } }, ["chat_id"])],
  ["whatsapp_edit_message", "Edit a previously sent WhatsApp message. Omit message_id to edit the latest sent message.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, new_text: { type: "string" } }, ["chat_id", "new_text"])],
  ["whatsapp_react_message", "React to a WhatsApp message with an emoji (empty string removes reaction). Defaults to the latest message from the other person (from_me: false); pass message_id, target_text, or from_me: true to target a specific message.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, target_text: { type: "string" }, from_me: { type: "boolean" }, emoji: { type: "string" } }, ["chat_id", "emoji"])],
  ["whatsapp_pin_chat", "Pin or unpin a WhatsApp chat.", required({ chat_id: { type: "string" }, pin: { type: "boolean" } }, ["chat_id"])],
  ["whatsapp_pin_message", "Pin or unpin a specific message inside a WhatsApp chat (omit message_id to target the latest message).", required({ chat_id: { type: "string" }, message_id: { type: "string" }, pin: { type: "boolean" }, duration_seconds: { type: "integer" } }, ["chat_id"])],
  ["whatsapp_set_group_subject", "Change the title/subject of a WhatsApp group.", required({ group_id: { type: "string" }, subject: { type: "string" } }, ["group_id", "subject"])],
  ["whatsapp_set_group_description", "Change the description of a WhatsApp group.", required({ group_id: { type: "string" }, description: { type: "string" } }, ["group_id", "description"])]
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));

const id = (value) => String(value || "").includes("@") ? String(value) : `${String(value || "").replace(/\D/g, "")}@c.us`;
const withTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    })
  ]);
};

const uploadJobs = new Map();

const emitUploadEvent = (job) => {
  try {
    const payload = {
      job_id: job.job_id,
      chat_id: job.chat_id,
      file_name: job.file_name,
      size_mb: job.size_mb,
      status: job.status,
      stage: job.stage,
      background: !!job.background,
      elapsed_seconds: Math.max(0, Math.round((Date.now() - job.started_at_ms) / 1000)),
      ...(job.error ? { error: job.error } : {})
    };
    process.stderr.write(`__MEERA_WA_UPLOAD__:${JSON.stringify(payload)}\n`);
  } catch { }
};

const formatUploadSnapshot = (job) => ({
  job_id: job.job_id,
  chat_id: job.chat_id,
  file_name: job.file_name,
  size_mb: job.size_mb,
  status: job.status,
  stage: job.stage,
  ...(typeof job.progress_pct === "number" ? { progress_pct: job.progress_pct } : {}),
  elapsed_seconds: Math.max(0, Math.round(((job.finished_at_ms || Date.now()) - job.started_at_ms) / 1000)),
  ...(job.error ? { error: job.error } : {})
});

const pruneUploadJobs = () => {
  while (uploadJobs.size > 25) {
    const oldestKey = uploadJobs.keys().next().value;
    if (!oldestKey) break;
    uploadJobs.delete(oldestKey);
  }
};

const RICH_SKIP_KEYS = new Set([
  "id", "_serialized", "$1", "from", "to", "author", "remote", "participant",
  "type", "subtype", "messageType", "botTargetId", "botMessageSecret", "invocationId",
  "url", "imageUrl", "thumbnail", "thumbnailUrl", "directPath", "mediaKey",
  "filehash", "encFilehash", "mimetype", "ts", "t", "ack", "senderKeyHash",
  "pluginType", "pluginProvider", "faviconUrl", "domain", "role", "status"
]);

function collectReadableRichStrings(node, out, seenNodes, depth = 0) {
  if (node == null || depth > 8 || out.length >= 40) return;
  if (typeof node === "string") {
    const s = node.replace(/\s+/g, " ").trim();
    if (
      s.length >= 2 &&
      !/@(?:c\.us|g\.us|lid|broadcast)\b/i.test(s) &&
      !/^https?:\/\/\S+$/i.test(s) &&
      !/^[A-Za-z0-9+/=_-]{28,}$/.test(s)
    ) {
      if (out[out.length - 1] !== s && !out.includes(s)) out.push(s);
    }
    return;
  }
  if (typeof node !== "object") return;
  if (seenNodes.has(node)) return;
  seenNodes.add(node);

  if (Array.isArray(node)) {
    for (const item of node) collectReadableRichStrings(item, out, seenNodes, depth + 1);
    return;
  }

  // Prioritize semantic text keys before recursing nested containers
  const priorityKeys = ["text", "markdownText", "content", "messageText", "body", "caption", "title", "description", "subtext", "formattedTitle"];
  for (const pk of priorityKeys) {
    if (pk in node) collectReadableRichStrings(node[pk], out, seenNodes, depth + 1);
  }
  for (const [k, v] of Object.entries(node)) {
    if (RICH_SKIP_KEYS.has(k) || priorityKeys.includes(k)) continue;
    if (v && (typeof v === "object" || Array.isArray(v))) {
      collectReadableRichStrings(v, out, seenNodes, depth + 1);
    }
  }
}

export function extractMessageBodyText(m) {
  if (!m) return "";
  const direct = String(
    m.body ||
    m._data?.body ||
    m._data?.caption ||
    m._data?.pollName ||
    m._data?.eventName ||
    m._data?.title ||
    m._data?.description ||
    ""
  ).trim();
  if (direct) return direct;

  const richRoots = [
    m._data?.richResponse,
    m._data?.unifiedResponseData,
    m._data?.submessages,
    m._data?.botResponse,
    m._data?.hydratedFourRowTemplate,
    m.richResponse
  ].filter(Boolean);

  if (richRoots.length > 0 || m.type === "rich_response" || m._data?.type === "rich_response") {
    const out = [];
    const seen = new Set();
    for (const r of richRoots) collectReadableRichStrings(r, out, seen, 0);
    if (out.length === 0 && m._data && typeof m._data === "object") {
      for (const [k, v] of Object.entries(m._data)) {
        if (RICH_SKIP_KEYS.has(k)) continue;
        if (v && typeof v === "object") collectReadableRichStrings(v, out, seen, 1);
      }
    }
    const joined = out.join("\n").trim();
    if (joined) return joined.slice(0, 2000);
  }
  return "";
}

export async function resolveMessageBodyText(m) {
  const syncText = extractMessageBodyText(m);
  if (syncText) return syncText;

  const msgId = m?.id?._serialized;
  const pupPage = m?.client?.pupPage;
  if (!msgId || !pupPage || pupPage.isClosed?.() || (m?.type !== "rich_response" && m?._data?.type !== "rich_response")) {
    return "";
  }

  try {
    const extracted = await withTimeout(
      pupPage.evaluate((idStr) => {
        const lines = [];
        const add = (val) => {
          if (typeof val !== "string") return;
          const s = val.replace(/\s+/g, " ").trim();
          if (s.length >= 2 && !/^https?:\/\/\S+$/i.test(s) && !/^[A-Za-z0-9+/=_-]{28,}$/.test(s) && !lines.includes(s)) {
            lines.push(s);
          }
        };
        try {
          const storeMsg = window.Store?.Msg?.get(idStr);
          if (storeMsg) {
            add(storeMsg.body);
            add(storeMsg.caption);
            const rr = storeMsg.richResponse || storeMsg.__x_richResponse || storeMsg.unifiedResponseData;
            const subs = rr?.submessages || storeMsg.submessages || storeMsg.__x_submessages;
            const walk = (node, d = 0) => {
              if (!node || d > 6 || lines.length >= 30) return;
              if (typeof node === "string") { add(node); return; }
              if (typeof node !== "object") return;
              if (Array.isArray(node)) { node.forEach((x) => walk(x, d + 1)); return; }
              for (const key of ["text", "markdownText", "content", "messageText", "body", "caption", "title", "description"]) {
                if (typeof node[key] === "string") add(node[key]);
              }
              for (const [k, v] of Object.entries(node)) {
                if (["id", "_serialized", "from", "to", "author", "url", "botMessageSecret"].includes(k)) continue;
                if (v && typeof v === "object") walk(v, d + 1);
              }
            };
            if (rr) walk(rr, 0);
            if (subs) walk(subs, 0);
          }
        } catch { }
        if (lines.length === 0) {
          try {
            const safeAttr = idStr.replace(/"/g, '\\"');
            const node = document.querySelector(`[data-id="${safeAttr}"]`);
            if (node) {
              const copyNodes = node.querySelectorAll(".selectable-text, [data-testid='selectable-text']");
              copyNodes.forEach((el) => add(el.innerText || el.textContent || ""));
              if (lines.length === 0) add(node.innerText || "");
            }
          } catch { }
        }
        return lines.join("\n").slice(0, 2000);
      }, msgId),
      900,
      "resolveRichMessageText"
    );
    return String(extracted || "").trim();
  } catch {
    return "";
  }
}

const serializeMessage = async (m) => {
  let reactions;
  if (m?.hasReaction && typeof m.getReactions === "function") {
    try {
      const rxList = await withTimeout(m.getReactions(), 1500, "getReactions");
      if (Array.isArray(rxList) && rxList.length > 0) {
        reactions = rxList.map((r) => r.aggregateEmoji || r.id).filter(Boolean);
      }
    } catch { }
  }
  const tsIso = m.timestamp ? new Date(m.timestamp * 1000).toISOString() : undefined;
  const tsLocal = m.timestamp ? new Date(m.timestamp * 1000).toLocaleString("en-IN", { hour12: true }) : undefined;
  const resolvedBody = (await resolveMessageBodyText(m)) || (m.hasMedia ? `[${m.type || "media"}]` : "");
  return {
    id: m.id?._serialized || undefined,
    chat_id: m.id?.remote || undefined,
    fromMe: !!m.fromMe,
    author: m.author || undefined,
    body: resolvedBody,
    type: m.type || "chat",
    ...(m.hasMedia ? { hasMedia: true } : {}),
    ...(reactions && reactions.length > 0 ? { reactions } : {}),
    timestamp: tsIso,
    ...(tsLocal ? { timestamp_local: tsLocal } : {})
  };
};

const isSystemPlaceholderMsg = (m) => ["e2e_notification", "notification_template", "gp2"].includes(String(m?.type || ""));
const isRealWhatsAppMsg = (m) => !isSystemPlaceholderMsg(m) && m?.type !== "revoked" && (Boolean(extractMessageBodyText(m)) || Boolean(m?.hasMedia));

export const parseFlexibleTimeToEpochSec = (raw, nowMs = Date.now()) => {
  if (raw === undefined || raw === null) return null;
  const clean = String(raw).trim();
  if (!clean) return null;
  if (/^\d{10,13}$/.test(clean)) {
    const n = Number(clean);
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  const nowSec = Math.floor(nowMs / 1000);
  const relMatch = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s*(?:ago)?$/i.exec(clean);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const scale = /^h/i.test(relMatch[2]) ? 3600 : 60;
    return Math.floor(nowSec - qty * scale);
  }
  const clockMatch = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/i.exec(clean);
  if (clockMatch) {
    const hRaw = Number(clockMatch[1]);
    const min = Number(clockMatch[2] || 0);
    const sec = Number(clockMatch[3] || 0);
    const ampm = clockMatch[4] ? clockMatch[4].toLowerCase() : "";
    if (min > 59 || sec > 59 || hRaw > 23) return null;
    const base = new Date(nowMs);
    const makeLocalTs = (hour24, dayOffset) => {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour24, min, sec, 0);
      return Math.floor(d.getTime() / 1000);
    };
    if (ampm) {
      if (hRaw < 1 || hRaw > 12) return null;
      const h24 = ampm === "am" ? (hRaw === 12 ? 0 : hRaw) : (hRaw === 12 ? 12 : hRaw + 12);
      const todayTs = makeLocalTs(h24, 0);
      return todayTs <= nowSec + 300 ? todayTs : makeLocalTs(h24, -1);
    }
    if (hRaw === 0 || hRaw > 12) {
      const todayTs = makeLocalTs(hRaw, 0);
      return todayTs <= nowSec + 300 ? todayTs : makeLocalTs(hRaw, -1);
    }
    // Ambiguous 1..12 without AM/PM (e.g. "12:02"): pick closest past occurrence <= now + 5m.
    const amH = hRaw === 12 ? 0 : hRaw;
    const pmH = hRaw === 12 ? 12 : hRaw + 12;
    const candidates = [makeLocalTs(amH, 0), makeLocalTs(amH, -1), makeLocalTs(pmH, 0), makeLocalTs(pmH, -1)]
      .filter((ts) => ts <= nowSec + 300);
    return candidates.length > 0 ? Math.max(...candidates) : makeLocalTs(amH, -1);
  }
  const parsed = Date.parse(clean);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
};

const mergeDedupeMsgs = (lists) => {
  const map = new Map();
  for (const list of lists) {
    for (const m of (list || [])) {
      const key = m?.id?._serialized || `${m?.timestamp || 0}_${m?.fromMe}_${m?.body || ""}`;
      if (!map.has(key)) map.set(key, m);
    }
  }
  return Array.from(map.values()).sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0));
};

const loadChatMessagesWithFallback = async (client, rawChatId, { limit = 50, fetchAll = false } = {}) => {
  const primaryChat = await chat(client, rawChatId);
  const fetchLimit = fetchAll ? 5000 : Math.min(Math.max(Number(limit) || 50, 1), 1000);
  const rpcTimeout = (fetchAll || fetchLimit > 100) ? 30000 : 12000;

  const fetchFromChat = async (c) => {
    let msgs = await withTimeout(c.fetchMessages({ limit: fetchLimit }), rpcTimeout, "fetchMessages");
    const realCount = msgs.filter(isRealWhatsAppMsg).length;
    if ((fetchAll || realCount < Math.min(fetchLimit, 10)) && typeof c.syncHistory === "function") {
      try {
        const synced = await withTimeout(c.syncHistory(), 4000, "syncHistory");
        if (synced) {
          for (let waitIdx = 0; waitIdx < 3; waitIdx++) {
            await new Promise((r) => setTimeout(r, 450));
            msgs = await withTimeout(c.fetchMessages({ limit: fetchLimit }), rpcTimeout, "fetchMessagesAfterSync");
            if (msgs.filter(isRealWhatsAppMsg).length > realCount) break;
          }
        }
      } catch { }
    }
    return msgs;
  };

  let primaryMsgs = await fetchFromChat(primaryChat);
  let activeChat = primaryChat;
  let allMsgs = primaryMsgs;

  const primaryReal = primaryMsgs.filter(isRealWhatsAppMsg);
  if (primaryReal.length === 0 || fetchAll) {
    const altIds = new Set();
    const primaryId = primaryChat?.id?._serialized;
    if (typeof client.getContactLidAndPhone === "function" && primaryId) {
      try {
        const mappings = await withTimeout(client.getContactLidAndPhone([primaryId]), 4000, "getContactLidAndPhone");
        const info = Array.isArray(mappings) ? mappings[0] : null;
        if (info?.lid && info.lid !== primaryId) altIds.add(info.lid);
        if (info?.pn && info.pn !== primaryId) altIds.add(info.pn.includes("@") ? info.pn : `${String(info.pn).replace(/\D/g, "")}@c.us`);
      } catch { }
    }
    if (primaryReal.length === 0) {
      try {
        const primaryName = String(primaryChat?.name || "").trim().toLowerCase();
        const primaryDigits = String(primaryChat?.id?.user || "").replace(/\D/g, "");
        const allChats = await withTimeout(client.getChats(), 6000, "getChatsForFallback");
        for (const ch of allChats) {
          const cid = ch?.id?._serialized;
          if (!cid || cid === primaryId) continue;
          const chName = String(ch?.name || "").trim().toLowerCase();
          const chDigits = String(ch?.id?.user || "").replace(/\D/g, "");
          const sameName = primaryName && primaryName.length >= 3 && chName === primaryName;
          const sameDigits = primaryDigits.length >= 8 && chDigits.length >= 8 && (chDigits.endsWith(primaryDigits.slice(-10)) || primaryDigits.endsWith(chDigits.slice(-10)));
          if (sameName || sameDigits) altIds.add(cid);
        }
      } catch { }
    }
    for (const altId of altIds) {
      try {
        const altChat = await withTimeout(client.getChatById(altId), 5000, `getChatById(${altId})`);
        const altMsgs = await fetchFromChat(altChat);
        if (altMsgs.length > 0) {
          allMsgs = mergeDedupeMsgs([allMsgs, altMsgs]);
          if (allMsgs.filter(isRealWhatsAppMsg).length > primaryReal.length && altMsgs.filter(isRealWhatsAppMsg).length > 0) {
            activeChat = altChat;
          }
        }
      } catch { }
    }
  }

  return { primaryChat, activeChat, msgs: allMsgs };
};

const chat = async (client, value) => {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("chat_id is required.");
  if (raw.includes("@")) {
    return await withTimeout(client.getChatById(raw), 6000, `getChatById(${raw})`);
  }
  const digits = raw.replace(/\D/g, "");
  const lower = raw.toLowerCase();
  const chats = await withTimeout(client.getChats(), 6000, "getChats");
  const matched = chats.find((c) => {
    const serialized = String(c?.id?._serialized || "");
    const userDigits = String(c?.id?.user || "").replace(/\D/g, "");
    const name = String(c?.name || "").toLowerCase();
    if (digits.length >= 6 && (userDigits === digits || userDigits.endsWith(digits) || digits.endsWith(userDigits))) {
      return true;
    }
    return name === lower || (lower.length >= 3 && name.includes(lower));
  });
  if (matched) return matched;
  if (digits.length >= 11) {
    return await withTimeout(client.getChatById(`${digits}@c.us`), 6000, `getChatById(${digits}@c.us)`);
  }
  throw new Error(`Chat not found for "${raw}". Use whatsapp_list_chats or whatsapp_search_contacts to get the exact chat_id.`);
};

const WA_VOICE_TMP_DIR = path.join(os.tmpdir(), "meera-wa-voice");
const WA_IMAGES_DEFAULT_DIR = path.join(os.homedir(), "Pictures", "MEERA_Images");

export const extFromMediaMime = (mime) => {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  if (base === "image/jpeg" || base === "image/jpg") return ".jpg";
  if (base === "image/png") return ".png";
  if (base === "image/webp") return ".webp";
  if (base === "image/gif") return ".gif";
  if (base === "audio/ogg" || base === "application/ogg") return ".ogg";
  if (base === "audio/mpeg" || base === "audio/mp3") return ".mp3";
  if (base === "audio/mp4" || base === "audio/aac" || base === "audio/m4a") return ".m4a";
  if (base === "audio/wav" || base === "audio/x-wav" || base === "audio/wave") return ".wav";
  if (base === "audio/webm" || base === "video/webm") return ".webm";
  if (base === "video/mp4") return ".mp4";
  if (base === "application/pdf") return ".pdf";
  return ".bin";
};

const pruneVoiceTmpDir = async () => {
  try {
    const entries = await fs.readdir(WA_VOICE_TMP_DIR);
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const entry of entries) {
      const p = path.join(WA_VOICE_TMP_DIR, entry);
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs < cutoff) await fs.unlink(p);
      } catch { }
    }
  } catch { }
};

export const sniffMimeFromBuffer = (buf) => {
  if (!buf || buf.length < 12) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  return "";
};

export const normalizeExtractedMedia = (media) => {
  if (!media?.data) return null;
  const buf = Buffer.from(media.data, "base64");
  const rawMime = String(media.mimetype || "").split(";")[0].trim().toLowerCase();
  const isGeneric = !rawMime || rawMime === "application/octet-stream" || rawMime === "binary/octet-stream";
  const sniffed = sniffMimeFromBuffer(buf);
  const mimetype = (isGeneric && sniffed) ? sniffed : (media.mimetype || sniffed || "application/octet-stream");
  return { ...media, mimetype, buf };
};

const expandUserDir = (dirPath) => {
  let raw = String(dirPath || "").trim();
  if (!raw) return WA_IMAGES_DEFAULT_DIR;
  if (raw.includes("%")) {
    raw = raw.replace(/%([^%]+)%/g, (_, name) => process.env[name] || "");
  }
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    raw = path.join(os.homedir(), raw.slice(1));
  }
  return path.resolve(raw);
};

export async function saveMediaPayloadToFile(media, { targetDir = WA_IMAGES_DEFAULT_DIR, prefix = "wa_media", pruneTemp = false } = {}) {
  const norm = normalizeExtractedMedia(media);
  if (!norm) return null;
  const resolvedDir = expandUserDir(targetDir);
  await fs.mkdir(resolvedDir, { recursive: true });
  if (pruneTemp) void pruneVoiceTmpDir();
  const mimeType = String(norm.mimetype || "application/octet-stream");
  const ext = extFromMediaMime(mimeType) === ".bin" && /^audio\//i.test(mimeType) ? ".ogg" : extFromMediaMime(mimeType);
  const filePath = path.join(resolvedDir, `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);
  await fs.writeFile(filePath, norm.buf);
  return { filePath, mimeType };
}

export async function saveWhatsAppMediaToTemp(msg, prefix = "wa_voice") {
  if (!msg?.hasMedia || typeof msg.downloadMedia !== "function") return null;
  let media = await withTimeout(msg.downloadMedia(), 15000, "downloadMedia").catch(() => null);
  if (!media?.data) {
    await new Promise((r) => setTimeout(r, 900));
    media = await withTimeout(msg.downloadMedia(), 15000, "downloadMediaRetry").catch(() => null);
  }
  if (!media?.data) return null;
  return await saveMediaPayloadToFile(media, {
    targetDir: WA_VOICE_TMP_DIR,
    prefix,
    pruneTemp: true
  });
}

export async function ensureChatOpenInPupPage(client, chatId, chatTitleHint = "Meta AI") {
  const pupPage = client?.pupPage;
  if (!pupPage || pupPage.isClosed?.() || !chatId) return false;
  try {
    let opened = false;
    if (typeof client?.interface?.openChatWindow === "function") {
      opened = await withTimeout(
        client.interface.openChatWindow(chatId).then(() => true).catch(() => false),
        4000,
        "interfaceOpenChatWindow"
      ).catch(() => false);
    }
    const checkOrOpen = await withTimeout(
      pupPage.evaluate(async (cid, titleHint) => {
        try {
          if (document.querySelector("#main")) {
            const hdr = document.querySelector("#main header")?.innerText || "";
            if (!titleHint || hdr.toLowerCase().includes(titleHint.toLowerCase())) return { ok: true, method: "already_open" };
          }
          const cols = window.require?.("WAWebCollections");
          const cmd = window.require?.("WAWebCmd")?.Cmd;
          let chatObj = cols?.Chat?.get?.(cid) || (typeof cols?.Chat?.find === "function" ? await cols.Chat.find(cid).catch(() => null) : null);
          if (!chatObj && typeof window?.WWebJS?.getChat === "function") {
            chatObj = await window.WWebJS.getChat(cid, { getAsModel: false }).catch(() => null);
          }
          if (chatObj && cmd) {
            for (const fn of ["openChatBottom", "openChatFromUnread", "openChatAt"]) {
              if (typeof cmd[fn] === "function") {
                try {
                  if (fn === "openChatFromUnread") await cmd[fn](chatObj);
                  else await cmd[fn]({ chat: chatObj });
                  if (document.querySelector("#main")) return { ok: true, method: `Cmd.${fn}` };
                } catch { }
              }
            }
          }
          // DOM sidebar fallback: click the matching chat title row in WhatsApp Web sidebar
          const want = String(titleHint || "").trim().toLowerCase();
          if (want) {
            const spans = Array.from(document.querySelectorAll('#pane-side span[title], span[dir="auto"][title]'));
            const matchSpan = spans.find((sp) => String(sp.getAttribute("title") || "").trim().toLowerCase().includes(want));
            if (matchSpan) {
              const row = matchSpan.closest('[role="listitem"], [role="row"], [data-testid="cell-frame-container"]') || matchSpan;
              row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
              row.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
              row.click();
              return { ok: true, method: "dom_sidebar_click" };
            }
          }
          return { ok: Boolean(document.querySelector("#main")), method: "none", hasCmd: Boolean(cmd), hasChatObj: Boolean(chatObj) };
        } catch (e) {
          return { ok: false, method: "error", err: String(e?.message || e) };
        }
      }, chatId, chatTitleHint),
      5000,
      "openChatInPupPage"
    ).catch(() => ({ ok: false }));

    opened = Boolean(opened || checkOrOpen?.ok);
    if (opened) {
      await new Promise((r) => setTimeout(r, 1400));
    }
    return { opened, method: checkOrOpen?.method || (opened ? "interface" : "none"), info: checkOrOpen };
  } catch {
    return { opened: false, method: "exception" };
  }
}

/**
 * Extracts image/media bytes from a WhatsApp message (standard downloadMedia first,
 * then Store.Msg / submessages resolveMediaBlob, then opening chat + DOM <img> / screenshot fallback).
 */
export async function extractMessageImageMedia(client, msg, chatIdHint = "", diagOut = null, opts = {}) {
  const strictTargetOnly = Boolean(opts?.strictTargetOnly);
  if (!msg) return null;
  if (diagOut) {
    diagOut.msgId = msg?.id?._serialized || "";
    diagOut.type = msg?.type || "unknown";
    diagOut.hasMedia = Boolean(msg?.hasMedia);
  }
  if (msg.hasMedia && typeof msg.downloadMedia === "function") {
    let media = await withTimeout(msg.downloadMedia(), 15000, "downloadImageMedia").catch(() => null);
    if (!media?.data && msg.id?._serialized && typeof client?.getMessageById === "function") {
      const refreshed = await withTimeout(client.getMessageById(msg.id._serialized), 4000, "refreshImageMsg").catch(() => null);
      if (refreshed?.hasMedia && typeof refreshed.downloadMedia === "function") {
        media = await withTimeout(refreshed.downloadMedia(), 15000, "downloadImageMediaRetry").catch(() => null);
      }
    }
    if (media?.data) {
      return { data: media.data, mimetype: String(media.mimetype || "image/jpeg"), source: "downloadMedia" };
    }
  }
  const msgId = msg?.id?._serialized;
  const rawShortId = msg?.id?.id || (msgId ? String(msgId).split("_").pop() : "");
  const effectiveChatId = chatIdHint || msg?.id?.remote || msg?.from || "";
  const pupPage = client?.pupPage;
  if (!msgId || !pupPage || pupPage.isClosed?.()) return null;

  // Path 2: Inspect Store.Msg directly (submessages / mediaData / resolveMediaBlob even when msg.hasMedia=false)
  let storeDirectUrl = "";
  let candidateIds = [msgId];
  try {
    const storeRes = await withTimeout(
      pupPage.evaluate(async (idStr, strictMode) => {
        const subIds = [];
        const urls = [];
        let storeFound = false;
        let msgKeys = [];
        let richSample = null;
        try {
          const cols = window.require?.("WAWebCollections");
          const msgModel = cols?.Msg?.get(idStr) || (await cols?.Msg?.getMessagesById?.([idStr]).catch(() => null))?.messages?.[0];
          if (msgModel) {
            storeFound = true;
            msgKeys = Object.keys(msgModel).slice(0, 40);
            const seenObjs = new Set();
            const encCandidates = [];
            const walk = (node, depth = 0) => {
              if (!node || depth > 8) return;
              if (typeof node === "string") {
                if (/^(?:blob:|data:image\/|https?:\/\/)/i.test(node) && !urls.includes(node)) urls.push(node);
                return;
              }
              if (typeof node !== "object" || seenObjs.has(node)) return;
              seenObjs.add(node);
              if (typeof node.getModelsArray === "function") {
                for (const item of node.getModelsArray()) walk(item, depth + 1);
                return;
              }
              if (Array.isArray(node.models)) {
                for (const item of node.models) walk(item, depth + 1);
              }
              if (Array.isArray(node._models)) {
                for (const item of node._models) walk(item, depth + 1);
              }
              if (Array.isArray(node)) {
                for (const item of node) walk(item, depth + 1);
                return;
              }
              if (node?.directPath || node?.mediaKey) {
                encCandidates.push({
                  keys: Object.keys(node).slice(0, 20),
                  mimetype: node.mimetype || node.mimeType,
                  directPath: node.directPath ? String(node.directPath).slice(0, 80) : undefined
                });
              }
              if (node?.id?._serialized && !subIds.includes(node.id._serialized)) {
                subIds.push(node.id._serialized);
              }
              if (typeof node?.serialized === "string" && node.serialized.includes("@") && !subIds.includes(node.serialized)) {
                subIds.push(node.serialized);
              }
              for (const k of ["url", "imageUrl", "mediaUrl", "src", "href", "thumbnailUrl", "previewUrl", "highResUrl", "staticUrl"]) {
                const v = node[k];
                if (typeof v === "string" && /^(?:blob:|data:image\/|https?:\/\/)/i.test(v) && !urls.includes(v)) {
                  urls.push(v);
                }
              }
              for (const k of [
                ...Object.keys(node),
                ...Object.getOwnPropertyNames(Object.getPrototypeOf(node) || {}).filter((pk) => pk !== "constructor" && typeof node[pk] !== "function")
              ]) {
                if (["chat", "senderObj", "quotedMsg", "botMessageSecret", "__proto__"].includes(k)) continue;
                try {
                  const v = node[k];
                  if (v && (typeof v === "object" || typeof v === "string")) walk(v, depth + 1);
                } catch { }
              }
            };
            walk(msgModel.submessages, 0);
            walk(msgModel.__x_submessages, 0);
            walk(msgModel.richResponse, 0);
            walk(msgModel.__x_richResponse, 0);
            walk(msgModel.unifiedResponseData, 0);
            walk(msgModel.botResponse, 0);

            const rrRaw = msgModel.richResponse || msgModel.__x_richResponse || msgModel.unifiedResponseData;
            const rawFrags = rrRaw?.fragments
              ? (typeof rrRaw.fragments.getModelsArray === "function" ? rrRaw.fragments.getModelsArray() : (Array.isArray(rrRaw.fragments) ? rrRaw.fragments : rrRaw.fragments?.models || rrRaw.fragments?._models || []))
              : [];
            const fragsDump = (Array.isArray(rawFrags) ? rawFrags : []).slice(0, 5).map((fg) => {
              const protoKeys = fg && typeof fg === "object"
                ? Object.getOwnPropertyNames(Object.getPrototypeOf(fg) || {}).filter((k) => k !== "constructor" && typeof fg[k] !== "function")
                : [];
              const ownKeys = fg && typeof fg === "object" ? Object.keys(fg) : [];
              const allKeys = Array.from(new Set([...ownKeys, ...protoKeys])).slice(0, 20);
              let serialized = null;
              try { if (typeof fg?.serialize === "function") serialized = fg.serialize(); } catch { }
              try { if (!serialized && typeof fg?.toJSON === "function") serialized = fg.toJSON(); } catch { }
              const previewObj = serialized && typeof serialized === "object" ? serialized : {};
              return { keys: allKeys, type: fg?.type || previewObj?.type, sample: JSON.stringify(previewObj).slice(0, 220) };
            });
            richSample = {
              richKeys: rrRaw && typeof rrRaw === "object" ? Object.keys(rrRaw).slice(0, 15) : [],
              fragsCount: Array.isArray(rawFrags) ? rawFrags.length : 0,
              fragsDump,
              encCount: encCandidates.length,
              encSample: encCandidates.slice(0, 2),
              hasMediaData: Boolean(msgModel.mediaData),
              mediaKeys: msgModel.mediaData && typeof msgModel.mediaData === "object" ? Object.keys(msgModel.mediaData).slice(0, 12) : []
            };

            const remoteKey = msgModel?.id?.remote?._serialized || "";
            const baseTs = Number(msgModel?.t || 0);
            const nearbyIds = [];
            if (!strictMode && remoteKey && baseTs && typeof cols?.Msg?.getModelsArray === "function") {
              for (const m2 of cols.Msg.getModelsArray()) {
                if ((m2?.id?.remote?._serialized || "") === remoteKey && Math.abs(Number(m2?.t || 0) - baseTs) <= 25 && m2?.mediaData) {
                  if (m2?.id?._serialized && !nearbyIds.includes(m2.id._serialized)) nearbyIds.push(m2.id._serialized);
                }
              }
            }

            if (typeof window.WWebJS?.resolveMediaBlob === "function" && typeof window.WWebJS?.arrayBufferToBase64Async === "function") {
              for (const tryId of [idStr, ...subIds, ...nearbyIds]) {
                const subM = cols?.Msg?.get(tryId);
                if (subM?.mediaData) {
                  const resolved = await window.WWebJS.resolveMediaBlob(tryId).catch(() => null);
                  if (resolved?.blob) {
                    const b64 = await window.WWebJS.arrayBufferToBase64Async(await resolved.blob.arrayBuffer());
                    if (b64) {
                      return { mimetype: resolved.mimetype || "image/jpeg", data: b64, source: "store_submsg_blob", subIds, urls, storeFound };
                    }
                  }
                }
              }
            }
          }
        } catch { }
        return { subIds, urls, storeFound, msgKeys, richSample };
      }, msgId, strictTargetOnly),
      8000,
      "extractStoreSubmsgMedia"
    ).catch(() => null);
    if (diagOut && storeRes) {
      diagOut.storeFound = Boolean(storeRes.storeFound);
      diagOut.subIdsCount = Array.isArray(storeRes.subIds) ? storeRes.subIds.length : 0;
      diagOut.urlsCount = Array.isArray(storeRes.urls) ? storeRes.urls.length : 0;
      diagOut.richSample = storeRes.richSample || undefined;
    }
    if (storeRes?.data) return storeRes;
    if (Array.isArray(storeRes?.subIds) && storeRes.subIds.length > 0) {
      candidateIds = Array.from(new Set([msgId, ...storeRes.subIds]));
    }
    if (Array.isArray(storeRes?.urls) && storeRes.urls.length > 0) {
      storeDirectUrl = storeRes.urls.find((u) => /mmg\.whatsapp|scontent|cdninstagram|fbcdn|data:image/i.test(u)) || storeRes.urls[0];
    }
  } catch { }

  // Path 3: Ensure chat is actually open in WhatsApp Web DOM so lazy/rich_response <img> bubbles render
  const titleHint = effectiveChatId === META_AI_DEFAULT_CHAT_ID ? "Meta AI" : "";
  const openRes = effectiveChatId ? await ensureChatOpenInPupPage(client, effectiveChatId, titleHint) : { opened: false, method: "no_chat" };
  if (diagOut) {
    diagOut.openOk = Boolean(openRes?.opened);
    diagOut.openMethod = openRes?.method || "";
    diagOut.openInfo = openRes?.info || undefined;
  }

  try {
    const domRes = await withTimeout(
      pupPage.evaluate(async (idList, shortId, strictMode) => {
        const waitForImgReady = (im) => new Promise((resolve) => {
          if (im.complete && im.naturalWidth > 0) { resolve(true); return; }
          let settled = false;
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            im.removeEventListener("load", onLoad);
            resolve(ok);
          };
          const onLoad = () => finish(true);
          im.addEventListener("load", onLoad);
          setTimeout(() => finish(im.complete && im.naturalWidth > 0), 2500);
        });

        const findRoot = () => {
          let found = null;
          for (const idStr of idList) {
            const safeAttr = String(idStr).replace(/"/g, '\\"');
            found = document.querySelector(`[data-id="${safeAttr}"]`);
            if (found) break;
          }
          if (!found && shortId) {
            const safeShort = String(shortId).replace(/"/g, '\\"');
            found = document.querySelector(`[data-id*="${safeShort}"]`);
          }
          return found;
        };

        let root = findRoot();
        if (!root) {
          const msgScroller = document.querySelector('#main [data-testid="conversation-panel-messages"], #main .copyable-area');
          if (msgScroller && typeof msgScroller.scrollTop === "number") {
            msgScroller.scrollTop = msgScroller.scrollHeight;
            await new Promise((r) => setTimeout(r, 250));
            root = findRoot();
          }
        }
        if (root && typeof root.scrollIntoView === "function") {
          root.scrollIntoView({ block: "center" });
        }

        const collectImgs = (scope) => Array.from((scope || document).querySelectorAll("img"));
        let candidateImgs = root ? collectImgs(root) : [];
        if (candidateImgs.length === 0 && !strictMode) {
          const mainPane = document.querySelector("#main");
          if (mainPane) {
            const incomingMsgs = Array.from(mainPane.querySelectorAll('[data-id^="false_"]'));
            const tail = incomingMsgs.slice(-6).reverse();
            for (const node of tail) {
              const found = collectImgs(node);
              if (found.some((im) => !/pps\.whatsapp\.net/i.test(im.src || "") && (im.naturalWidth >= 80 || !im.complete))) {
                candidateImgs = found;
                root = node;
                break;
              }
            }
            if (candidateImgs.length === 0) {
              candidateImgs = collectImgs(mainPane);
            }
          }
        }
        for (const im of candidateImgs) {
          await waitForImgReady(im);
        }
        const imgs = candidateImgs
          .filter((im) => {
            const src = im.currentSrc || im.src || "";
            if (/^data:image\/gif;base64,R0lGOD/i.test(src) || /pps\.whatsapp\.net/i.test(src)) return false;
            const rect = im.getBoundingClientRect?.() || { width: 0, height: 0 };
            return (im.naturalWidth >= 80 && im.naturalHeight >= 80) || (rect.width >= 96 && rect.height >= 96);
          })
          .sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));

        if (imgs.length === 0 && root) {
          const bgEl = Array.from(root.querySelectorAll("*")).find((el) => {
            const bg = getComputedStyle(el).backgroundImage || "";
            return /url\(["']?(?:blob:|data:image\/|https?:\/\/)/i.test(bg);
          });
          if (bgEl) {
            const bg = getComputedStyle(bgEl).backgroundImage || "";
            const m = /url\(["']?([^"')]+)["']?\)/i.exec(bg);
            if (m?.[1]) {
              bgEl.setAttribute("data-meera-extract-img", "1");
              return { needsScreenshot: true, directUrl: m[1], mimetype: "image/png", domImgsCount: 0, rootFound: true };
            }
          }
        }

        const targetImg = imgs[0];
        if (!targetImg) {
          if (root) {
            const cvs = Array.from(root.querySelectorAll("canvas"))
              .filter((c) => c.width >= 80 && c.height >= 80)
              .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
            if (cvs) {
              try {
                const pngUrl = cvs.toDataURL("image/png");
                const match = /^data:([^;]+);base64,(.+)$/.exec(pngUrl);
                if (match) return { mimetype: "image/png", data: match[2], source: "dom_canvas_element" };
              } catch { }
            }
          }
          const mainPane = document.querySelector("#main");
          const activeHeader = document.querySelector("#main header")?.innerText?.replace(/\s+/g, " ")?.slice(0, 40) || "";
          const mainImgMeta = mainPane
            ? Array.from(mainPane.querySelectorAll("img")).slice(-6).map((im) => ({
              w: im.naturalWidth,
              h: im.naturalHeight,
              src: String(im.currentSrc || im.src || "").slice(0, 50)
            }))
            : [];
          const tailDataIds = mainPane
            ? Array.from(mainPane.querySelectorAll("[data-id]")).slice(-4).map((n) => n.getAttribute("data-id"))
            : [];
          return {
            domImgsCount: candidateImgs.length,
            rootFound: Boolean(root),
            mainExists: Boolean(mainPane),
            activeHeader,
            mainImgMeta,
            tailDataIds
          };
        }

        targetImg.setAttribute("data-meera-extract-img", "1");
        const src = targetImg.currentSrc || targetImg.src || "";
        if (!src) return { needsScreenshot: true, mimetype: "image/png", domImgsCount: imgs.length, rootFound: Boolean(root) };
        if (src.startsWith("data:image/")) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(src);
          if (match) return { mimetype: match[1], data: match[2], source: "dom_data_url" };
        }
        // Prefer crisp native-resolution PNG via canvas first when possible (works universally on Windows Photos & WhatsApp photo sends)
        try {
          if (targetImg.naturalWidth >= 80 && targetImg.naturalHeight >= 80) {
            const canvas = document.createElement("canvas");
            canvas.width = targetImg.naturalWidth;
            canvas.height = targetImg.naturalHeight;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.drawImage(targetImg, 0, 0);
              const pngUrl = canvas.toDataURL("image/png");
              const match = /^data:([^;]+);base64,(.+)$/.exec(pngUrl);
              if (match) return { mimetype: "image/png", data: match[2], source: "dom_canvas" };
            }
          }
        } catch { }
        try {
          const resp = await fetch(src);
          const blob = await resp.blob();
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(new Error("read failed"));
            reader.readAsDataURL(blob);
          });
          const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
          if (match) return { mimetype: match[1] || "image/png", data: match[2], source: "dom_fetch" };
        } catch { }
        return { needsScreenshot: true, directUrl: src, mimetype: "image/png", domImgsCount: imgs.length, rootFound: Boolean(root) };
      }, candidateIds, rawShortId, strictTargetOnly),
      9000,
      "extractDomImageMedia"
    ).catch(() => null);

    if (diagOut && domRes && !domRes.data) {
      diagOut.rootFound = domRes.rootFound;
      diagOut.mainExists = domRes.mainExists;
      diagOut.domImgsCount = domRes.domImgsCount;
      diagOut.activeHeader = domRes.activeHeader;
      diagOut.mainImgMeta = domRes.mainImgMeta;
      diagOut.tailDataIds = domRes.tailDataIds;
      diagOut.needsScreenshot = Boolean(domRes.needsScreenshot);
    }

    if (domRes?.data) {
      const norm = normalizeExtractedMedia(domRes);
      return norm ? { mimetype: norm.mimetype, data: norm.data, source: norm.source } : domRes;
    }
    if (domRes?.needsScreenshot && typeof pupPage.$ === "function") {
      try {
        const handle = await pupPage.$('[data-meera-extract-img="1"]');
        if (handle) {
          await handle.evaluate((el) => el.scrollIntoView({ block: "center" })).catch(() => { });
          const b64 = await handle.screenshot({ encoding: "base64", type: "png" });
          await handle.evaluate((el) => el.removeAttribute("data-meera-extract-img")).catch(() => { });
          await handle.dispose().catch(() => { });
          if (b64) return { mimetype: "image/png", data: b64, source: "dom_screenshot" };
        }
      } catch { }
    }
    const fallbackUrl = domRes?.directUrl || storeDirectUrl;
    if (fallbackUrl && /^https?:\/\//i.test(fallbackUrl)) {
      try {
        const resp = await withTimeout(fetch(fallbackUrl), 10000, "nodeFetchDirectUrl");
        if (resp.ok) {
          const ct = resp.headers.get("content-type") || "image/jpeg";
          if (/^image\//i.test(ct)) {
            const arr = Buffer.from(await resp.arrayBuffer());
            if (arr.length > 1024) {
              return { mimetype: ct.split(";")[0], data: arr.toString("base64"), source: "node_url_fetch" };
            }
          }
        }
      } catch { }
    }
  } catch { }
  return null;
}

const META_AI_DEFAULT_CHAT_ID = "13135550002@c.us";
let metaAiQueueTail = Promise.resolve();
const inFlightMetaAiByPrompt = new Map();
const claimedMetaAiMessageIds = new Set();

export const normalizeImaginePrompt = (rawPrompt) => {
  const clean = String(rawPrompt || "").trim();
  if (!clean) return "";
  if (/^(?:\/imagine\b|imagine\b)/i.test(clean)) return clean;
  return `Imagine ${clean}`;
};

export const isMetaAiRefusalText = (txt) => {
  const clean = String(txt || "").trim();
  if (!clean) return false;
  if (/(?:creating|generating|working on|hang on|wait a moment|hold on|just a sec)/i.test(clean)) return false;
  return /(?:i can'?t generate|cannot generate|unable to create|unable to generate|can'?t create images|against (?:my|our) guidelines|violates? (?:policy|guidelines)|not able to generate|main yeh image nahi bana)/i.test(clean);
};

const convertAudioToOpusOgg = async (inputPath, outputOggPath) => {
  const bin = (ffmpegBinary && fsSync.existsSync(ffmpegBinary)) ? ffmpegBinary : "ffmpeg";
  await execFileAsync(bin, [
    "-y",
    "-i", inputPath,
    "-c:a", "libopus",
    "-b:a", "32k",
    "-ar", "48000",
    "-ac", "1",
    "-application", "voip",
    "-f", "ogg",
    outputOggPath
  ], { windowsHide: true, timeout: 25000 });
};

export async function executeWhatsAppTool(name, args = {}, client, state, hooks = {}) {
  const statusBaseDir = process.env.MEERA_WHATSAPP_DIR || appDir;
  try {
    const status = JSON.parse(fsSync.readFileSync(path.join(statusBaseDir, ".mcp-status.json"), "utf8"));
    if (status.state) state = status.state;
  } catch { }
  if (name === "whatsapp_status" || name === "whatsapp_link_status") {
    if (state === "ready" && client?.pupPage?.isClosed?.()) {
      void hooks?.triggerRecover?.("pupPage already closed");
      return text({ state: "reconnecting", ready: false, qr_required: false });
    }
    return text({ state, ready: state === "ready", qr_required: state === "qr_required" });
  }
  if (name === "whatsapp_delink") {
    try { hooks?.stopActivePolls?.(); } catch { }
    try { await Promise.race([client?.logout(), new Promise((resolve) => setTimeout(resolve, 4000))]); } catch { }
    try { await Promise.race([client?.destroy(), new Promise((resolve) => setTimeout(resolve, 4000))]); } catch { }
    try { await fs.rm(path.join(statusBaseDir, "session"), { recursive: true, force: true }); } catch { }
    try { await fs.rm(path.join(appDir, ".wwebjs_auth"), { recursive: true, force: true }); } catch { }
    return text("WhatsApp was delinked. Start the server to create a new QR code.");
  }
  if (state !== "ready") return text(`WhatsApp is not ready. Current state: ${state}`);
  if (client?.pupPage?.isClosed?.()) {
    void hooks?.triggerRecover?.("pupPage closed before tool call");
    return text("WhatsApp browser tab disconnected and is automatically reconnecting now. Retry in 5-10 seconds.");
  }
  if (name === "whatsapp_list_chats") {
    const chats = await withTimeout(client.getChats(), 8000, "getChats");
    return text(chats.slice(0, 100).map((c) => {
      const preview = extractMessageBodyText(c.lastMessage);
      return {
        id: c.id._serialized,
        name: c.name,
        is_group: c.isGroup,
        unread: c.unreadCount,
        ...(preview ? { last_message: preview.slice(0, 80) } : {}),
        ...(c.lastMessage?.timestamp ? { last_timestamp_local: new Date(c.lastMessage.timestamp * 1000).toLocaleString("en-IN", { hour12: true }) } : {})
      };
    }));
  }
  if (name === "whatsapp_get_chat_messages") {
    const fetchAll = Boolean(args.fetch_all) || (typeof args.limit === "number" && args.limit <= 0);
    const desiredLimit = fetchAll ? 5000 : Math.min(Math.max(Number(args.limit) || 50, 1), 1000);
    const { activeChat, msgs } = await loadChatMessagesWithFallback(client, args.chat_id, { limit: desiredLimit, fetchAll });
    const nonSystem = msgs.filter((m) => !isSystemPlaceholderMsg(m));
    if (nonSystem.length === 0) {
      return text({
        chat_id: activeChat?.id?._serialized || args.chat_id,
        chat_name: activeChat?.name || undefined,
        messages: [],
        only_system_notifications: true,
        note: `No real text or media messages exist in "${activeChat?.name || args.chat_id}" (only system encryption notice). Search recallMemory/memories for this person's WhatsApp display name or nickname (e.g. a saved alias) and call whatsapp_list_chats to locate their active chat.`
      });
    }
    const sliced = fetchAll ? nonSystem : nonSystem.slice(-desiredLimit);
    return text(await Promise.all(sliced.map(serializeMessage)));
  }
  if (name === "whatsapp_search_contacts") {
    const rawQuery = String(args.query || "").trim().toLowerCase();
    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const editDist1 = (a, b) => {
      if (Math.abs(a.length - b.length) > 1) return false;
      let i = 0, j = 0, diff = 0;
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i++; j++; }
        else {
          if (++diff > 1) return false;
          if (a.length > b.length) i++;
          else if (b.length > a.length) j++;
          else { i++; j++; }
        }
      }
      return diff + (a.length - i) + (b.length - j) <= 1;
    };
    const matchesText = (haystack) => {
      if (!rawQuery) return false;
      const h = haystack.toLowerCase();
      if (h.includes(rawQuery)) return true;
      if (tokens.length === 0) return false;
      const hWords = h.split(/[^a-z0-9]+/).filter(Boolean);
      return tokens.every((t) => h.includes(t) || (t.length >= 5 && hWords.some((w) => editDist1(t, w))));
    };
    const contacts = await withTimeout(client.getContacts(), 15000, "getContacts");
    const seen = new Set();
    const results = [];
    for (const c of contacts) {
      const hay = `${c.name || ""} ${c.pushname || ""} ${c.number || ""}`;
      if (matchesText(hay)) {
        const cid = c.id?._serialized;
        if (cid && !seen.has(cid)) seen.add(cid);
        results.push(c);
        if (results.length >= 50) break;
      }
    }
    if (results.length < 10) {
      try {
        const chats = await withTimeout(client.getChats(), 6000, "getChats");
        for (const ch of chats) {
          const cid = ch.id?._serialized;
          if (!cid || seen.has(cid)) continue;
          const hay = `${ch.name || ""} ${ch.id?.user || ""}`;
          if (matchesText(hay)) {
            seen.add(cid);
            results.push({ id: ch.id, name: ch.name, number: ch.id?.user || "", isGroup: !!ch.isGroup });
            if (results.length >= 50) break;
          }
        }
      } catch { }
    }
    return text(results);
  }
  if (name === "whatsapp_get_contact") return text(await client.getContactById(String(args.contact_id)));
  const resolveTargetChatId = async (rawValue) => {
    const rawChat = String(rawValue || "").trim();
    if (!rawChat || (rawChat.includes("@") && !/^[0-9-]+@(?:c\.us|g\.us|lid)$/.test(rawChat))) {
      throw new Error(`Invalid placeholder chat_id "${rawChat}". Call whatsapp_search_contacts or whatsapp_list_chats first to get the exact serialized chat_id.`);
    }
    const targetChat = await chat(client, rawChat);
    return targetChat.id._serialized;
  };
  const resolveLinkedChatIds = async (rawId) => {
    const out = [];
    const seenIds = new Set();
    const pushId = (val) => {
      const s = String(val || "").trim();
      if (s && s.includes("@") && !seenIds.has(s)) {
        seenIds.add(s);
        out.push(s);
      }
    };
    pushId(rawId);
    if (typeof client.getContactLidAndPhone === "function" && rawId) {
      try {
        const mappings = await withTimeout(client.getContactLidAndPhone([rawId]), 4000, "getContactLidAndPhone");
        const info = Array.isArray(mappings) ? mappings[0] : null;
        if (info?.pn) pushId(info.pn.includes("@") ? info.pn : `${String(info.pn).replace(/\D/g, "")}@c.us`);
        if (info?.lid) pushId(info.lid.includes("@") ? info.lid : `${String(info.lid).replace(/\D/g, "")}@lid`);
      } catch { }
    }
    return out;
  };
  const sendWithLidFallback = async (rawTarget, payload, sendOptions, timeoutMs, label) => {
    const primaryId = await resolveTargetChatId(rawTarget);
    try {
      return await withTimeout(client.sendMessage(primaryId, payload, sendOptions), timeoutMs, label);
    } catch (err) {
      if (!/No LID for user|lid/i.test(String(err?.message || err))) throw err;
      const alts = await resolveLinkedChatIds(primaryId);
      for (const altId of alts) {
        if (altId === primaryId) continue;
        try {
          return await withTimeout(client.sendMessage(altId, payload, sendOptions), timeoutMs, `${label}(${altId})`);
        } catch { }
      }
      throw err;
    }
  };
  if (name === "whatsapp_send_message") {
    await sendWithLidFallback(args.chat_id, args.message, undefined, 15000, "whatsapp_send_message");
    return text("Message sent.");
  }
  if (name === "whatsapp_transcribe_voice") {
    let targetMsg = null;
    if (args.message_id && typeof client.getMessageById === "function") {
      try {
        const direct = await withTimeout(client.getMessageById(String(args.message_id)), 3500, "getMessageById").catch(() => null);
        if (direct && (direct.type === "ptt" || direct.type === "audio" || /^audio\//i.test(String(direct?.mimetype || direct?._data?.mimetype || "")))) {
          targetMsg = direct;
        }
      } catch { }
    }
    if (!targetMsg) {
      const { msgs } = await loadChatMessagesWithFallback(client, args.chat_id, { limit: args.message_id ? 60 : 20, fetchAll: false });
      const voiceMsgs = msgs.filter((m) =>
        m && (m.type === "ptt" || m.type === "audio" || /^audio\//i.test(String(m?.mimetype || m?._data?.mimetype || "")))
      );
      targetMsg = args.message_id
        ? voiceMsgs.find((m) => m.id?._serialized === args.message_id || m.id?.id === args.message_id || (m.id?.id && String(args.message_id).endsWith(m.id.id)))
        : null;
      if (!targetMsg && !args.message_id) {
        if (args.from_me === true) {
          targetMsg = [...voiceMsgs].reverse().find((m) => m.fromMe);
        } else if (args.from_me === false) {
          targetMsg = [...voiceMsgs].reverse().find((m) => !m.fromMe);
        } else {
          targetMsg = [...voiceMsgs].reverse().find((m) => !m.fromMe) || voiceMsgs[voiceMsgs.length - 1];
        }
      }
    }
    if (!targetMsg) {
      return text(JSON.stringify({ ok: false, not_found: true, chat_id: args.chat_id, reason: "No voice note or audio message found in this chat." }));
    }
    const saved = await saveWhatsAppMediaToTemp(targetMsg, "wa_listen");
    if (!saved) {
      return text(JSON.stringify({ ok: false, chat_id: args.chat_id, message_id: targetMsg.id?._serialized, reason: "Could not download voice note audio." }));
    }
    return text(JSON.stringify({
      ok: true,
      action: "transcribe_voice",
      chat_id: args.chat_id,
      message_id: targetMsg.id?._serialized,
      fromMe: Boolean(targetMsg.fromMe),
      timestamp_local: targetMsg.timestamp ? new Date(targetMsg.timestamp * 1000).toLocaleString("en-IN", { hour12: true }) : undefined,
      audio_path: saved.filePath,
      mime_type: saved.mimeType
    }));
  }
  if (name === "whatsapp_send_voice_note") {
    const targetId = await resolveTargetChatId(args.chat_id);
    const inputAudioPath = String(args.audio_path || "").trim();
    if (!inputAudioPath) {
      throw new Error("Voice synthesis audio_path was not prepared. Call this tool with chat_id and text through MEERA server.");
    }
    if (!fsSync.existsSync(inputAudioPath)) {
      throw new Error(`Voice audio file not found: ${inputAudioPath}`);
    }
    const whatsappWeb = (await import("../node_modules/whatsapp-web.js/index.js")).default;
    const MessageMedia = whatsappWeb?.MessageMedia;
    if (!MessageMedia) throw new Error("WhatsApp MessageMedia is unavailable.");

    await fs.mkdir(WA_VOICE_TMP_DIR, { recursive: true });
    const tempOggPath = path.join(WA_VOICE_TMP_DIR, `wa_ptt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.ogg`);
    try {
      const ext = path.extname(inputAudioPath).toLowerCase();
      let sendPath = inputAudioPath;
      if (ext !== ".ogg") {
        await convertAudioToOpusOgg(inputAudioPath, tempOggPath);
        sendPath = tempOggPath;
      }
      const oggBuf = await fs.readFile(sendPath);
      const media = new MessageMedia("audio/ogg; codecs=opus", oggBuf.toString("base64"), "voice.ogg");
      await sendWithLidFallback(targetId, media, { sendAudioAsVoice: true }, 30000, "whatsapp_send_voice_note");
      return text(JSON.stringify({
        ok: true,
        action: "send_voice_note",
        chat_id: targetId,
        spoken_text: String(args.text || ""),
        bytes: oggBuf.length
      }));
    } finally {
      await fs.unlink(tempOggPath).catch(() => { });
    }
  }
  if (name === "whatsapp_upload_status") {
    const requestedId = String(args.job_id || "").trim();
    if (requestedId) {
      const job = uploadJobs.get(requestedId);
      return text(job ? formatUploadSnapshot(job) : { error: `No upload job found for job_id="${requestedId}".` });
    }
    const list = Array.from(uploadJobs.values()).reverse().slice(0, 10).map(formatUploadSnapshot);
    return text(list);
  }
  if (name === "whatsapp_send_file") {
    let rawFilePath = String(args.file_path || "").trim();
    if (!rawFilePath) return text("File path is required.");
    if (rawFilePath.includes("%")) {
      rawFilePath = rawFilePath.replace(/%([^%]+)%/g, (_, k) => process.env[k] || "");
    }
    if (rawFilePath.startsWith("~/") || rawFilePath.startsWith("~\\")) {
      rawFilePath = path.join(os.homedir(), rawFilePath.slice(2));
    }
    let resolvedPath = path.isAbsolute(rawFilePath) ? rawFilePath : path.resolve(process.cwd(), rawFilePath);
    if (!fsSync.existsSync(resolvedPath) && !path.isAbsolute(rawFilePath)) {
      for (const base of [os.homedir(), path.join(os.homedir(), "OneDrive")]) {
        const candidate = path.resolve(base, rawFilePath);
        if (fsSync.existsSync(candidate)) {
          resolvedPath = candidate;
          break;
        }
      }
    }
    let fileInfo;
    try { fileInfo = await fs.stat(resolvedPath); } catch { return text(`File not found: ${resolvedPath}`); }
    if (!fileInfo.isFile()) return text(`Not a regular file: ${resolvedPath}`);

    const targetId = await resolveTargetChatId(args.chat_id);
    const existingActive = Array.from(uploadJobs.values()).find(
      (j) => j.chat_id === targetId && j.file_path === resolvedPath && (j.status === "preparing" || j.status === "uploading")
    );
    if (existingActive) {
      existingActive.background = true;
      return text({
        ok: true,
        already_in_progress: true,
        ...formatUploadSnapshot(existingActive),
        message: "This file is already uploading to the same chat in the background. Tell the user it is still uploading."
      });
    }

    const jobId = `wa_up_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const sizeMb = Number((fileInfo.size / (1024 * 1024)).toFixed(2));
    const job = {
      job_id: jobId,
      chat_id: targetId,
      file_path: resolvedPath,
      file_name: path.basename(resolvedPath),
      size_bytes: fileInfo.size,
      size_mb: sizeMb,
      status: "preparing",
      stage: "reading_file",
      background: false,
      started_at_ms: Date.now(),
      finished_at_ms: null,
      error: null
    };
    uploadJobs.set(jobId, job);
    pruneUploadJobs();

    const uploadPromise = (async () => {
      let heartbeat = null;
      try {
        await new Promise((resolve) => setImmediate(resolve));
        heartbeat = setInterval(() => {
          if (job.status === "uploading") emitUploadEvent(job);
        }, 20000);
        if (fileInfo.size > 4 * 1024 * 1024 && client?.pupPage) {
          await sendLargeFileChunked(client, targetId, resolvedPath, fileInfo.size, args.caption, job, emitUploadEvent);
        } else {
          const whatsappWeb = (await import("../node_modules/whatsapp-web.js/index.js")).default;
          const MessageMedia = whatsappWeb?.MessageMedia;
          if (!MessageMedia?.fromFilePath) throw new Error("WhatsApp media support is unavailable.");
          const media = MessageMedia.fromFilePath(resolvedPath);
          job.status = "uploading";
          job.stage = "sending_to_whatsapp";
          emitUploadEvent(job);
          await sendWithLidFallback(
            targetId,
            media,
            { caption: String(args.caption || "") },
            600000,
            "whatsapp_send_file"
          );
        }
        clearInterval(heartbeat);
        job.status = "sent";
        job.stage = "delivered";
        job.progress_pct = 100;
        job.finished_at_ms = Date.now();
        emitUploadEvent(job);
        return { ok: true, result: `File sent: ${job.file_name} (${job.size_mb} MB)` };
      } catch (error) {
        if (heartbeat) clearInterval(heartbeat);
        job.status = "failed";
        job.stage = "error";
        job.finished_at_ms = Date.now();
        job.error = error?.message || String(error);
        if (isBrowserCrashError(error)) {
          job.error = "WhatsApp browser tab crashed during upload and is auto-reconnecting now. Retry once ready.";
          void hooks?.triggerRecover?.(error?.message || String(error));
        }
        emitUploadEvent(job);
        return { ok: false, error: `File send failed: ${job.error}` };
      }
    })();

    const raceOutcome = await Promise.race([
      uploadPromise,
      new Promise((resolve) => setTimeout(() => resolve("still_uploading"), 3500))
    ]);

    if (raceOutcome === "still_uploading") {
      job.background = true;
      emitUploadEvent(job);
      return text({
        ok: true,
        status: "uploading",
        ...formatUploadSnapshot(job),
        message: "Large file is actively uploading to WhatsApp in the background. Tell the user clearly that the file is uploading right now and you will inform them as soon as it finishes; you can check progress anytime via whatsapp_upload_status."
      });
    }
    return text(raceOutcome.ok ? raceOutcome.result : raceOutcome.error);
  }
  if (name === "whatsapp_send_location") {
    let lat = Number(args.latitude);
    let lng = Number(args.longitude);
    const desc = String(args.description || "").trim();
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      if (!desc) return text("Valid latitude and longitude (or a place description) are required.");
    }
    const targetId = await resolveTargetChatId(args.chat_id);
    const hasSpecificPlace = desc.length >= 6 && !/^current location$/i.test(desc);
    const cleanPlaceQuery = desc.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    const primaryWord = cleanPlaceQuery.toLowerCase().split(/[\s,]+/).find((w) => w.length >= 2) || "";
    let geocodedOk = false;
    if (hasSpecificPlace && cleanPlaceQuery) {
      try {
        const geoRes = await withTimeout(
          fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(cleanPlaceQuery)}`, {
            headers: { "User-Agent": "MEERA-Companion/1.0" }
          }),
          2500,
          "nominatim_geocode"
        );
        if (geoRes.ok) {
          const geoJson = await geoRes.json();
          const hit = Array.isArray(geoJson) ? geoJson[0] : null;
          const hitName = String(hit?.display_name || "").toLowerCase();
          if (hit?.lat && hit?.lon && (!primaryWord || hitName.includes(primaryWord))) {
            lat = Number(hit.lat);
            lng = Number(hit.lon);
            geocodedOk = true;
          }
        }
      } catch { }
    }
    try {
      // Never send a raw Location pin with LLM-guessed coordinates for a named place when geocoding failed.
      if (hasSpecificPlace && !geocodedOk) {
        throw new Error("use_maps_link");
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
        throw new Error("No coordinates available for pin");
      }
      const { Location } = (await import("../node_modules/whatsapp-web.js/index.js")).default || await import("../node_modules/whatsapp-web.js/index.js");
      await withTimeout(client.sendMessage(targetId, new Location(lat, lng, desc)), 6000, "whatsapp_send_location");
      return text(JSON.stringify({ ok: true, status: "sent", type: "location_pin", latitude: lat, longitude: lng }));
    } catch (pinErr) {
      try {
        const mapsUrl = hasSpecificPlace
          ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleanPlaceQuery || desc)}`
          : `https://maps.google.com/?q=${lat},${lng}`;
        const fallbackMsg = desc ? `${desc}: ${mapsUrl}` : mapsUrl;
        await withTimeout(client.sendMessage(targetId, fallbackMsg), 6000, "whatsapp_send_location_fallback");
        return text(JSON.stringify({ ok: true, status: "sent", type: "google_maps_link", url: mapsUrl }));
      } catch (fbErr) {
        return text(`Failed sending location: ${fbErr?.message || pinErr?.message || String(fbErr)}`);
      }
    }
  }
  if (name === "whatsapp_mark_chat_read") { await (await chat(client, args.chat_id)).sendSeen(); return text("Chat marked as read."); }
  if (name === "whatsapp_archive_chat") {
    const targetChat = await chat(client, args.chat_id);
    if (args.archive === false) {
      await withTimeout(targetChat.unarchive(), 6000, "whatsapp_unarchive_chat");
      return text("SUCCESS: Chat unarchived.");
    }
    await withTimeout(targetChat.archive(), 6000, "whatsapp_archive_chat");
    return text("SUCCESS: Chat archived.");
  }
  if (name === "whatsapp_mute_chat") {
    const targetChat = await chat(client, args.chat_id);
    const rawDur = String(args.duration ?? "86400").trim().toLowerCase();
    try {
      if (rawDur === "unmute" || rawDur === "off" || rawDur === "false" || /^0+[smhdw]?$/.test(rawDur)) {
        await withTimeout(targetChat.unmute(), 6000, "whatsapp_unmute_chat");
        return text("SUCCESS: Chat unmuted.");
      }
      if (rawDur === "forever" || rawDur === "always" || rawDur === "indefinite" || rawDur === "permanent") {
        await withTimeout(targetChat.mute(), 6000, "whatsapp_mute_chat");
        return text("SUCCESS: Chat muted indefinitely.");
      }
      const unitMatch = /^(\d+(?:\.\d+)?)\s*([smhdw])$/.exec(rawDur);
      const unitScale = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
      const seconds = unitMatch
        ? Math.round(Number(unitMatch[1]) * unitScale[unitMatch[2]])
        : (Number(rawDur) || 86400);
      await withTimeout(targetChat.mute(new Date(Date.now() + seconds * 1000)), 6000, "whatsapp_mute_chat");
      return text("SUCCESS: Chat muted.");
    } catch (muteErr) {
      return text(`Mute/unmute failed on WhatsApp Web: ${muteErr?.message || String(muteErr)}`);
    }
  }
  if (name === "whatsapp_get_unread_messages") {
    const chats = await withTimeout(client.getChats(), 6000, "getChats");
    const includeReadUnreplied = Boolean(args?.include_read_unreplied);
    const lookbackSec = Math.max(1, Number(args?.lookback_hours || 24)) * 3600;
    const cutoffEpoch = Math.floor(Date.now() / 1000) - lookbackSec;
    const unreadChats = chats.filter((c) => c.unreadCount > 0 && c?.id?._serialized !== "status@broadcast").slice(0, 10);
    const unreadIds = new Set(unreadChats.map((c) => c?.id?._serialized));
    const readUnrepliedChats = includeReadUnreplied
      ? chats.filter((c) => {
        const cid = c?.id?._serialized;
        if (!cid || cid === "status@broadcast" || unreadIds.has(cid)) return false;
        if ((c.unreadCount || 0) > 0) return false;
        const lm = c.lastMessage;
        if (!lm || lm.fromMe || isSystemPlaceholderMsg(lm)) return false;
        if ((lm.timestamp || 0) < cutoffEpoch) return false;
        return true;
      }).slice(0, 8)
      : [];
    const targetChats = [...unreadChats, ...readUnrepliedChats].slice(0, 12);
    const enriched = await Promise.all(targetChats.map(async (c) => {
      const fetchLimit = Math.min(Math.max((c.unreadCount || 1) + 3, 6), 12);
      let recentMessages = [];
      try {
        const msgs = await withTimeout(c.fetchMessages({ limit: fetchLimit }), 4000, `fetchMessages(${c.id._serialized})`);
        recentMessages = await Promise.all(msgs.map(serializeMessage));
      } catch { }
      return {
        id: c.id._serialized,
        name: c.name,
        is_group: !!c.isGroup,
        unread: c.unreadCount,
        read_status: (c.unreadCount || 0) > 0 ? "unread" : "read_unreplied",
        recent_messages: recentMessages
      };
    }));
    return text(enriched);
  }
  if (name === "whatsapp_get_group_info") return text(await client.getChatById(String(args.group_id)));
  if (name === "whatsapp_add_group_member") { await (await chat(client, args.group_id)).addParticipants([id(args.contact_id)]); return text("Participant added."); }
  if (name === "whatsapp_remove_group_member") { await (await chat(client, args.group_id)).removeParticipants([id(args.contact_id)]); return text("Participant removed."); }
  if (name === "whatsapp_leave_group") { await (await chat(client, args.group_id)).leave(); return text("Left the group."); }
  if (name === "whatsapp_create_group") {
    const participantIds = [];
    for (const p of (args.participants || [])) {
      let target = p;
      try {
        target = await resolveTargetChatId(p);
      } catch {
        target = id(p);
      }
      if (target.endsWith("@lid") && typeof client.getContactLidAndPhone === "function") {
        try {
          const info = await client.getContactLidAndPhone([target]);
          const pn = info?.[0]?.pn;
          if (pn) target = pn.includes("@") ? pn : `${pn.replace(/\D/g, "")}@c.us`;
        } catch { }
      }
      if (target.endsWith("@c.us") && typeof client.getNumberId === "function") {
        try {
          const numId = await client.getNumberId(target.replace(/@c\.us$/, ""));
          if (numId?._serialized) target = numId._serialized;
        } catch { }
      }
      participantIds.push(target);
    }
    const created = await client.createGroup(args.title, participantIds);
    return text(created);
  }
  if (name === "whatsapp_clear_chat" || name === "whatsapp_delete_chat") {
    const targetChat = await chat(client, args.chat_id);
    const chatId = targetChat?.id?._serialized || args.chat_id;
    const chatName = targetChat?.name || chatId;
    if (name === "whatsapp_clear_chat") {
      if (typeof targetChat?.clearMessages !== "function") {
        throw new Error(`clearMessages is not supported on chat '${chatId}'.`);
      }
      try {
        await withTimeout(targetChat.clearMessages(), 15000, "clearMessages");
        return text(JSON.stringify({
          ok: true,
          action: "clear_chat",
          deleted_scope: "for_me_only",
          for_everyone: false,
          warning: "Cleared messages LOCALLY only (Delete for Me). Did NOT delete messages for the other person.",
          chat_id: chatId,
          name: chatName
        }));
      } catch (clearErr) {
        const errMsg = String(clearErr?.message || clearErr || "");
        if (!/No LID for user|sendClear|Evaluation failed/i.test(errMsg)) {
          throw clearErr;
        }
        // Fallback 1: try linked @c.us <-> @lid chat object if store maps clearMessages there
        const linkedIds = await resolveLinkedChatIds(chatId);
        for (const altId of linkedIds) {
          if (altId === chatId) continue;
          try {
            const altChat = await withTimeout(client.getChatById(altId), 5000, `getChatById(${altId})`);
            if (typeof altChat?.clearMessages === "function") {
              await withTimeout(altChat.clearMessages(), 12000, `clearMessages(${altId})`);
              return text(JSON.stringify({
                ok: true,
                action: "clear_chat",
                deleted_scope: "for_me_only",
                for_everyone: false,
                fallback: "linked_lid_pn_chat",
                warning: "Cleared messages LOCALLY only (Delete for Me). Did NOT delete messages for the other person.",
                chat_id: altId,
                name: altChat?.name || chatName
              }));
            }
          } catch { }
        }
        // Fallback 2: clear individual messages locally when WhatsApp Web sendClear lacks LID mapping
        const { msgs } = await loadChatMessagesWithFallback(client, chatId, { limit: 400, fetchAll: true });
        const targets = msgs.filter((m) => m && !isSystemPlaceholderMsg(m));
        let clearedCount = 0;
        const tIds = targets.map((m) => m.id?._serialized).filter(Boolean);
        if (client?.pupPage?.evaluate && tIds.length > 0) {
          try {
            const batch = await withTimeout(
              client.pupPage.evaluate(async (ids) => {
                const collections = window.require("WAWebCollections");
                const { Cmd } = window.require("WAWebCmd");
                const isNew = window.WWebJS.compareWwebVersions(window.Debug.VERSION, ">=", "2.3000.0");
                const byChat = new Map();
                for (const mid of ids) {
                  let m = collections.Msg.get(mid);
                  if (!m) {
                    const fetched = await collections.Msg.getMessagesById([mid]).catch(() => null);
                    m = fetched?.messages?.[0];
                  }
                  const rk = m?.id?.remote?._serialized || String(m?.id?.remote || "");
                  if (!m || !rk) continue;
                  if (!byChat.has(rk)) byChat.set(rk, []);
                  byChat.get(rk).push(m);
                }
                let okCount = 0;
                for (const [rk, ms] of byChat.entries()) {
                  const ch = collections.Chat.get(rk) || (await collections.Chat.find(rk));
                  if (!ch) continue;
                  for (let i = 0; i < ms.length; i += 80) {
                    const slice = ms.slice(i, i + 80);
                    if (isNew) await Cmd.sendDeleteMsgs(ch, { list: slice, type: "message" }, true);
                    else await Cmd.sendDeleteMsgs(ch, slice, true);
                    okCount += slice.length;
                  }
                }
                return okCount;
              }, tIds),
              25000,
              "clearChatFallbackBatchDelete"
            );
            clearedCount = Number(batch) || 0;
          } catch { }
        }
        if (clearedCount === 0 && targets.length > 0) {
          for (const m of targets) {
            try {
              await withTimeout(m.delete(false), 6000, "clearChatFallbackItemDelete");
              clearedCount++;
            } catch { }
          }
        }
        return text(JSON.stringify({
          ok: true,
          action: "clear_chat",
          deleted_scope: "for_me_only",
          for_everyone: false,
          fallback: "per_message_local_delete",
          cleared_count: clearedCount,
          total_found: targets.length,
          warning: "Cleared messages LOCALLY only via per-message delete (WhatsApp Web clearChat lacked LID mapping).",
          chat_id: chatId,
          name: chatName
        }));
      }
    }
    if (typeof targetChat?.delete !== "function") {
      throw new Error(`delete is not supported on chat '${chatId}'.`);
    }
    try {
      await withTimeout(targetChat.delete(), 15000, "deleteChat");
    } catch (delErr) {
      if (!/No LID for user|Evaluation failed/i.test(String(delErr?.message || delErr || ""))) throw delErr;
      const linkedIds = await resolveLinkedChatIds(chatId);
      let deletedAlt = false;
      for (const altId of linkedIds) {
        if (altId === chatId) continue;
        try {
          const altChat = await withTimeout(client.getChatById(altId), 5000, `getChatById(${altId})`);
          if (typeof altChat?.delete === "function") {
            await withTimeout(altChat.delete(), 12000, `deleteChat(${altId})`);
            deletedAlt = true;
            break;
          }
        } catch { }
      }
      if (!deletedAlt) throw delErr;
    }
    return text(JSON.stringify({
      ok: true,
      action: "delete_chat",
      deleted_scope: "for_me_only",
      for_everyone: false,
      warning: "Deleted chat LOCALLY only (Delete for Me). Did NOT unsend messages for the other person.",
      chat_id: chatId,
      name: chatName
    }));
  }

  if (name === "whatsapp_delete_message" || name === "whatsapp_edit_message" || name === "whatsapp_react_message" || name === "whatsapp_pin_message") {
    const isDeleteCall = name === "whatsapp_delete_message";
    const forEveryone = isDeleteCall ? Boolean(args.for_everyone) : false;
    const requestedIds = isDeleteCall && Array.isArray(args.message_ids)
      ? Array.from(new Set(args.message_ids.map((x) => String(x || "").trim()).filter(Boolean)))
      : [];
    const requestedCount = isDeleteCall && args.count !== undefined && args.count !== null
      ? Math.min(Math.max(Number(args.count) || 0, 0), 500)
      : 0;
    const afterSec = isDeleteCall ? parseFlexibleTimeToEpochSec(args.after_time) : null;
    const beforeSec = isDeleteCall ? parseFlexibleTimeToEpochSec(args.before_time) : null;
    const sinceText = isDeleteCall ? String(args.since_text || "").trim().toLowerCase() : "";
    const untilText = isDeleteCall ? String(args.until_text || "").trim().toLowerCase() : "";
    const deleteAll = isDeleteCall && Boolean(args.all);
    const hasFilterQuery = Boolean(afterSec !== null || beforeSec !== null || sinceText || untilText || args.target_text || deleteAll);
    const fetchAllNeeded = isDeleteCall && Boolean(deleteAll || beforeSec !== null || untilText);
    const loadLimit = isDeleteCall
      ? (fetchAllNeeded ? 500 : (hasFilterQuery || requestedCount > 0 ? Math.min(Math.max(requestedCount + 150, 300), 800) : 120))
      : 100;

    const { msgs } = await loadChatMessagesWithFallback(client, args.chat_id, { limit: loadLimit, fetchAll: fetchAllNeeded });
    // For "Delete for Me" (!forEveryone), include 'revoked' placeholders so user's screen is wiped cleanly too.
    const rawPool = isDeleteCall && !forEveryone
      ? msgs.filter((m) => !isSystemPlaceholderMsg(m))
      : msgs.filter((m) => !isSystemPlaceholderMsg(m) && m?.type !== "revoked");
    const pool = rawPool.length > 0 ? rawPool : msgs;

    const findById = (rawId) => {
      if (!rawId) return null;
      const sid = String(rawId);
      const exact = pool.find((m) => m.id?._serialized === sid || m.id?.id === sid || (m.id?.id && sid.endsWith(m.id.id)))
        || msgs.find((m) => m.id?._serialized === sid || m.id?.id === sid);
      if (exact) return exact;
      if (!/^\d{1,5}$/.test(sid.trim())) {
        const parsedTs = Date.parse(sid);
        if (Number.isFinite(parsedTs)) {
          const targetSec = Math.floor(parsedTs / 1000);
          return pool.find((m) => Math.abs((m.timestamp || 0) - targetSec) <= 2) || null;
        }
      }
      return null;
    };

    if (name === "whatsapp_delete_message") {
      if (args.after_time && afterSec === null) {
        return text(JSON.stringify({ ok: false, error: `Could not parse after_time='${args.after_time}'. Use e.g. '12:02 AM', '23:45', or '30m ago'.` }));
      }
      if (args.before_time && beforeSec === null) {
        return text(JSON.stringify({ ok: false, error: `Could not parse before_time='${args.before_time}'. Use e.g. '12:02 AM', '23:45', or '30m ago'.` }));
      }

      const rawSide = String(args.side || "").trim().toLowerCase();
      let effectiveFromMe;
      if (rawSide === "both") {
        effectiveFromMe = undefined;
      } else if (rawSide === "me") {
        effectiveFromMe = true;
      } else if (rawSide === "them") {
        effectiveFromMe = false;
      } else if (args.from_me !== undefined && args.from_me !== null) {
        effectiveFromMe = Boolean(args.from_me);
      } else {
        effectiveFromMe = forEveryone ? true : undefined;
      }
      const sideLabel = effectiveFromMe === true ? "me" : effectiveFromMe === false ? "them" : "both";

      if (requestedIds.length > 0 || requestedCount > 0 || hasFilterQuery) {
        let targets = [];
        let totalMatched = 0;
        const notFoundIds = [];
        if (requestedIds.length > 0) {
          for (const reqId of requestedIds) {
            const match = findById(reqId);
            if (match) targets.push(match);
            else notFoundIds.push(reqId);
          }
          totalMatched = targets.length;
        } else {
          let scoped = [...pool].sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0));
          if (sinceText) {
            let idx = -1;
            for (let i = scoped.length - 1; i >= 0; i--) {
              if (String(scoped[i]?.body || "").toLowerCase().includes(sinceText)) { idx = i; break; }
            }
            scoped = idx >= 0 ? scoped.slice(idx) : [];
          }
          if (untilText) {
            let idx = -1;
            for (let i = scoped.length - 1; i >= 0; i--) {
              if (String(scoped[i]?.body || "").toLowerCase().includes(untilText)) { idx = i; break; }
            }
            scoped = idx >= 0 ? scoped.slice(0, idx + 1) : [];
          }
          const needle = String(args.target_text || "").trim().toLowerCase();
          const filtered = scoped.filter((m) => {
            if (effectiveFromMe === true && !m.fromMe) return false;
            if (effectiveFromMe === false && m.fromMe) return false;
            if (afterSec !== null && Number(m.timestamp || 0) < afterSec) return false;
            if (beforeSec !== null && Number(m.timestamp || 0) > beforeSec) return false;
            if (needle && !String(m.body || "").toLowerCase().includes(needle)) return false;
            return true;
          });
          totalMatched = filtered.length;
          if (requestedCount > 0 && !deleteAll) {
            targets = filtered.slice(-requestedCount).reverse();
          } else {
            targets = [...filtered].reverse();
          }
        }

        const seenObjs = new Set();
        const uniqueTargets = [];
        for (const msg of targets) {
          const msgKey = msg.id?._serialized || msg;
          if (seenObjs.has(msgKey)) continue;
          seenObjs.add(msgKey);
          uniqueTargets.push(msg);
        }

        const deletedIds = [];
        const failed = [];
        const targetIds = uniqueTargets.map((m) => m.id?._serialized).filter(Boolean);
        const remainingMatching = Math.max(0, totalMatched - uniqueTargets.length);

        const deleteSequentially = async (msgList, delayMs) => {
          for (const msg of msgList) {
            const msgKey = msg.id?._serialized || msg;
            try {
              await withTimeout(msg.delete(forEveryone), 8000, "deleteMessage");
              deletedIds.push(msg.id?._serialized || String(msgKey));
              if (msgList.length > 1 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            } catch (delErr) {
              failed.push({ id: msg.id?._serialized || String(msgKey), error: delErr?.message || String(delErr) });
            }
          }
        };

        if (client?.pupPage?.evaluate && targetIds.length > 0) {
          const CHUNK_SIZE = 80;
          for (let offset = 0; offset < targetIds.length; offset += CHUNK_SIZE) {
            const chunkIds = targetIds.slice(offset, offset + CHUNK_SIZE);
            try {
              const batchRes = await withTimeout(
                client.pupPage.evaluate(async (ids, everyone) => {
                  const collections = window.require("WAWebCollections");
                  const capability = window.require("WAWebMsgActionCapability");
                  const { Cmd } = window.require("WAWebCmd");
                  const isNew = window.WWebJS.compareWwebVersions(window.Debug.VERSION, ">=", "2.3000.0");

                  const resolved = [];
                  for (const msgId of ids) {
                    let m = collections.Msg.get(msgId);
                    if (!m) {
                      const fetched = await collections.Msg.getMessagesById([msgId]).catch(() => null);
                      m = fetched?.messages?.[0];
                    }
                    if (m) resolved.push({ id: msgId, m });
                  }

                  const byChat = new Map();
                  const localFailed = [];
                  for (const { id: msgId, m } of resolved) {
                    const remoteKey = m?.id?.remote?._serialized || String(m?.id?.remote || "");
                    if (!remoteKey) {
                      localFailed.push({ id: msgId, error: "Missing remote chat key" });
                      continue;
                    }
                    if (!byChat.has(remoteKey)) byChat.set(remoteKey, []);
                    byChat.get(remoteKey).push({ id: msgId, m });
                  }

                  const revokedOk = [];
                  for (const [remoteKey, items] of byChat.entries()) {
                    const chatObj = collections.Chat.get(remoteKey) || (await collections.Chat.find(remoteKey));
                    if (!chatObj) {
                      for (const it of items) localFailed.push({ id: it.id, error: `Chat not found: ${remoteKey}` });
                      continue;
                    }
                    const toRevoke = [];
                    const toLocalDelete = [];
                    for (const it of items) {
                      const canRevoke = capability.canSenderRevokeMsg(it.m) || capability.canAdminRevokeMsg(it.m);
                      if (everyone && canRevoke) toRevoke.push(it);
                      else if (!everyone) toLocalDelete.push(it);
                      else localFailed.push({ id: it.id, error: "Message cannot be revoked for everyone" });
                    }

                    if (toRevoke.length > 0) {
                      const msgModels = toRevoke.map((x) => x.m);
                      if (isNew) {
                        await Cmd.sendRevokeMsgs(chatObj, { list: msgModels, type: "message" }, { clearMedia: true });
                      } else {
                        const senderMsgs = msgModels.filter((x) => x.id.fromMe);
                        const adminMsgs = msgModels.filter((x) => !x.id.fromMe);
                        if (senderMsgs.length > 0) await Cmd.sendRevokeMsgs(chatObj, senderMsgs, { clearMedia: true, type: "Sender" });
                        if (adminMsgs.length > 0) await Cmd.sendRevokeMsgs(chatObj, adminMsgs, { clearMedia: true, type: "Admin" });
                      }
                      revokedOk.push(...toRevoke.map((x) => x.id));
                    }

                    if (toLocalDelete.length > 0) {
                      const msgModels = toLocalDelete.map((x) => x.m);
                      if (isNew) {
                        await Cmd.sendDeleteMsgs(chatObj, { list: msgModels, type: "message" }, true);
                      } else {
                        await Cmd.sendDeleteMsgs(chatObj, msgModels, true);
                      }
                      revokedOk.push(...toLocalDelete.map((x) => x.id));
                    }
                  }
                  return { ok: true, deletedIds: revokedOk, failed: localFailed };
                }, chunkIds, forEveryone),
                25000,
                `bulkDeleteMessages(${offset}-${offset + chunkIds.length})`
              );

              if (batchRes?.deletedIds) deletedIds.push(...batchRes.deletedIds);
              if (Array.isArray(batchRes?.failed)) failed.push(...batchRes.failed);
            } catch {
              const chunkTargets = uniqueTargets.slice(offset, offset + CHUNK_SIZE);
              await deleteSequentially(chunkTargets, 200);
            }
            if (offset + CHUNK_SIZE < targetIds.length) {
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        } else {
          await deleteSequentially(uniqueTargets, 150);
        }

        const sampleIds = deletedIds.length > 15
          ? [...deletedIds.slice(0, 10), "...", ...deletedIds.slice(-5)]
          : deletedIds;

        return text(JSON.stringify({
          ok: deletedIds.length > 0 || (failed.length === 0 && notFoundIds.length === 0),
          deleted_count: deletedIds.length,
          total_matched: totalMatched,
          remaining_matching_count: remainingMatching,
          not_found_count: notFoundIds.length,
          failed_count: failed.length,
          for_everyone: forEveryone,
          side: sideLabel,
          ...(afterSec !== null ? { after_time_local: new Date(afterSec * 1000).toLocaleString("en-IN", { hour12: true }) } : {}),
          ...(beforeSec !== null ? { before_time_local: new Date(beforeSec * 1000).toLocaleString("en-IN", { hour12: true }) } : {}),
          deleted_ids_sample: sampleIds,
          ...(notFoundIds.length > 0 ? { not_found_ids: notFoundIds } : {}),
          ...(failed.length > 0 ? { failed: failed.slice(0, 10) } : {})
        }));
      }
    }

    let targetMsg = findById(args.message_id);

    if (!targetMsg && args.target_text) {
      const needle = String(args.target_text).trim().toLowerCase();
      if (needle) {
        targetMsg = [...pool].reverse().find((m) => {
          if (args.from_me === true && !m.fromMe) return false;
          if (args.from_me === false && m.fromMe) return false;
          return String(m.body || "").toLowerCase().includes(needle);
        });
      }
    }

    if (!targetMsg && !args.message_id && !args.target_text) {
      if (name === "whatsapp_react_message") {
        if (args.from_me === true) {
          targetMsg = [...pool].reverse().find((m) => m.fromMe) || pool[pool.length - 1];
        } else if (args.from_me === false) {
          targetMsg = [...pool].reverse().find((m) => !m.fromMe) || pool[pool.length - 1];
        } else {
          targetMsg = [...pool].reverse().find((m) => !m.fromMe) || pool[pool.length - 1];
        }
      } else if (name === "whatsapp_pin_message") {
        targetMsg = pool[pool.length - 1];
      } else {
        targetMsg = [...pool].reverse().find((m) => m.fromMe) || pool[pool.length - 1];
      }
    }
    if (!targetMsg) {
      if (name === "whatsapp_delete_message") {
        return text(JSON.stringify({
          ok: false,
          not_found: true,
          chat_id: args.chat_id,
          reason: `Message '${args.message_id || args.target_text || "latest"}' not found or already deleted.`
        }));
      }
      throw new Error(`Message '${args.message_id || args.target_text || "latest"}' not found in recent messages of '${args.chat_id}'.`);
    }
    if (name === "whatsapp_delete_message") {
      await withTimeout(targetMsg.delete(Boolean(args.for_everyone)), 8000, "deleteMessage");
      return text(JSON.stringify({ ok: true, id: targetMsg.id?._serialized, for_everyone: Boolean(args.for_everyone) }));
    }
    if (name === "whatsapp_edit_message") {
      await targetMsg.edit(args.new_text);
      return text("Message edited.");
    }
    if (name === "whatsapp_pin_message") {
      const shouldPin = args.pin !== false;
      if (shouldPin) {
        await targetMsg.pin(Number(args.duration_seconds) || 604800);
        return text("Message pinned in chat.");
      }
      await targetMsg.unpin();
      return text("Message unpinned in chat.");
    }
    await withTimeout(targetMsg.react(String(args.emoji ?? "")), 8000, "whatsapp_react_message");
    return text(JSON.stringify({
      ok: true,
      action: args.emoji ? `Reacted with ${args.emoji}` : "Reaction removed",
      target_from_me: !!targetMsg.fromMe,
      target_message_id: targetMsg.id?._serialized || undefined,
      target_body: String(targetMsg.body || "").slice(0, 120)
    }));
  }
  if (name === "whatsapp_pin_chat") {
    const c = await chat(client, args.chat_id);
    const pin = args.pin !== false;
    if (pin) await c.pin(); else await c.unpin();
    return text(pin ? "Chat pinned." : "Chat unpinned.");
  }
  if (name === "whatsapp_set_group_subject") {
    const c = await chat(client, args.group_id);
    await c.setSubject(args.subject);
    return text("Group subject updated.");
  }
  if (name === "whatsapp_set_group_description") {
    const c = await chat(client, args.group_id);
    await c.setDescription(args.description);
    return text("Group description updated.");
  }
  if (name === "whatsapp_download_media") {
    const rawDownloadChat = String(args.chat_id || "").trim();
    const resolvedDownloadChat = (!rawDownloadChat || /^meta\s*ai$/i.test(rawDownloadChat))
      ? META_AI_DEFAULT_CHAT_ID
      : rawDownloadChat;
    const desiredCount = Math.min(Math.max(Number(args.count) || 1, 1), 5);
    const { msgs } = await loadChatMessagesWithFallback(client, resolvedDownloadChat, { limit: args.message_id ? 60 : Math.max(25, desiredCount * 8), fetchAll: false });
    const targetId = String(args.message_id || "").trim();
    const pool = [...msgs].filter((m) => m && !isSystemPlaceholderMsg(m) && m.type !== "revoked");
    let targetMsg = targetId
      ? pool.find((m) => m.id?._serialized === targetId || m.id?.id === targetId || (m.id?.id && targetId.endsWith(m.id.id)))
      : null;

    const candidates = [];
    if (targetMsg) candidates.push(targetMsg);
    const nearbyMedia = [...pool]
      .filter((m) => {
        if (args.from_me === true && !m.fromMe) return false;
        if (args.from_me === false && m.fromMe) return false;
        return Boolean(m.hasMedia || m.type === "image" || m.type === "rich_response");
      })
      .reverse()
      .slice(0, Math.max(8, desiredCount * 4));
    for (const c of nearbyMedia) {
      if (!candidates.includes(c)) candidates.push(c);
    }

    if (candidates.length === 0) {
      return text(JSON.stringify({ ok: false, not_found: true, chat_id: resolvedDownloadChat, reason: "No media or image message found in this chat." }));
    }

    const destDir = args.save_dir ? String(args.save_dir).trim() : WA_IMAGES_DEFAULT_DIR;
    const savedItems = [];
    const seenHashes = new Set();
    const diagnostics = {};
    for (const cand of candidates) {
      if (savedItems.length >= desiredCount) break;
      const diag = {};
      const mRes = await extractMessageImageMedia(client, cand, resolvedDownloadChat, diag);
      diagnostics[cand.id?._serialized || "unknown"] = diag;
      if (mRes?.data) {
        const hash = crypto.createHash("sha1").update(String(mRes.data)).digest("hex");
        if (seenHashes.has(hash)) continue;
        seenHashes.add(hash);
        const saved = await saveMediaPayloadToFile(mRes, { targetDir: destDir, prefix: "wa_media", pruneTemp: false });
        if (saved) {
          savedItems.push({
            message_id: cand.id?._serialized,
            type: cand.type || "image",
            fromMe: Boolean(cand.fromMe),
            file_path: saved.filePath,
            mime_type: saved.mimeType,
            source: mRes.source
          });
        }
      }
    }

    if (savedItems.length === 0) {
      const primary = candidates[0];
      return text(JSON.stringify({
        ok: false,
        chat_id: resolvedDownloadChat,
        message_id: primary.id?._serialized,
        type: primary.type || "unknown",
        hasMedia: Boolean(primary.hasMedia),
        body_preview: extractMessageBodyText(primary).slice(0, 120),
        diagnostics,
        reason: "Could not download media from this message or nearby media messages."
      }));
    }
    const first = savedItems[0];
    return text(JSON.stringify({
      ok: true,
      action: "download_media",
      chat_id: resolvedDownloadChat,
      count: savedItems.length,
      message_id: first.message_id,
      type: first.type,
      fromMe: first.fromMe,
      file_path: first.file_path,
      file_paths: savedItems.map((s) => s.file_path),
      items: savedItems,
      mime_type: first.mime_type,
      source: first.source
    }));
  }
  if (name === "whatsapp_generate_image") {
    const rawPrompt = String(args.prompt || "").trim();
    if (!rawPrompt) return text(JSON.stringify({ ok: false, error: "prompt is required." }));
    const promptKey = `${rawPrompt.toLowerCase().replace(/\s+/g, " ")}|${String(args.send_to_chat_id || "").trim()}`;
    const existingInFlight = inFlightMetaAiByPrompt.get(promptKey);
    if (existingInFlight) {
      return text(await existingInFlight);
    }

    const runSerialized = () => {
      const task = metaAiQueueTail.then(async () => {
        let metaChat = await chat(client, META_AI_DEFAULT_CHAT_ID).catch(() => null);
        if (!metaChat) {
          metaChat = await chat(client, "Meta AI").catch(() => null);
        }
        if (!metaChat) {
          return JSON.stringify({ ok: false, error: "Meta AI chat not found on this WhatsApp account." });
        }
        const metaChatId = metaChat.id?._serialized || META_AI_DEFAULT_CHAT_ID;
        const beforeMsgs = await withTimeout(metaChat.fetchMessages({ limit: 15 }), 8000, "metaBeforeFetch").catch(() => []);
        const beforeIds = new Set((beforeMsgs || []).map((m) => m?.id?._serialized).filter(Boolean));
        const sentAtSec = Math.floor(Date.now() / 1000);
        const imaginePrompt = normalizeImaginePrompt(rawPrompt);

        await sendWithLidFallback(metaChatId, imaginePrompt, undefined, 15000, "whatsapp_generate_image_prompt");
        void ensureChatOpenInPupPage(client, metaChatId);

        const deadlineMs = Date.now() + 60000;
        const startedMs = Date.now();
        let generatedMsg = null;
        let extractedMedia = null;
        let lastRefusalText = "";

        while (Date.now() < deadlineMs) {
          await new Promise((r) => setTimeout(r, 1500));
          const latestMsgs = await withTimeout(metaChat.fetchMessages({ limit: 12 }), 6000, "metaPollFetch").catch(() => []);
          const freshIncoming = (latestMsgs || [])
            .filter((m) => {
              const mid = m?.id?._serialized;
              if (!m || m.fromMe || isSystemPlaceholderMsg(m)) return false;
              if (mid && beforeIds.has(mid)) return false;
              if (mid && claimedMetaAiMessageIds.has(mid)) return false;
              if (beforeIds.size === 0 && Number(m.timestamp || 0) < sentAtSec) return false;
              return true;
            })
            .reverse();

          for (const candidate of freshIncoming) {
            const candidateText = extractMessageBodyText(candidate);
            if (!candidate.hasMedia && /^_?generate_?$/i.test(String(candidateText || "").trim())) {
              continue;
            }
            const media = await extractMessageImageMedia(client, candidate, metaChatId, null, { strictTargetOnly: true });
            if (media?.data && /^image\//i.test(String(media.mimetype || "image/jpeg"))) {
              generatedMsg = candidate;
              extractedMedia = media;
              if (candidate.id?._serialized) {
                claimedMetaAiMessageIds.add(candidate.id._serialized);
                if (claimedMetaAiMessageIds.size > 100) {
                  const firstId = claimedMetaAiMessageIds.values().next().value;
                  if (firstId) claimedMetaAiMessageIds.delete(firstId);
                }
              }
              break;
            }
            if (candidateText && isMetaAiRefusalText(candidateText)) {
              lastRefusalText = candidateText;
            }
          }
          if (extractedMedia) break;
          if (lastRefusalText && Date.now() - startedMs >= 8000) {
            return JSON.stringify({
              ok: false,
              prompt: rawPrompt,
              sent_prompt: imaginePrompt,
              meta_chat_id: metaChatId,
              error: "Meta AI refused or returned text instead of generating an image.",
              meta_ai_reply: lastRefusalText.slice(0, 400)
            });
          }
        }

        if (!extractedMedia || !generatedMsg) {
          return JSON.stringify({
            ok: false,
            prompt: rawPrompt,
            sent_prompt: imaginePrompt,
            meta_chat_id: metaChatId,
            error: "Timed out waiting for Meta AI generated image (60s)."
          });
        }

        const destDir = args.save_dir ? String(args.save_dir).trim() : WA_IMAGES_DEFAULT_DIR;
        const saved = await saveMediaPayloadToFile(extractedMedia, { targetDir: destDir, prefix: "meta_ai", pruneTemp: false });
        const resultPayload = {
          ok: true,
          action: "generate_image",
          prompt: rawPrompt,
          sent_prompt: imaginePrompt,
          meta_chat_id: metaChatId,
          meta_message_id: generatedMsg.id?._serialized || undefined,
          file_path: saved.filePath,
          mime_type: saved.mimeType,
          source: extractedMedia.source,
          sent: false
        };

        const sendTargetRaw = String(args.send_to_chat_id || "").trim();
        if (sendTargetRaw) {
          try {
            const destChatId = await resolveTargetChatId(sendTargetRaw);
            const whatsappWeb = (await import("../node_modules/whatsapp-web.js/index.js")).default;
            const MessageMedia = whatsappWeb?.MessageMedia;
            let sentVia = "MessageMedia";
            if (MessageMedia?.fromFilePath) {
              const outMedia = MessageMedia.fromFilePath(saved.filePath);
              await sendWithLidFallback(
                destChatId,
                outMedia,
                args.caption ? { caption: String(args.caption) } : undefined,
                25000,
                "whatsapp_generate_image_send"
              );
            } else if (typeof generatedMsg.forward === "function") {
              const destChat = await chat(client, destChatId);
              await withTimeout(generatedMsg.forward(destChat), 15000, "whatsapp_generate_image_forward");
              sentVia = "forward";
            } else {
              throw new Error("Neither MessageMedia nor forward() available.");
            }
            resultPayload.sent = true;
            resultPayload.sent_to = destChatId;
            resultPayload.sent_via = sentVia;
          } catch (sendErr) {
            if (typeof generatedMsg.forward === "function") {
              try {
                const destChat = await chat(client, sendTargetRaw);
                await withTimeout(generatedMsg.forward(destChat), 15000, "whatsapp_generate_image_forward_fallback");
                resultPayload.sent = true;
                resultPayload.sent_to = destChat.id?._serialized || sendTargetRaw;
                resultPayload.sent_via = "forward_fallback";
              } catch (fwdErr) {
                resultPayload.send_error = fwdErr?.message || sendErr?.message || String(sendErr);
              }
            } else {
              resultPayload.send_error = sendErr?.message || String(sendErr);
            }
          }
        }

        return JSON.stringify(resultPayload);
      });
      metaAiQueueTail = task.catch(() => {});
      return task;
    };

    const p = runSerialized().finally(() => {
      if (inFlightMetaAiByPrompt.get(promptKey) === p) {
        inFlightMetaAiByPrompt.delete(promptKey);
      }
    });
    inFlightMetaAiByPrompt.set(promptKey, p);
    return text(await p);
  }
  return text(`Unknown WhatsApp tool: ${name}`);
}
