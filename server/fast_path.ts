/**
 * Deterministic Fast-Path Router (~0.1s Zero-LLM Instant Workstation Execution)
 * Inspired by OpenUltron's local fast-path tier, adapted cleanly for MEERA:
 * - Parses unambiguous single-intent commands (volume, mute, brightness, media, lock, whitelisted apps)
 *   directly from live transcripts without waiting for an LLM functionCall round-trip.
 * - Strictly rejects questions, negations, conditionals, multi-step instructions, and non-owner speech.
 * - Returns canonical desktop tool + args + dedupe signature so server.ts can execute immediately,
 *   confirm completion directly to Meera, and prevent duplicate tool calls.
 */

export interface FastPathMatch {
  toolName: string;
  args: Record<string, any>;
  dedupeFamily: string;
  summaryLabel: string;
}

const QUESTION_RX =
  /[?？]|\b(?:kya|kitna|kitni|how|what|why|when|where|kaun|batao|bata|check|show|dekho|status)\b|(?:^|[\s,।.])(?:क्या|कितना|कितनी|कौन|कब|क्यों|कैसे|बताओ|बता|देखो|चेक)(?=$|[\s,।.!?])/iu;

const NEGATION_RX =
  /\b(?:mat|nahi|nhi|na|don't|dont|do\s+not|never|avoid|cancel)\b|(?:^|[\s,।.])(?:नहीं|मत|ना)(?=$|[\s,।.!?])/iu;

const MULTI_STEP_OR_CONDITIONAL_RX =
  /\b(?:agar|if|jab|baad|after|then|phir|uske|and\s+(?:open|close|play|pause|set|search)|aur\s+(?:open|close|play|pause|set|search|kholo|band))\b|(?:^|[\s,।.])(?:अगर|जब|बाद|फिर|उसके)(?=$|[\s,।.!?])/iu;

const FILLER_PREFIX_RX =
  /^(?:(?:hey|hi|ok|okay|please|plz|zara|ek\s+kaam\s+karo|sun|suno|meera|boss|haan|theek\s+hai|thik\s+hai|achha|chalo|हां|हाँ|अच्छा|ठीक\s+है|चलो|सुनो|मीरा|ज़रा|जरा|बॉस|प्लीज)\s*[,.।:;-]?\s*)+/iu;

const WHITELISTED_APPS: Array<{ rx: RegExp; appName: string; key: string; label: string }> = [
  { rx: /^(?:google\s+chrome|chrome|क्रोम)$/iu, appName: "chrome", key: "chrome", label: "Chrome" },
  { rx: /^(?:vs\s*code|vscode|visual\s+studio\s+code|वीएस\s*कोड)$/iu, appName: "vscode", key: "vscode", label: "VS Code" },
  { rx: /^(?:zcode|z\s*code)$/iu, appName: "zcode", key: "zcode", label: "ZCode" },
  { rx: /^(?:notepad|नोटपैड)$/iu, appName: "notepad", key: "notepad", label: "Notepad" },
  { rx: /^(?:calculator|calc|कैलकुलेटर)$/iu, appName: "calc", key: "calc", label: "Calculator" },
  { rx: /^(?:spotify|स्पॉटिफाई)$/iu, appName: "spotify", key: "spotify", label: "Spotify" },
  { rx: /^(?:settings|windows\s+settings|सेटिंग्स)$/iu, appName: "settings", key: "settings", label: "Settings" },
  { rx: /^(?:terminal|windows\s+terminal|cmd|command\s+prompt|टर्मिनल)$/iu, appName: "terminal", key: "terminal", label: "Terminal" },
  { rx: /^(?:powershell|पावरशेल)$/iu, appName: "powershell", key: "powershell", label: "PowerShell" },
  { rx: /^(?:task\s+manager|टास्क\s+मैनेजर)$/iu, appName: "taskmgr", key: "taskmgr", label: "Task Manager" },
  { rx: /^(?:file\s+explorer|explorer|एक्सप्लोरर|फाइल\s+एक्सप्लोरर)$/iu, appName: "explorer", key: "explorer", label: "File Explorer" },
  { rx: /^(?:microsoft\s+edge|edge|एज)$/iu, appName: "msedge", key: "msedge", label: "Edge" },
  { rx: /^(?:paint|ms\s*paint|पेंट)$/iu, appName: "mspaint", key: "mspaint", label: "Paint" }
];

function stripEdgeFillers(raw: string): string {
  let s = String(raw || "").trim().replace(/\s+/g, " ");
  for (let i = 0; i < 3; i++) {
    const next = s.replace(FILLER_PREFIX_RX, "").replace(/[.!।]+$/, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function stripTrailingPoliteWords(raw: string): string {
  return raw
    .replace(/\s*(?:please|plz|yaar|boss|meera|abhi|turant|jaldi|प्लीज|बॉस|अभी|जल्दी)+[.!।]*$/giu, "")
    .trim();
}

function resolveWhitelistedApp(rawTarget: string): { appName: string; key: string; label: string } | null {
  const cleaned = rawTarget
    .replace(/(?:को|का|की|app|application|window|ऐप|विंडो)\s*$/giu, "")
    .trim();
  if (!cleaned) return null;
  for (const entry of WHITELISTED_APPS) {
    if (entry.rx.test(cleaned)) return entry;
  }
  return null;
}

export function normalizeFastPathAppKey(rawName: string): string {
  const lower = String(rawName || "").trim().toLowerCase();
  if (!lower) return "";
  if (lower.includes("chrome")) return "chrome";
  if (lower.includes("zcode")) return "zcode";
  if (lower.includes("vscode") || lower.includes("vs code") || lower === "code" || lower === "code.exe") return "vscode";
  if (lower.includes("notepad")) return "notepad";
  if (lower.includes("calc")) return "calc";
  if (lower.includes("spotify")) return "spotify";
  if (lower.includes("setting")) return "settings";
  if (lower.includes("explorer")) return "explorer";
  if (lower.includes("edge")) return "msedge";
  if (lower.includes("paint")) return "mspaint";
  if (lower.includes("terminal") || lower === "cmd" || lower === "wt") return "terminal";
  if (lower.includes("powershell") || lower === "pwsh") return "powershell";
  if (lower.includes("task")) return "taskmgr";
  return lower.replace(/\.exe$/i, "");
}

/**
 * Returns the dedupe family for a Gemini desktop tool call so server.ts can skip
 * duplicate execution if Fast-Path already completed the same action just moments earlier.
 */
export function getFastPathDedupeFamilyForTool(toolName: string, args: Record<string, any> = {}): string | null {
  switch (toolName) {
    case "adjust_system_volume":
    case "set_system_volume": {
      const targetVal = args.level ?? args.delta ?? args.direction ?? args.action ?? "";
      return `volume:${String(targetVal).trim().toLowerCase()}`;
    }
    case "toggle_audio_mute":
      return `mute:${args.mute ?? ""}`;
    case "set_display_brightness": {
      const bVal = args.level ?? args.brightness ?? args.delta ?? args.direction ?? "";
      return `brightness:${String(bVal).trim().toLowerCase()}`;
    }
    case "control_media_playback": {
      const act = String(args.action || "").toLowerCase().trim();
      return act ? `media:${act}` : "media";
    }
    case "lock_workstation":
      return "lock";
    case "launch_application": {
      const k = normalizeFastPathAppKey(String(args.app_name || ""));
      return k ? `launch:${k}` : null;
    }
    case "close_application":
    case "close_window": {
      const k = normalizeFastPathAppKey(String(args.app_name || args.title_query || ""));
      return k ? `close:${k}` : null;
    }
    default:
      return null;
  }
}

export function matchFastPathCommand(rawTranscript: string): FastPathMatch | null {
  const raw = String(rawTranscript || "").replace(/\s+/g, " ").trim();
  if (raw.length < 4 || raw.length > 96) return null;
  if (QUESTION_RX.test(raw) || NEGATION_RX.test(raw) || MULTI_STEP_OR_CONDITIONAL_RX.test(raw)) {
    return null;
  }

  const text = stripTrailingPoliteWords(stripEdgeFillers(raw))
    .replace(/^(?:(?:system|pc|laptop|computer|master|सिस्टम|पीसी|कंप्यूटर|लैपटॉप)\s*(?:ki|ka|ke|की|का|के)\s+)/iu, "")
    .trim();
  if (text.length < 4) return null;

  // Never hijack mic mute requests or non-system stop commands like "ben band karo" / "kaam ruko".
  if (/\b(?:mic|microphone|माइक)\b/iu.test(text)) return null;

  // 1) System Audio Mute / Unmute (explicit mute/unmute words)
  if (/^(?:unmute(?:\s+(?:audio|volume|sound|system|pc))?(?:\s*(?:karo|kar\s*do|करो|कर\s*दो))?|आवा(?:ज़|ज)\s*(?:unmute|अन[- ]?म्यूट|चालू)\s*(?:करो|कर\s*दो)?|अन[- ]?म्यूट\s*(?:करो|कर\s*दो)?)$/iu.test(text)) {
    return {
      toolName: "toggle_audio_mute",
      args: { mute: false },
      dedupeFamily: "mute",
      summaryLabel: "System audio unmuted"
    };
  }
  if (/^(?:mute(?:\s+(?:audio|volume|sound|system|pc))?(?:\s*(?:karo|kar\s*do|करो|कर\s*दो))?|आवा(?:ज़|ज)\s*(?:mute|म्यूट|बंद)\s*(?:करो|कर\s*दो)?|म्यूट\s*(?:करो|कर\s*दो)?)$/iu.test(text)) {
    return {
      toolName: "toggle_audio_mute",
      args: { mute: true },
      dedupeFamily: "mute",
      summaryLabel: "System audio muted"
    };
  }

  // 2) Relative Volume Up / Down (with optional exact delta %, checked BEFORE absolute set)
  const volUpDeltaMatch =
    text.match(/^(?:increase|raise|turn\s+up)\s+(?:the\s+)?(?:system\s+|master\s+)?(?:volume|sound)\s+(?:by\s+)?(\d{1,2})\s*%?$/iu) ||
    text.match(/^(?:volume|awaaz|awaaj|awaj|sound|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:ko|को)?\s*(\d{1,2})\s*%?\s*(?:se|से)?\s*(?:up|louder|badha\s*do|badhao|badhana|tej\s*karo|tez\s*karo|तेज\s*करो|तेज़\s*करो|बढ़ा\s*दो|बढ़ाओ|बढ़ाना)$/iu);
  if (volUpDeltaMatch) {
    const amount = Math.max(2, Math.min(60, Number(volUpDeltaMatch[1])));
    return {
      toolName: "adjust_system_volume",
      args: { direction: "up", amount },
      dedupeFamily: "volume",
      summaryLabel: `Master volume increased by ${amount}%`
    };
  }

  const volDownDeltaMatch =
    text.match(/^(?:decrease|lower|reduce|turn\s+down)\s+(?:the\s+)?(?:system\s+|master\s+)?(?:volume|sound)\s+(?:by\s+)?(\d{1,2})\s*%?$/iu) ||
    text.match(/^(?:volume|awaaz|awaaj|awaj|sound|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:ko|को)?\s*(\d{1,2})\s*%?\s*(?:se|से)?\s*(?:down|lower|kam\s*karo|kam\s*kar\s*do|kam\s*karna|ghatao|ghata\s*do|ghatana|dheemi\s*karo|कम\s*करो|कम\s*कर\s*दो|कम\s*करना|घटाओ|घटा\s*दो|घटाना|धीमी\s*करो|धीमा\s*करो)$/iu);
  if (volDownDeltaMatch) {
    const amount = Math.max(2, Math.min(60, Number(volDownDeltaMatch[1])));
    return {
      toolName: "adjust_system_volume",
      args: { direction: "down", amount },
      dedupeFamily: "volume",
      summaryLabel: `Master volume decreased by ${amount}%`
    };
  }

  const volUpRx =
    /^(?:(?:increase|raise|turn\s+up|volume\s+up)\s*(?:the\s*)?(?:volume|sound)?|(?:volume|awaaz|awaaj|awaj|sound|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:thod[ai]\s*)?(?:up|high|louder|badha\s*do|badhao|badhana|tej\s*karo|tez\s*karo|ऊपर|तेज\s*करो|तेज़\s*करो|बढ़ा\s*दो|बढ़ाओ|बढ़ाना)|(?:थोड़ा|थोड़[ाी]|और)\s*(?:आवा(?:ज़|ज)|वॉल्यूम)\s*(?:बढ़ाओ|बढ़ा\s*दो|बढ़ाना|तेज़\s*करो))$/iu;
  if (volUpRx.test(text)) {
    return {
      toolName: "adjust_system_volume",
      args: { direction: "up", amount: 12 },
      dedupeFamily: "volume",
      summaryLabel: "Master volume increased by 12%"
    };
  }
  const volDownRx =
    /^(?:(?:decrease|lower|reduce|turn\s+down|volume\s+down)\s*(?:the\s*)?(?:volume|sound)?|(?:volume|awaaz|awaaj|awaj|sound|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:thod[ai]\s*)?(?:down|low|softer|kam\s*karo|kam\s*kar\s*do|kam\s*karna|ghatao|ghata\s*do|ghatana|dheemi\s*karo|नीचे|धीमी\s*करो|कम\s*करो|कम\s*कर\s*दो|कम\s*करना|घटाओ|घटा\s*दो|घटाना)|(?:थोड़ा|थोड़[ाी])\s*(?:आवा(?:ज़|ज)|वॉल्यूम)\s*(?:कम\s*करो|कम\s*कर\s*दो|कम\s*करना|घटाओ|घटा\s*दो|घटाना|धीमी\s*करो))$/iu;
  if (volDownRx.test(text)) {
    return {
      toolName: "adjust_system_volume",
      args: { direction: "down", amount: 12 },
      dedupeFamily: "volume",
      summaryLabel: "Master volume decreased by 12%"
    };
  }

  // 3) Set Exact Volume: "volume 60", "set volume to 45%", "आवाज़ 50% कर दो"
  const volSetMatch =
    text.match(/^(?:set\s+)?(?:system\s+|master\s+)?(?:volume|awaaz|awaaj|awaj|sound|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:to|at|level|par|ko|पे|पर|को)?\s*(\d{1,3})\s*%?(?:\s*(?:kar\s*do|karo|karna|कर\s*दो|करो|करना|रखो|set))?$/iu) ||
    text.match(/^(\d{1,3})\s*%?\s*(?:volume|awaaz|आवा(?:ज़|ज)|वॉल्यूम)\s*(?:kar\s*do|karo|set|कर\s*दो|करो)?$/iu);
  if (volSetMatch) {
    const level = Math.max(0, Math.min(100, Number(volSetMatch[1])));
    return {
      toolName: "set_system_volume",
      args: { level },
      dedupeFamily: "volume",
      summaryLabel: `Master volume set to ${level}%`
    };
  }

  // 4) Display Brightness
  const brightSetMatch = text.match(
    /^(?:set\s+)?(?:screen\s+|display\s+)?(?:brightness|रोशनी|ब्राइटनेस)\s*(?:to|at|level|par|ko|पे|पर|को)?\s*(\d{1,3})\s*%?(?:\s*(?:kar\s*do|karo|कर\s*दो|करो|रखो))?$/iu
  );
  if (brightSetMatch) {
    const level = Math.max(10, Math.min(100, Number(brightSetMatch[1])));
    return {
      toolName: "set_display_brightness",
      args: { level },
      dedupeFamily: "brightness",
      summaryLabel: `Display brightness set to ${level}%`
    };
  }
  if (/^(?:brightness|ब्राइटनेस)\s*(?:full|max|100%|फुल|मैक्स)\s*(?:kar\s*do|karo|कर\s*दो|करो)?$/iu.test(text)) {
    return {
      toolName: "set_display_brightness",
      args: { level: 100 },
      dedupeFamily: "brightness",
      summaryLabel: "Display brightness set to 100%"
    };
  }
  if (/^(?:brightness|ब्राइटनेस)\s*(?:low|min|minimum|कम|मिनिमम)\s*(?:kar\s*do|karo|कर\s*दो|करो)?$/iu.test(text)) {
    return {
      toolName: "set_display_brightness",
      args: { level: 25 },
      dedupeFamily: "brightness",
      summaryLabel: "Display brightness set to 25%"
    };
  }

  // 5) Media Playback (Pause / Play / Next / Previous) — strict media scope so "ruko"/"band karo" never mis-fires
  if (
    /^(?:pause(?:\s+(?:the\s*)?(?:song|music|video|track|media|playback|गाना|वीडियो))?(?:\s*(?:karo|kar\s*do|करो|कर\s*दो))?|(?:song|gaana|gana|music|video|track|media|गाना|वीडियो|म्यूजिक)\s*(?:pause|roko|rok\s*do|band\s*karo|पॉज़|रोको|रोक\s*दो)\s*(?:karo|kar\s*do|करो|कर\s*दो)?)$/iu.test(text)
  ) {
    return {
      toolName: "control_media_playback",
      args: { action: "pause" },
      dedupeFamily: "media:pause",
      summaryLabel: "Media playback paused"
    };
  }
  if (
    /^(?:(?:play|resume)\s+(?:the\s*)?(?:song|music|video|track|media|playback|गाना|वीडियो)|(?:song|gaana|gana|music|video|track|media|गाना|वीडियो|म्यूजिक)\s*(?:play|resume|chalao|chala\s*do|प्ले|चलाओ|चला\s*दो)\s*(?:karo|kar\s*do|करो|कर\s*दो)?)$/iu.test(text)
  ) {
    return {
      toolName: "control_media_playback",
      args: { action: "play" },
      dedupeFamily: "media:play",
      summaryLabel: "Media playback resumed/played"
    };
  }
  if (
    /^(?:(?:play\s+)?next\s+(?:song|track|video|music|गाना|ट्रैक|वीडियो)|(?:next|agla|अगला)\s+(?:song|gaana|gana|track|video|गाना|ट्रैक|वीडियो)\s*(?:chalao|lagao|play|karo|चलाओ|लगाओ)?)$/iu.test(text)
  ) {
    return {
      toolName: "control_media_playback",
      args: { action: "next" },
      dedupeFamily: "media:next",
      summaryLabel: "Skipped to next track"
    };
  }
  if (
    /^(?:(?:play\s+)?prev(?:ious)?\s+(?:song|track|video|music|गाना|ट्रैक|वीडियो)|(?:previous|pichla|पिछला)\s+(?:song|gaana|gana|track|video|गाना|ट्रैक|वीडियो)\s*(?:chalao|lagao|play|karo|चलाओ|लगाओ)?)$/iu.test(text)
  ) {
    return {
      toolName: "control_media_playback",
      args: { action: "previous" },
      dedupeFamily: "media:previous",
      summaryLabel: "Went back to previous track"
    };
  }

  // 6) Lock Workstation
  if (
    /^(?:lock\s+(?:the\s+)?(?:pc|computer|laptop|screen|workstation)|(?:pc|computer|laptop|screen|कंप्यूटर|लैपटॉप|स्क्रीन)\s*(?:lock|लॉक)\s*(?:karo|kar\s*do|करो|कर\s*दो)?)$/iu.test(text)
  ) {
    return {
      toolName: "lock_workstation",
      args: {},
      dedupeFamily: "lock",
      summaryLabel: "Workstation locked"
    };
  }

  // 7) Launch / Close Whitelisted Desktop Apps (strict clean phrase only)
  const strippedAction = stripTrailingPoliteWords(text);
  const openPrefixMatch = strippedAction.match(/^(?:open|launch|start|खोलो|खोल\s*दो|ओपन\s*करो)\s+(.+)$/iu);
  const openSuffixMatch = strippedAction.match(/^(.+?)\s+(?:open(?:\s*karo|\s*kar\s*do)?|launch(?:\s*karo)?|kholo|khol\s*do|chala\s*do|खोलो|खोल\s*दो|ओपन(?:\s*करो|\s*कर\s*दो)?)$/iu);
  if (openPrefixMatch || openSuffixMatch) {
    const candidate = (openPrefixMatch?.[1] || openSuffixMatch?.[1] || "").trim();
    const app = resolveWhitelistedApp(candidate);
    if (app) {
      return {
        toolName: "launch_application",
        args: { app_name: app.appName },
        dedupeFamily: `launch:${app.key}`,
        summaryLabel: `Launched ${app.label}`
      };
    }
  }

  const closePrefixMatch = strippedAction.match(/^(?:close|quit|exit|बंद\s*करो|बंद\s*कर\s*दो)\s+(.+)$/iu);
  const closeSuffixMatch = strippedAction.match(/^(.+?)\s+(?:close(?:\s*karo|\s*kar\s*do)?|quit|band\s*karo|band\s*kar\s*do|बंद\s*करो|बंद\s*कर\s*दो|क्लोज(?:\s*करो|\s*कर\s*दो)?)$/iu);
  if (closePrefixMatch || closeSuffixMatch) {
    const candidate = (closePrefixMatch?.[1] || closeSuffixMatch?.[1] || "").trim();
    const app = resolveWhitelistedApp(candidate);
    if (app) {
      return {
        toolName: "close_application",
        args: { app_name: app.appName },
        dedupeFamily: `close:${app.key}`,
        summaryLabel: `Closed ${app.label}`
      };
    }
  }

  return null;
}
