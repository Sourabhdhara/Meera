import type { Brain, ToolDescriptor } from "./types";
import { circuitOpen, isDisabled } from "./guards";

// Hand-tuned Hinglish / voice-ASR confusion map so typos & phonetic errors still hit.
const ASR_SYNONYMS: Record<string, string[]> = {
  behan: ["ben", "engineer", "code", "bug"],
  band: ["ben", "stop", "cancel"],
  coin: ["qwen", "whatsapp"],
  queen: ["qwen", "whatsapp"],
  kaun: ["qwen"],
  watsap: ["whatsapp"],
  watsapp: ["whatsapp"],
  whatsup: ["whatsapp"],
  gmal: ["gmail", "mail", "email"],
  male: ["mail", "gmail", "email"],
  email: ["gmail", "mail"],
  inbox: ["gmail", "mail"],
  yutube: ["youtube"],
  yt: ["youtube"],
  seat: ["sheet", "sheets", "spreadsheet"],
  dry: ["drive"],
  repo: ["github", "repository"],
  repos: ["github", "repository"],
  bhejo: ["send", "bhej"],
  bhejna: ["send", "bhej"],
  bhej: ["send"],
  parho: ["read", "padho", "list"],
  padho: ["read", "list"],
  kholo: ["open", "khol"],
  sunao: ["read", "list"],
  dekh: ["list", "check", "read"],
  dikhao: ["list", "show", "read"],
};

const HINGLISH_SUFFIX_RE = /(?:na|ne|ni|karo|do|de|dijiye|diya|raha|rahi|hun|hoon)$/i;

export interface PruneOptions {
  query: string;
  brain: Brain;
  tools: ToolDescriptor[];
  alwaysOnNames?: string[];
  stickyToolNames?: string[];
  maxTools?: number;
}

function tokenize(text: string): string[] {
  const raw = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/gi, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const out = new Set<string>();
  for (const tok of raw) {
    out.add(tok);
    if (tok.length > 4) {
      const stripped = tok.replace(HINGLISH_SUFFIX_RE, "");
      if (stripped.length >= 2) out.add(stripped);
    }
    const mapped = ASR_SYNONYMS[tok];
    if (mapped) {
      for (const m of mapped) out.add(m);
    }
  }
  return Array.from(out);
}

function charTrigrams(s: string): Set<string> {
  const clean = s.toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set<string>();
  if (clean.length < 3) {
    if (clean) out.add(clean);
    return out;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    out.add(clean.slice(i, i + 3));
  }
  return out;
}

function trigramOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const g of a) if (b.has(g)) hits += 1;
  return hits / Math.min(a.size, b.size);
}

/**
 * 4-layer recall-first Tool Pruner (0 LLM, <1ms):
 *  - Layer 0: Always-on core tools (memory, relay, find_tools)
 *  - Layer 1: Sticky tools used in the last 2-3 turns
 *  - Layer 2: Hinglish/ASR-normalized token + alias + char trigram scoring
 *  - Auto-skips disabled tools and open circuit breakers.
 */
export function pruneTools(opts: PruneOptions): ToolDescriptor[] {
  const maxTools = Math.max(4, opts.maxTools ?? 12);
  const alwaysOn = new Set(opts.alwaysOnNames ?? []);
  const sticky = new Set(opts.stickyToolNames ?? []);
  const queryLower = String(opts.query || "").toLowerCase();
  const queryTokens = tokenize(queryLower);
  const queryTrigrams = charTrigrams(queryLower);

  const eligible = opts.tools.filter(
    (t) => t.allowedBrains.includes(opts.brain) && !isDisabled(t.name) && !circuitOpen(t.name)
  );

  const selected = new Map<string, ToolDescriptor>();
  // Layer 0: always-on core
  for (const t of eligible) {
    if (alwaysOn.has(t.name)) selected.set(t.name, t);
  }
  // Layer 1: sticky tools (solves pronoun-only follow-ups like "usko bhej de")
  for (const t of eligible) {
    if (selected.size >= maxTools) break;
    if (sticky.has(t.name)) selected.set(t.name, t);
  }

  // Layer 2: scored ranking over name + category + description + Hinglish aliases
  const scored: Array<{ tool: ToolDescriptor; score: number }> = [];
  for (const t of eligible) {
    if (selected.has(t.name)) continue;
    let score = 0;
    const nameTokens = tokenize(`${t.name.replace(/_/g, " ")} ${t.category}`);
    const descTokens = tokenize(t.description);
    const aliasText = t.aliases.join(" ").toLowerCase();
    const aliasTokens = tokenize(aliasText);

    for (const alias of t.aliases) {
      if (alias && queryLower.includes(alias.toLowerCase())) {
        score += 6;
      }
    }
    for (const qt of queryTokens) {
      if (nameTokens.includes(qt)) score += 4;
      if (aliasTokens.includes(qt)) score += 3;
      if (descTokens.includes(qt)) score += 1.5;
    }
    score += trigramOverlap(queryTrigrams, charTrigrams(`${t.name} ${t.category} ${aliasText}`)) * 3;
    scored.push({ tool: t, score });
  }

  scored.sort((a, b) => b.score - a.score);
  for (const item of scored) {
    if (selected.size >= maxTools) break;
    if (item.score > 0) selected.set(item.tool.name, item.tool);
  }

  return Array.from(selected.values());
}
