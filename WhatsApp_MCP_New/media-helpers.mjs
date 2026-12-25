import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTimeout } from "./message-helpers.mjs";

export const WA_VOICE_TMP_DIR = path.join(os.tmpdir(), "meera-wa-voice");
export const WA_IMAGES_DEFAULT_DIR = path.join(os.homedir(), "Pictures", "MEERA_Images");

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

export const expandUserDir = (dirPath) => {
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
