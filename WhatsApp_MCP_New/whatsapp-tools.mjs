import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const empty = { type: "object", properties: {} };
const appDir = path.dirname(fileURLToPath(import.meta.url));
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const required = (properties, keys) => ({ type: "object", properties, required: keys });

export const TOOL_DEFINITIONS = [
  ["whatsapp_status", "Get WhatsApp connection status.", empty],
  ["whatsapp_link_status", "Check whether WhatsApp is linked and ready.", empty],
  ["whatsapp_delink", "Log out and remove the saved WhatsApp session.", empty],
  ["whatsapp_list_chats", "List WhatsApp chats.", empty],
  ["whatsapp_get_chat_messages", "Get recent messages from a chat.", required({ chat_id: { type: "string" }, limit: { type: "integer" } }, ["chat_id"])],
  ["whatsapp_search_contacts", "Search WhatsApp contacts by name or number.", required({ query: { type: "string" } }, ["query"])],
  ["whatsapp_get_contact", "Get contact details.", required({ contact_id: { type: "string" } }, ["contact_id"])],
  ["whatsapp_send_message", "Send a WhatsApp text message.", required({ chat_id: { type: "string" }, message: { type: "string" } }, ["chat_id", "message"])],
  ["whatsapp_send_file", "Send a local file to a WhatsApp chat.", required({ chat_id: { type: "string" }, file_path: { type: "string" }, caption: { type: "string" } }, ["chat_id", "file_path"])],
  ["whatsapp_send_location", "Send a location pin.", required({ chat_id: { type: "string" }, latitude: { type: "number" }, longitude: { type: "number" }, description: { type: "string" } }, ["chat_id", "latitude", "longitude"])],
  ["whatsapp_mark_chat_read", "Mark a chat as read.", required({ chat_id: { type: "string" } }, ["chat_id"])],
  ["whatsapp_archive_chat", "Archive or unarchive a chat.", required({ chat_id: { type: "string" }, archive: { type: "boolean" } }, ["chat_id", "archive"])],
  ["whatsapp_mute_chat", "Mute or unmute a chat.", required({ chat_id: { type: "string" }, duration: { type: "string" } }, ["chat_id", "duration"])],
  ["whatsapp_get_unread_messages", "List chats with unread messages.", empty],
  ["whatsapp_get_group_info", "Get group metadata and participants.", required({ group_id: { type: "string" } }, ["group_id"])],
  ["whatsapp_add_group_member", "Add a participant to a group.", required({ group_id: { type: "string" }, contact_id: { type: "string" } }, ["group_id", "contact_id"])],
  ["whatsapp_remove_group_member", "Remove a participant from a group.", required({ group_id: { type: "string" }, contact_id: { type: "string" } }, ["group_id", "contact_id"])],
  ["whatsapp_leave_group", "Leave a WhatsApp group.", required({ group_id: { type: "string" } }, ["group_id"])],
  ["whatsapp_create_group", "Create a new WhatsApp group with a title and participant numbers or contact IDs.", required({ title: { type: "string" }, participants: { type: "array", items: { type: "string" } } }, ["title", "participants"])],
  ["whatsapp_delete_message", "Delete a WhatsApp message (for me or for everyone). Omit message_id to delete the latest sent message.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, for_everyone: { type: "boolean" } }, ["chat_id"])],
  ["whatsapp_edit_message", "Edit a previously sent WhatsApp message. Omit message_id to edit the latest sent message.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, new_text: { type: "string" } }, ["chat_id", "new_text"])],
  ["whatsapp_react_message", "React to a WhatsApp message with an emoji (empty string removes reaction). Omit message_id to react to the latest message.", required({ chat_id: { type: "string" }, message_id: { type: "string" }, emoji: { type: "string" } }, ["chat_id", "emoji"])],
  ["whatsapp_pin_chat", "Pin or unpin a WhatsApp chat.", required({ chat_id: { type: "string" }, pin: { type: "boolean" } }, ["chat_id"])],
  ["whatsapp_pin_message", "Pin or unpin a specific message inside a WhatsApp chat (omit message_id to target the latest message).", required({ chat_id: { type: "string" }, message_id: { type: "string" }, pin: { type: "boolean" }, duration_seconds: { type: "integer" } }, ["chat_id"])],
  ["whatsapp_set_group_subject", "Change the title/subject of a WhatsApp group.", required({ group_id: { type: "string" }, subject: { type: "string" } }, ["group_id", "subject"])],
  ["whatsapp_set_group_description", "Change the description of a WhatsApp group.", required({ group_id: { type: "string" }, description: { type: "string" } }, ["group_id", "description"])]
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));

const id = (value) => String(value || "").includes("@") ? String(value) : `${String(value || "").replace(/\D/g, "")}@c.us`;
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms))
  ]);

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

export async function executeWhatsAppTool(name, args = {}, client, state) {
  try {
    const status = JSON.parse(fsSync.readFileSync(path.join(appDir, ".mcp-status.json"), "utf8"));
    if (status.state) state = status.state;
  } catch {}
  if (name === "whatsapp_status" || name === "whatsapp_link_status") return text({ state, ready: state === "ready", qr_required: state === "qr_required" });
  if (name === "whatsapp_delink") {
    try { await Promise.race([client?.destroy(), new Promise((resolve) => setTimeout(resolve, 5000))]); } catch {}
    try { await fs.rm(path.join(appDir, ".wwebjs_auth"), { recursive: true, force: true }); } catch {}
    return text("WhatsApp was delinked. Start the server to create a new QR code.");
  }
  if (state !== "ready") return text(`WhatsApp is not ready. Current state: ${state}`);
  if (name === "whatsapp_list_chats") return text((await client.getChats()).slice(0, 100).map(c => ({ id: c.id._serialized, name: c.name, is_group: c.isGroup, unread: c.unreadCount })));
  if (name === "whatsapp_get_chat_messages") {
    const msgs = await withTimeout((await chat(client, args.chat_id)).fetchMessages({ limit: Math.min(Math.max(Number(args.limit) || 15, 1), 50) }), 6000, "fetchMessages");
    return text(msgs.map((m) => ({
      fromMe: !!m.fromMe,
      author: m.author || undefined,
      body: m.body || "",
      type: m.type || "chat",
      timestamp: m.timestamp ? new Date(m.timestamp * 1000).toISOString() : undefined
    })));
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
    const contacts = await withTimeout(client.getContacts(), 6000, "getContacts");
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
  if (name === "whatsapp_send_message") {
    const targetId = await resolveTargetChatId(args.chat_id);
    await withTimeout(client.sendMessage(targetId, args.message), 6000, "whatsapp_send_message");
    return text("Message sent.");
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
    try {
      const whatsappWeb = (await import("../node_modules/whatsapp-web.js/index.js")).default;
      const MessageMedia = whatsappWeb?.MessageMedia;
      if (!MessageMedia?.fromFilePath) return text("File send failed: WhatsApp media support is unavailable.");
      const media = MessageMedia.fromFilePath(resolvedPath);
      const targetId = await resolveTargetChatId(args.chat_id);
      await withTimeout(client.sendMessage(targetId, media, { caption: String(args.caption || "") }), 12000, "whatsapp_send_file");
      return text(`File sent: ${path.basename(resolvedPath)}`);
    } catch (error) {
      return text(`File send failed: ${error?.message || String(error)}`);
    }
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
    const unreadChats = chats.filter((c) => c.unreadCount > 0).slice(0, 10);
    const enriched = await Promise.all(unreadChats.map(async (c) => {
      const fetchLimit = Math.min(Math.max((c.unreadCount || 1) + 3, 6), 12);
      let recentMessages = [];
      try {
        const msgs = await withTimeout(c.fetchMessages({ limit: fetchLimit }), 4000, `fetchMessages(${c.id._serialized})`);
        recentMessages = msgs.map((m) => ({
          fromMe: !!m.fromMe,
          author: m.author || undefined,
          body: m.body || "",
          type: m.type || "chat",
          timestamp: m.timestamp ? new Date(m.timestamp * 1000).toISOString() : undefined
        }));
      } catch { }
      return {
        id: c.id._serialized,
        name: c.name,
        is_group: !!c.isGroup,
        unread: c.unreadCount,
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
        target = await resolveTargetChatId(client, p);
      } catch {
        target = id(p);
      }
      if (target.endsWith("@lid") && typeof client.getContactLidAndPhone === "function") {
        try {
          const info = await client.getContactLidAndPhone([target]);
          const pn = info?.[0]?.pn;
          if (pn) target = pn.includes("@") ? pn : `${pn.replace(/\D/g, "")}@c.us`;
        } catch {}
      }
      if (target.endsWith("@c.us") && typeof client.getNumberId === "function") {
        try {
          const numId = await client.getNumberId(target.replace(/@c\.us$/, ""));
          if (numId?._serialized) target = numId._serialized;
        } catch {}
      }
      participantIds.push(target);
    }
    const created = await client.createGroup(args.title, participantIds);
    return text(created);
  }
  if (name === "whatsapp_delete_message" || name === "whatsapp_edit_message" || name === "whatsapp_react_message" || name === "whatsapp_pin_message") {
    const targetChat = await chat(client, args.chat_id);
    const msgs = await targetChat.fetchMessages({ limit: 50 });
    let targetMsg = args.message_id
      ? msgs.find((m) => m.id?._serialized === args.message_id || m.id?.id === args.message_id || (m.id?.id && String(args.message_id).endsWith(m.id.id)))
      : null;
    if (!targetMsg && args.message_id) {
      const parsedTs = Date.parse(args.message_id);
      if (Number.isFinite(parsedTs)) {
        const targetSec = Math.floor(parsedTs / 1000);
        targetMsg = msgs.find((m) => Math.abs((m.timestamp || 0) - targetSec) <= 2);
      }
    }
    if (!targetMsg && (!args.message_id || Date.parse(args.message_id))) {
      if (name === "whatsapp_react_message") {
        targetMsg = msgs[msgs.length - 1];
      } else {
        targetMsg = [...msgs].reverse().find((m) => m.fromMe) || msgs[msgs.length - 1];
      }
    }
    if (!targetMsg) throw new Error(`Message '${args.message_id || "latest"}' not found in recent 50 messages of '${args.chat_id}'.`);
    if (name === "whatsapp_delete_message") {
      await targetMsg.delete(Boolean(args.for_everyone));
      return text(`Message deleted (${args.for_everyone ? "for everyone" : "for me"}).`);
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
    await targetMsg.react(String(args.emoji ?? ""));
    return text(args.emoji ? `Reacted with ${args.emoji}.` : "Reaction removed.");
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
  return text(`Unknown WhatsApp tool: ${name}`);
}
