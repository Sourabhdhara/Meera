export const withTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    })
  ]);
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

export const serializeMessage = async (m) => {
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

export const isSystemPlaceholderMsg = (m) => ["e2e_notification", "notification_template", "gp2"].includes(String(m?.type || ""));
export const isRealWhatsAppMsg = (m) => !isSystemPlaceholderMsg(m) && m?.type !== "revoked" && (Boolean(extractMessageBodyText(m)) || Boolean(m?.hasMedia));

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

export const mergeDedupeMsgs = (lists) => {
  const map = new Map();
  for (const list of lists) {
    for (const m of (list || [])) {
      const key = m?.id?._serialized || `${m?.timestamp || 0}_${m?.fromMe}_${m?.body || ""}`;
      if (!map.has(key)) map.set(key, m);
    }
  }
  return Array.from(map.values()).sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0));
};
