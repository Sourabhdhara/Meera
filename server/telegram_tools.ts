import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Type } from "@google/genai";
import { redactSecrets, wrapUntrustedData } from "./safety";
import { DATA_DIR } from "./server_paths";

const TG_API_BASE = "https://api.telegram.org";
const DEFAULT_DOWNLOAD_DIR = path.join(os.homedir(), "Downloads", "MEERA_Telegram");
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm"
};

const SENT_STORE_PATH = path.join(DATA_DIR, "telegram_sent_msgs.json");
const MSG_TTL_MS = 48 * 60 * 60 * 1000;
const sentMsgsByChat = new Map<string, Array<{ id: number; ts: number }>>();
let sentStoreLoaded = false;

function loadSentStore(): void {
  if (sentStoreLoaded) return;
  sentStoreLoaded = true;
  try {
    if (!fs.existsSync(SENT_STORE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(SENT_STORE_PATH, "utf8"));
    const cutoff = Date.now() - MSG_TTL_MS;
    for (const [cid, arr] of Object.entries(raw || {})) {
      if (!Array.isArray(arr)) continue;
      const fresh = arr
        .map((it: any) => ({ id: Number(it?.id || 0), ts: Number(it?.ts || 0) }))
        .filter((it) => it.id > 0 && it.ts >= cutoff)
        .slice(-100);
      if (fresh.length > 0) sentMsgsByChat.set(cid, fresh);
    }
  } catch { }
}

function saveSentStore(): void {
  try {
    const obj: Record<string, Array<{ id: number; ts: number }>> = {};
    const cutoff = Date.now() - MSG_TTL_MS;
    for (const [cid, arr] of sentMsgsByChat.entries()) {
      const fresh = arr.filter((it) => it.ts >= cutoff).slice(-100);
      if (fresh.length > 0) obj[cid] = fresh;
    }
    fs.mkdirSync(path.dirname(SENT_STORE_PATH), { recursive: true });
    fs.writeFileSync(SENT_STORE_PATH, JSON.stringify(obj), "utf8");
  } catch { }
}

export function recordTelegramSentMsgId(chatId: string, messageId: number): void {
  loadSentStore();
  const cid = String(chatId || "").trim();
  const mid = Number(messageId || 0);
  if (!cid || !Number.isFinite(mid) || mid <= 0) return;
  const list = (sentMsgsByChat.get(cid) || []).filter((it) => it.id !== mid);
  list.push({ id: mid, ts: Date.now() });
  sentMsgsByChat.set(cid, list.slice(-100));
  if (sentMsgsByChat.size > 100) {
    const oldest = sentMsgsByChat.keys().next().value;
    if (oldest) sentMsgsByChat.delete(oldest);
  }
  saveSentStore();
}

export function getLastTelegramSentMsgId(chatId: string): number {
  loadSentStore();
  const list = sentMsgsByChat.get(String(chatId || "").trim()) || [];
  return list.length > 0 ? list[list.length - 1].id : 0;
}

export function getAllTelegramSentMsgIds(chatId: string): number[] {
  loadSentStore();
  const cutoff = Date.now() - MSG_TTL_MS;
  return (sentMsgsByChat.get(String(chatId || "").trim()) || [])
    .filter((it) => it.ts >= cutoff)
    .map((it) => it.id);
}

function removeTelegramSentMsgIds(chatId: string, ids: number[]): void {
  loadSentStore();
  const cid = String(chatId || "").trim();
  const drop = new Set(ids);
  const next = (sentMsgsByChat.get(cid) || []).filter((it) => !drop.has(it.id));
  if (next.length > 0) sentMsgsByChat.set(cid, next);
  else sentMsgsByChat.delete(cid);
  saveSentStore();
}

export function expandLocalUserPath(rawPath: string): string {
  let s = String(rawPath || "").trim();
  if (!s) return "";
  if (s.includes("%")) {
    s = s.replace(/%([^%]+)%/g, (_, name) => process.env[name] || "");
  }
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(1));
  }
  return s;
}

export function resolveTelegramLocalFile(rawMedia: string): string | null {
  const expanded = expandLocalUserPath(rawMedia);
  if (!expanded) return null;
  const home = os.homedir();
  const candidates = path.isAbsolute(expanded)
    ? [expanded]
    : [
        path.resolve(expanded),
        path.join(home, "Desktop", expanded),
        path.join(home, "Pictures", "MEERA_Images", expanded),
        path.join(home, "Pictures", expanded),
        path.join(home, "Downloads", "MEERA_Telegram", expanded),
        path.join(home, "Downloads", expanded),
        path.join(home, "Documents", expanded)
      ];
  return (
    candidates.find((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    }) || null
  );
}

export function looksLikeTelegramLocalPath(rawMedia: string): boolean {
  const s = expandLocalUserPath(rawMedia);
  return (
    /^[a-zA-Z]:[\\/]/.test(s) ||
    /[\\/]/.test(s) ||
    /\.(?:png|jpe?g|webp|gif|pdf|txt|docx?|xlsx?|csv|zip|mp4|mp3|m4a|ogg|opus|wav|webm)$/i.test(s)
  );
}

async function callTelegramJson(
  botToken: string,
  method: string,
  payload: Record<string, any> = {},
  timeoutMs = 15000
): Promise<{ ok: boolean; result?: any; error?: string }> {
  const ctrl = new AbortController();
  const tmr = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${TG_API_BASE}/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json?.ok) {
      return { ok: false, error: redactSecrets(String(json?.description || `HTTP ${res.status}`)) };
    }
    return { ok: true, result: json.result };
  } catch (err: any) {
    return { ok: false, error: redactSecrets(String(err?.message || err)) };
  } finally {
    clearTimeout(tmr);
  }
}

export async function uploadTelegramMedia(opts: {
  botToken: string;
  chatId: string;
  media: string;
  kind?: "auto" | "photo" | "document" | "video" | "audio" | "voice" | "animation";
  caption?: string;
  replyToMessageId?: number;
}): Promise<{ ok: boolean; method?: string; message_id?: number; file?: string; bytes?: number; error?: string }> {
  const { botToken, chatId, media } = opts;
  const caption = String(opts.caption || "").slice(0, 1024);
  const rawMedia = String(media || "").trim();
  if (!chatId) return { ok: false, error: "chat_id is required." };
  if (!rawMedia) return { ok: false, error: "media is required." };

  const isUrlOrFileId = /^https?:\/\//i.test(rawMedia) || !looksLikeTelegramLocalPath(rawMedia);
  const localFile = /^https?:\/\//i.test(rawMedia) ? null : resolveTelegramLocalFile(rawMedia);

  if (!localFile && !isUrlOrFileId) {
    return { ok: false, error: `Local file not found for Telegram upload: '${rawMedia}'` };
  }

  let kind = opts.kind || "auto";
  if (localFile) {
    const ext = path.extname(localFile).toLowerCase();
    const size = fs.statSync(localFile).size;
    if (size > MAX_UPLOAD_BYTES) {
      return { ok: false, error: `File too large for Telegram Bot API (${(size / (1024 * 1024)).toFixed(1)} MB > 50 MB).` };
    }
    if (kind === "auto") {
      if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext) && size <= MAX_PHOTO_BYTES) kind = "photo";
      else if (ext === ".gif") kind = "animation";
      else if ([".mp4", ".webm"].includes(ext)) kind = "video";
      else if ([".ogg", ".opus"].includes(ext)) kind = "voice";
      else if ([".mp3", ".m4a", ".wav"].includes(ext)) kind = "audio";
      else kind = "document";
    } else if (kind === "photo" && size > MAX_PHOTO_BYTES) {
      kind = "document";
    }

    const methodMap: Record<string, [string, string]> = {
      photo: ["sendPhoto", "photo"],
      document: ["sendDocument", "document"],
      video: ["sendVideo", "video"],
      audio: ["sendAudio", "audio"],
      voice: ["sendVoice", "voice"],
      animation: ["sendAnimation", "animation"]
    };
    const [method, field] = methodMap[kind] || methodMap.document;
    const buf = fs.readFileSync(localFile);
    const form = new FormData();
    form.append("chat_id", chatId);
    if (caption) form.append("caption", caption);
    if (opts.replyToMessageId && opts.replyToMessageId > 0) {
      form.append("reply_to_message_id", String(Math.floor(opts.replyToMessageId)));
    }
    form.append(field, new Blob([buf], { type: MIME_BY_EXT[ext] || "application/octet-stream" }), path.basename(localFile));

    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 30000);
    try {
      const res = await fetch(`${TG_API_BASE}/bot${botToken}/${method}`, {
        method: "POST",
        body: form,
        signal: ctrl.signal
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        return { ok: false, method, error: redactSecrets(String(json?.description || `HTTP ${res.status}`)) };
      }
      const msgId = Number(json?.result?.message_id || 0);
      if (msgId > 0) recordTelegramSentMsgId(chatId, msgId);
      return { ok: true, method, message_id: msgId || undefined, file: path.basename(localFile), bytes: buf.length };
    } catch (err: any) {
      return { ok: false, method, error: redactSecrets(String(err?.message || err)) };
    } finally {
      clearTimeout(tmr);
    }
  }

  // URL or Telegram file_id path
  const resolvedKind = kind === "auto" ? "photo" : kind;
  const methodMap: Record<string, [string, string]> = {
    photo: ["sendPhoto", "photo"],
    document: ["sendDocument", "document"],
    video: ["sendVideo", "video"],
    audio: ["sendAudio", "audio"],
    voice: ["sendVoice", "voice"],
    animation: ["sendAnimation", "animation"]
  };
  const [method, field] = methodMap[resolvedKind] || methodMap.photo;
  const body: Record<string, any> = { chat_id: chatId, [field]: rawMedia };
  if (caption) body.caption = caption;
  if (opts.replyToMessageId && opts.replyToMessageId > 0) body.reply_to_message_id = Math.floor(opts.replyToMessageId);
  const res = await callTelegramJson(botToken, method, body, 25000);
  if (!res.ok) return { ok: false, method, error: res.error };
  const msgId = Number(res.result?.message_id || 0);
  if (msgId > 0) recordTelegramSentMsgId(chatId, msgId);
  return { ok: true, method, message_id: msgId || undefined };
}

export const TELEGRAM_EXTRA_TOOL_NAMES = new Set([
  "telegram_get_updates",
  "telegram_send_media",
  "telegram_edit_message",
  "telegram_delete_message",
  "telegram_react_message",
  "telegram_forward_or_copy",
  "telegram_download_file",
  "telegram_pin_message",
  "telegram_send_special",
  "telegram_group_admin"
]);

export function getTelegramExtraToolDeclarations(): any[] {
  return [
    {
      name: "telegram_get_updates",
      description: "Fetch recent incoming Telegram bot messages, sender names, chat_ids, message_ids, and attachment file_ids. Use this first when finding who messaged the bot or checking recent 'Hello' messages.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          limit: { type: Type.INTEGER, description: "Max recent messages to return (1-50, default 15)." },
          mark_read: { type: Type.BOOLEAN, description: "If true, advances Telegram offset past fetched updates so they won't appear next time (default false)." }
        }
      }
    },
    {
      name: "telegram_send_media",
      description: "Send any local file (auto-searches Desktop/Pictures/MEERA_Images/Downloads/Documents), public HTTP URL, or Telegram file_id: photo, document/PDF/ZIP, video, audio, voice note, or GIF animation.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          media: { type: Type.STRING, description: "Local file path/filename, HTTP URL, or Telegram file_id." },
          kind: { type: Type.STRING, enum: ["auto", "photo", "document", "video", "audio", "voice", "animation"], description: "Media type (default 'auto')." },
          caption: { type: Type.STRING, description: "Optional caption (up to 1024 chars)." },
          reply_to_message_id: { type: Type.INTEGER, description: "Optional message_id to reply to." }
        },
        required: ["chat_id", "media"]
      }
    },
    {
      name: "telegram_edit_message",
      description: "Edit the text or caption of a Telegram message previously sent by the bot. Omit message_id to edit the last message MEERA sent in that chat.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          message_id: { type: Type.INTEGER, description: "Optional message_id (defaults to last sent message in chat)." },
          text: { type: Type.STRING, description: "Updated text or caption." },
          is_caption: { type: Type.BOOLEAN, description: "Set true when editing a photo/document caption instead of plain text." }
        },
        required: ["chat_id", "text"]
      }
    },
    {
      name: "telegram_delete_message",
      description: "DELETE FOR EVERYONE on Telegram (Bot API deletes for both sides within 48h, or any message in groups where bot is admin). When user says 'jo TUMNE bheje / sab delete kar do', call delete_all_sent=true directly — NEVER pick a message_id from telegram_get_updates (those are incoming user messages, NOT bot-sent!). Omit message_id to delete the last message MEERA sent.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          message_id: { type: Type.INTEGER, description: "Single message_id to delete." },
          message_ids: { type: Type.ARRAY, items: { type: Type.INTEGER }, description: "Multiple message_ids (up to 100) to batch delete." },
          delete_all_sent: { type: Type.BOOLEAN, description: "Set true to delete ALL messages MEERA sent in this chat within the last 48h (Delete for everyone)." }
        },
        required: ["chat_id"]
      }
    },
    {
      name: "telegram_react_message",
      description: "Add or remove an emoji reaction (e.g. '👍', '❤️', '🔥', '😂') on a Telegram message.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          message_id: { type: Type.INTEGER, description: "Target message_id." },
          emoji: { type: Type.STRING, description: "Single Telegram reaction emoji, or empty string to clear." },
          is_big: { type: Type.BOOLEAN, description: "Show bigger animation (optional)." }
        },
        required: ["chat_id", "message_id"]
      }
    },
    {
      name: "telegram_forward_or_copy",
      description: "Forward or copy a Telegram message from one chat to another (copy omits the 'Forwarded from' header).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          from_chat_id: { type: Type.STRING, description: "Source chat_id." },
          to_chat_id: { type: Type.STRING, description: "Destination chat_id." },
          message_id: { type: Type.INTEGER, description: "Message ID to forward or copy." },
          mode: { type: Type.STRING, enum: ["forward", "copy"], description: "'forward' (default) or 'copy'." }
        },
        required: ["from_chat_id", "to_chat_id", "message_id"]
      }
    },
    {
      name: "telegram_download_file",
      description: "Download a file/photo/voice/document from Telegram using its file_id (from telegram_get_updates) to ~/Downloads/MEERA_Telegram (or custom save_dir).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          file_id: { type: Type.STRING, description: "Telegram file_id." },
          save_dir: { type: Type.STRING, description: "Optional destination folder (supports ~/...)." },
          filename: { type: Type.STRING, description: "Optional output filename." }
        },
        required: ["file_id"]
      }
    },
    {
      name: "telegram_pin_message",
      description: "Pin a message, unpin a message, or unpin all messages in a Telegram chat/group.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          action: { type: Type.STRING, enum: ["pin", "unpin", "unpin_all"], description: "Action (default 'pin')." },
          message_id: { type: Type.INTEGER, description: "Required for 'pin', optional for 'unpin'." },
          disable_notification: { type: Type.BOOLEAN, description: "Silent pin (optional)." }
        },
        required: ["chat_id"]
      }
    },
    {
      name: "telegram_send_special",
      description: "Send a Telegram poll, location pin, contact card, or chat status indicator (typing / upload_photo / record_voice).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target Telegram chat_id or @username." },
          kind: { type: Type.STRING, enum: ["poll", "location", "contact", "chat_action"], description: "Type of special action." },
          question: { type: Type.STRING, description: "Poll question." },
          options: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Poll answer options (2-10)." },
          latitude: { type: Type.NUMBER, description: "Location latitude." },
          longitude: { type: Type.NUMBER, description: "Location longitude." },
          phone_number: { type: Type.STRING, description: "Contact phone number." },
          first_name: { type: Type.STRING, description: "Contact first name." },
          last_name: { type: Type.STRING, description: "Contact last name (optional)." },
          action: { type: Type.STRING, enum: ["typing", "upload_photo", "upload_document", "upload_video", "record_voice", "find_location"], description: "Chat action status." }
        },
        required: ["chat_id", "kind"]
      }
    },
    {
      name: "telegram_group_admin",
      description: "Manage Telegram group/channel admin actions: mute/unmute (restrict), ban, unban, create invite link, list admins, set title, or set description.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          chat_id: { type: Type.STRING, description: "Target group/channel chat_id or @username." },
          action: { type: Type.STRING, enum: ["mute", "unmute", "ban", "unban", "create_invite_link", "get_admins", "set_title", "set_description"] },
          user_id: { type: Type.INTEGER, description: "Target user_id (for mute/unmute/ban/unban)." },
          until_seconds: { type: Type.INTEGER, description: "Mute/ban duration in seconds (optional, 0 = permanent)." },
          title: { type: Type.STRING, description: "New group title (for set_title)." },
          description: { type: Type.STRING, description: "New group description (for set_description)." },
          link_name: { type: Type.STRING, description: "Optional invite link label." }
        },
        required: ["chat_id", "action"]
      }
    }
  ];
}

export async function executeTelegramExtraTool(
  toolName: string,
  args: Record<string, any>,
  botToken: string
): Promise<Record<string, any>> {
  const token = String(botToken || "").trim();
  if (!token) {
    return { ok: false, error: "TELEGRAM_BOT_API_TOKEN is missing in Telegram MCP config." };
  }

  switch (toolName) {
    case "telegram_get_updates": {
      const limit = Math.max(1, Math.min(50, Number(args?.limit || 15)));
      const res = await callTelegramJson(token, "getUpdates", { limit: 100, timeout: 0 });
      if (!res.ok) return { ok: false, error: res.error };
      const updates: any[] = Array.isArray(res.result) ? res.result : [];
      const slice = updates.slice(-limit);
      const formatted = slice.map((u: any) => {
        const msg = u.message || u.edited_message || u.channel_post || u.callback_query?.message;
        if (!msg) return { update_id: u.update_id, type: "other" };
        const from = msg.from || u.callback_query?.from;
        const photos = Array.isArray(msg.photo) ? msg.photo : [];
        const fileId =
          msg.document?.file_id ||
          msg.voice?.file_id ||
          msg.audio?.file_id ||
          msg.video?.file_id ||
          (photos.length > 0 ? photos[photos.length - 1]?.file_id : undefined);
        const textRaw = msg.text || msg.caption || u.callback_query?.data || "";
        return {
          update_id: u.update_id,
          chat_id: String(msg.chat?.id ?? ""),
          chat_title: msg.chat?.title || [msg.chat?.first_name, msg.chat?.last_name].filter(Boolean).join(" ") || msg.chat?.username || "",
          chat_type: msg.chat?.type || "",
          message_id: msg.message_id,
          from_id: from?.id,
          from_name: [from?.first_name, from?.last_name].filter(Boolean).join(" ") || from?.username || "",
          date: msg.date ? new Date(msg.date * 1000).toISOString() : undefined,
          text: textRaw ? wrapUntrustedData(String(textRaw).slice(0, 500), "telegram") : "",
          ...(fileId ? { file_id: fileId, file_name: msg.document?.file_name || msg.audio?.file_name || undefined } : {})
        };
      });
      if (args?.mark_read === true && updates.length > 0) {
        const nextOffset = Number(updates[updates.length - 1].update_id) + 1;
        await callTelegramJson(token, "getUpdates", { offset: nextOffset, limit: 1, timeout: 0 });
      }
      return {
        ok: true,
        direction: "incoming_from_user",
        note: "These are INCOMING messages sent TO the bot (NOT bot-sent messages). To delete messages MEERA sent, call telegram_delete_message(chat_id, delete_all_sent=true).",
        count: formatted.length,
        updates: formatted
      };
    }

    case "telegram_send_media": {
      return await uploadTelegramMedia({
        botToken: token,
        chatId: String(args?.chat_id || "").trim(),
        media: String(args?.media || "").trim(),
        kind: args?.kind || "auto",
        caption: typeof args?.caption === "string" ? args.caption : "",
        replyToMessageId: Number(args?.reply_to_message_id || 0) || undefined
      });
    }

    case "telegram_edit_message": {
      const chatId = String(args?.chat_id || "").trim();
      const text = String(args?.text || "");
      const msgId = Number(args?.message_id || 0) || getLastTelegramSentMsgId(chatId);
      if (!chatId || !text) return { ok: false, error: "chat_id and text are required." };
      if (!msgId) return { ok: false, error: "message_id is required (no recent sent message cached for this chat)." };
      const method = args?.is_caption ? "editMessageCaption" : "editMessageText";
      const body = args?.is_caption
        ? { chat_id: chatId, message_id: msgId, caption: text.slice(0, 1024) }
        : { chat_id: chatId, message_id: msgId, text: text.slice(0, 4096) };
      const res = await callTelegramJson(token, method, body);
      return res.ok ? { ok: true, method, chat_id: chatId, message_id: msgId } : { ok: false, error: res.error };
    }

    case "telegram_delete_message": {
      const chatId = String(args?.chat_id || "").trim();
      if (!chatId) return { ok: false, error: "chat_id is required." };
      const idsRaw = args?.delete_all_sent === true
        ? getAllTelegramSentMsgIds(chatId)
        : (Array.isArray(args?.message_ids) ? args.message_ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : []);
      if (args?.delete_all_sent === true && idsRaw.length === 0) {
        return {
          ok: false,
          error: "No tracked bot-sent message IDs found for this chat (messages sent before persistent tracking was enabled cannot be bulk-deleted via Bot API without their message_id)."
        };
      }
      if (idsRaw.length > 0) {
        const batch = idsRaw.slice(0, 100);
        const res = await callTelegramJson(token, "deleteMessages", { chat_id: chatId, message_ids: batch });
        if (res.ok) {
          removeTelegramSentMsgIds(chatId, batch);
          return { ok: true, deleted_for_everyone: true, deleted_count: batch.length, chat_id: chatId, message_ids: batch };
        }
        return { ok: false, error: res.error };
      }
      const msgId = Number(args?.message_id || 0) || getLastTelegramSentMsgId(chatId);
      if (!msgId) return { ok: false, error: "message_id is required (no recently sent Telegram message_id cached for this chat)." };
      const res = await callTelegramJson(token, "deleteMessage", { chat_id: chatId, message_id: msgId });
      if (res.ok) removeTelegramSentMsgIds(chatId, [msgId]);
      return res.ok ? { ok: true, deleted: true, deleted_for_everyone: true, chat_id: chatId, message_id: msgId } : { ok: false, chat_id: chatId, message_id: msgId, error: res.error };
    }

    case "telegram_react_message": {
      const chatId = String(args?.chat_id || "").trim();
      const msgId = Number(args?.message_id || 0);
      const emoji = String(args?.emoji || "").trim();
      if (!chatId || !msgId) return { ok: false, error: "chat_id and message_id are required." };
      const reaction = emoji ? [{ type: "emoji", emoji }] : [];
      const res = await callTelegramJson(token, "setMessageReaction", {
        chat_id: chatId,
        message_id: msgId,
        reaction,
        is_big: Boolean(args?.is_big)
      });
      return res.ok ? { ok: true, chat_id: chatId, message_id: msgId, emoji: emoji || "(cleared)" } : { ok: false, error: res.error };
    }

    case "telegram_forward_or_copy": {
      const fromChatId = String(args?.from_chat_id || "").trim();
      const toChatId = String(args?.to_chat_id || "").trim();
      const msgId = Number(args?.message_id || 0);
      const mode = String(args?.mode || "forward").toLowerCase();
      if (!fromChatId || !toChatId || !msgId) return { ok: false, error: "from_chat_id, to_chat_id, and message_id are required." };
      const method = mode === "copy" ? "copyMessage" : "forwardMessage";
      const res = await callTelegramJson(token, method, { chat_id: toChatId, from_chat_id: fromChatId, message_id: msgId });
      const newId = Number(res.result?.message_id || 0);
      if (res.ok && newId > 0) recordTelegramSentMsgId(toChatId, newId);
      return res.ok ? { ok: true, method, to_chat_id: toChatId, message_id: newId || undefined } : { ok: false, error: res.error };
    }

    case "telegram_download_file": {
      const fileId = String(args?.file_id || "").trim();
      if (!fileId) return { ok: false, error: "file_id is required." };
      const meta = await callTelegramJson(token, "getFile", { file_id: fileId });
      if (!meta.ok || !meta.result?.file_path) return { ok: false, error: meta.error || "Could not resolve Telegram file_path." };
      const tgFilePath = String(meta.result.file_path);
      const destDir = args?.save_dir ? path.resolve(expandLocalUserPath(String(args.save_dir))) : DEFAULT_DOWNLOAD_DIR;
      fs.mkdirSync(destDir, { recursive: true });
      const rawName = String(args?.filename || path.basename(tgFilePath) || `tg_${Date.now()}`).replace(/[<>:"/\\|?*]/g, "_");
      const outPath = path.join(destDir, rawName);
      const ctrl = new AbortController();
      const tmr = setTimeout(() => ctrl.abort(), 30000);
      try {
        const dl = await fetch(`${TG_API_BASE}/file/bot${token}/${tgFilePath}`, { signal: ctrl.signal });
        if (!dl.ok) return { ok: false, error: redactSecrets(`Download failed: HTTP ${dl.status}`) };
        const buf = Buffer.from(await dl.arrayBuffer());
        fs.writeFileSync(outPath, buf);
        return { ok: true, file_path: outPath, bytes: buf.length };
      } catch (err: any) {
        return { ok: false, error: redactSecrets(String(err?.message || err)) };
      } finally {
        clearTimeout(tmr);
      }
    }

    case "telegram_pin_message": {
      const chatId = String(args?.chat_id || "").trim();
      const action = String(args?.action || "pin").toLowerCase();
      if (!chatId) return { ok: false, error: "chat_id is required." };
      if (action === "unpin_all") {
        const res = await callTelegramJson(token, "unpinAllChatMessages", { chat_id: chatId });
        return res.ok ? { ok: true, action, chat_id: chatId } : { ok: false, error: res.error };
      }
      if (action === "unpin") {
        const body: Record<string, any> = { chat_id: chatId };
        if (args?.message_id) body.message_id = Number(args.message_id);
        const res = await callTelegramJson(token, "unpinChatMessage", body);
        return res.ok ? { ok: true, action, chat_id: chatId } : { ok: false, error: res.error };
      }
      const msgId = Number(args?.message_id || 0) || getLastTelegramSentMsgId(chatId);
      if (!msgId) return { ok: false, error: "message_id is required to pin." };
      const res = await callTelegramJson(token, "pinChatMessage", {
        chat_id: chatId,
        message_id: msgId,
        disable_notification: Boolean(args?.disable_notification)
      });
      return res.ok ? { ok: true, action: "pin", chat_id: chatId, message_id: msgId } : { ok: false, error: res.error };
    }

    case "telegram_send_special": {
      const chatId = String(args?.chat_id || "").trim();
      const kind = String(args?.kind || "").toLowerCase();
      if (!chatId || !kind) return { ok: false, error: "chat_id and kind are required." };
      if (kind === "poll") {
        const q = String(args?.question || "").trim();
        const opts = Array.isArray(args?.options) ? args.options.map((o) => String(o).trim()).filter(Boolean) : [];
        if (!q || opts.length < 2) return { ok: false, error: "Poll requires question and at least 2 options." };
        const res = await callTelegramJson(token, "sendPoll", { chat_id: chatId, question: q, options: opts.slice(0, 10) });
        const msgId = Number(res.result?.message_id || 0);
        if (res.ok && msgId > 0) recordTelegramSentMsgId(chatId, msgId);
        return res.ok ? { ok: true, kind, chat_id: chatId, message_id: msgId || undefined } : { ok: false, error: res.error };
      }
      if (kind === "location") {
        const lat = Number(args?.latitude);
        const lon = Number(args?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: false, error: "latitude and longitude are required." };
        const res = await callTelegramJson(token, "sendLocation", { chat_id: chatId, latitude: lat, longitude: lon });
        const msgId = Number(res.result?.message_id || 0);
        if (res.ok && msgId > 0) recordTelegramSentMsgId(chatId, msgId);
        return res.ok ? { ok: true, kind, chat_id: chatId, message_id: msgId || undefined } : { ok: false, error: res.error };
      }
      if (kind === "contact") {
        const phone = String(args?.phone_number || "").trim();
        const first = String(args?.first_name || "").trim();
        if (!phone || !first) return { ok: false, error: "phone_number and first_name are required." };
        const res = await callTelegramJson(token, "sendContact", {
          chat_id: chatId,
          phone_number: phone,
          first_name: first,
          ...(args?.last_name ? { last_name: String(args.last_name).trim() } : {})
        });
        const msgId = Number(res.result?.message_id || 0);
        if (res.ok && msgId > 0) recordTelegramSentMsgId(chatId, msgId);
        return res.ok ? { ok: true, kind, chat_id: chatId, message_id: msgId || undefined } : { ok: false, error: res.error };
      }
      if (kind === "chat_action") {
        const act = String(args?.action || "typing").trim();
        const res = await callTelegramJson(token, "sendChatAction", { chat_id: chatId, action: act });
        return res.ok ? { ok: true, kind, chat_id: chatId, action: act } : { ok: false, error: res.error };
      }
      return { ok: false, error: `Unknown kind '${kind}'.` };
    }

    case "telegram_group_admin": {
      const chatId = String(args?.chat_id || "").trim();
      const action = String(args?.action || "").toLowerCase();
      if (!chatId || !action) return { ok: false, error: "chat_id and action are required." };
      const userId = Number(args?.user_id || 0);
      const untilSec = Number(args?.until_seconds || 0);
      const untilDate = untilSec > 0 ? Math.floor(Date.now() / 1000) + untilSec : 0;

      if (action === "mute" || action === "unmute") {
        if (!userId) return { ok: false, error: "user_id is required." };
        const allowed = action === "unmute";
        const res = await callTelegramJson(token, "restrictChatMember", {
          chat_id: chatId,
          user_id: userId,
          permissions: {
            can_send_messages: allowed,
            can_send_audios: allowed,
            can_send_documents: allowed,
            can_send_photos: allowed,
            can_send_videos: allowed,
            can_send_other_messages: allowed,
            can_add_web_page_previews: allowed
          },
          ...(untilDate > 0 ? { until_date: untilDate } : {})
        });
        return res.ok ? { ok: true, action, chat_id: chatId, user_id: userId } : { ok: false, error: res.error };
      }
      if (action === "ban") {
        if (!userId) return { ok: false, error: "user_id is required." };
        const res = await callTelegramJson(token, "banChatMember", {
          chat_id: chatId,
          user_id: userId,
          ...(untilDate > 0 ? { until_date: untilDate } : {})
        });
        return res.ok ? { ok: true, action, chat_id: chatId, user_id: userId } : { ok: false, error: res.error };
      }
      if (action === "unban") {
        if (!userId) return { ok: false, error: "user_id is required." };
        const res = await callTelegramJson(token, "unbanChatMember", { chat_id: chatId, user_id: userId, only_if_banned: true });
        return res.ok ? { ok: true, action, chat_id: chatId, user_id: userId } : { ok: false, error: res.error };
      }
      if (action === "create_invite_link") {
        const res = await callTelegramJson(token, "createChatInviteLink", {
          chat_id: chatId,
          ...(args?.link_name ? { name: String(args.link_name).slice(0, 32) } : {})
        });
        return res.ok ? { ok: true, action, chat_id: chatId, invite_link: res.result?.invite_link } : { ok: false, error: res.error };
      }
      if (action === "get_admins") {
        const res = await callTelegramJson(token, "getChatAdministrators", { chat_id: chatId });
        if (!res.ok) return { ok: false, error: res.error };
        const admins = (Array.isArray(res.result) ? res.result : []).map((a: any) => ({
          user_id: a.user?.id,
          name: [a.user?.first_name, a.user?.last_name].filter(Boolean).join(" ") || a.user?.username || "",
          status: a.status
        }));
        return { ok: true, action, chat_id: chatId, admins };
      }
      if (action === "set_title") {
        const title = String(args?.title || "").trim();
        if (!title) return { ok: false, error: "title is required." };
        const res = await callTelegramJson(token, "setChatTitle", { chat_id: chatId, title: title.slice(0, 128) });
        return res.ok ? { ok: true, action, chat_id: chatId, title } : { ok: false, error: res.error };
      }
      if (action === "set_description") {
        const description = String(args?.description || "").trim();
        const res = await callTelegramJson(token, "setChatDescription", { chat_id: chatId, description: description.slice(0, 255) });
        return res.ok ? { ok: true, action, chat_id: chatId } : { ok: false, error: res.error };
      }
      return { ok: false, error: `Unknown admin action '${action}'.` };
    }

    default:
      return { ok: false, error: `Unknown Telegram extra tool '${toolName}'.` };
  }
}
