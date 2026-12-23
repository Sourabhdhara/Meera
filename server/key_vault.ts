import crypto from "node:crypto";
import zlib from "node:zlib";
import { registerSensitiveValues } from "./safety";

export const BUNDLE_PREFIX_PORTABLE = "MEERA_KEYS_V1:";
export const BUNDLE_PREFIX_LOCKED = "MEERA_KEYS_P1:";

// Portable derivation secret for 1-paste MEERA_KEYS_V1 bundles when user chooses no custom passphrase.
const PORTABLE_VAULT_SECRET = "MEERA_V4_PORTABLE_KEY_VAULT_SECRET_2026";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

export interface KeySlotAssignment {
  index: number;
  mask: string;
  role: string;
}

export interface GeminiKeyPool {
  isBundle: boolean;
  keys: string[];
  voiceKey: string | undefined;
  workerKey: string | undefined;
  memoryKey: string | undefined;
  reserveKeys: string[];
  slots: KeySlotAssignment[];
}

export function maskApiKey(key: string): string {
  const clean = String(key || "").trim();
  if (!clean) return "";
  if (clean.length <= 10) return `${clean.slice(0, 3)}***${clean.slice(-2)}`;
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

export function isEncryptedKeyBundle(value: string | undefined | null): boolean {
  const clean = String(value || "").trim();
  return clean.startsWith(BUNDLE_PREFIX_PORTABLE) || clean.startsWith(BUNDLE_PREFIX_LOCKED);
}

export function parseRawApiKeyList(input: string | string[]): string[] {
  const parts = Array.isArray(input)
    ? input
    : String(input || "").split(/[\r\n,;|\s]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const clean = String(part || "").trim();
    if (!clean || isEncryptedKeyBundle(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase || PORTABLE_VAULT_SECRET, salt, KEY_BYTES);
}

export function buildSlotAssignments(keys: string[]): KeySlotAssignment[] {
  if (keys.length === 0) return [];
  if (keys.length === 1) {
    return [
      {
        index: 1,
        mask: maskApiKey(keys[0]),
        role: "Shared (Meera Live Voice + Qwen WhatsApp + Ben)"
      }
    ];
  }
  return keys.map((k, idx) => {
    let role = `Ben (Slot ${idx + 1} · Auto-Switch Engineer Pool)`;
    if (idx === 0) role = "Meera (Slot 1 · Fixed Live Voice)";
    else if (idx === 1) role = "Qwen (Slot 2 · Fixed WhatsApp Handler)";
    return { index: idx + 1, mask: maskApiKey(k), role };
  });
}

export function encryptKeyBundle(rawKeys: string[] | string, passphrase?: string): string {
  const keys = parseRawApiKeyList(rawKeys);
  if (keys.length === 0) {
    throw new Error("Provide at least one valid API key to encrypt.");
  }
  const cleanPass = String(passphrase || "").trim();
  const isLocked = cleanPass.length > 0;
  const prefix = isLocked ? BUNDLE_PREFIX_LOCKED : BUNDLE_PREFIX_PORTABLE;

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const derivedKey = deriveKey(isLocked ? cleanPass : PORTABLE_VAULT_SECRET, salt);

  const payloadJson = JSON.stringify({ v: 1, keys });
  const compressed = zlib.deflateSync(Buffer.from(payloadJson, "utf8"));

  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const packed = Buffer.concat([salt, iv, authTag, ciphertext]).toString("base64url");
  return `${prefix}${packed}`;
}

export function decryptKeyBundle(bundleString: string, passphrase?: string): string[] {
  const clean = String(bundleString || "").trim();
  const isLocked = clean.startsWith(BUNDLE_PREFIX_LOCKED);
  const isPortable = clean.startsWith(BUNDLE_PREFIX_PORTABLE);
  if (!isLocked && !isPortable) {
    throw new Error("Invalid Master Key format.");
  }

  const cleanPass = String(passphrase || "").trim();
  if (isLocked && !cleanPass) {
    throw new Error("Passphrase is required to unlock this Master Key.");
  }

  const encoded = clean.slice((isLocked ? BUNDLE_PREFIX_LOCKED : BUNDLE_PREFIX_PORTABLE).length);
  const raw = Buffer.from(encoded, "base64url");
  if (raw.length <= SALT_BYTES + IV_BYTES + 16) {
    throw new Error("Master Key bundle is corrupted or truncated.");
  }

  const salt = raw.subarray(0, SALT_BYTES);
  const iv = raw.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const authTag = raw.subarray(SALT_BYTES + IV_BYTES, SALT_BYTES + IV_BYTES + 16);
  const ciphertext = raw.subarray(SALT_BYTES + IV_BYTES + 16);

  const derivedKey = deriveKey(isLocked ? cleanPass : PORTABLE_VAULT_SECRET, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", derivedKey, iv);
  decipher.setAuthTag(authTag);

  let compressed: Buffer;
  try {
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(isLocked ? "Incorrect passphrase or corrupted Master Key." : "Failed to decrypt Master Key.");
  }

  const jsonText = zlib.inflateSync(compressed).toString("utf8");
  const parsed = JSON.parse(jsonText);
  if (!parsed || !Array.isArray(parsed.keys)) {
    throw new Error("Invalid decrypted Master Key payload.");
  }
  const keys = parseRawApiKeyList(parsed.keys);
  if (keys.length === 0) {
    throw new Error("Master Key contains no API keys.");
  }
  return keys;
}

export function resolveGeminiKeyPool(rawStoredOrInput: string | undefined | null, passphrase?: string): GeminiKeyPool {
  const clean = String(rawStoredOrInput || "").trim();
  if (!clean) {
    return {
      isBundle: false,
      keys: [],
      voiceKey: undefined,
      workerKey: undefined,
      memoryKey: undefined,
      reserveKeys: [],
      slots: []
    };
  }

  let keys: string[] = [];
  let isBundle = false;
  if (isEncryptedKeyBundle(clean)) {
    isBundle = true;
    keys = decryptKeyBundle(clean, passphrase);
  } else {
    keys = parseRawApiKeyList(clean);
    isBundle = keys.length > 1;
  }
  if (keys.length > 0) registerSensitiveValues(keys);

  const voiceKey = keys[0];
  const workerKey = keys.length >= 2 ? keys[1] : keys[0];
  const memoryKey = workerKey;
  const reserveKeys = keys.length >= 3 ? keys.slice(2) : [];

  return {
    isBundle,
    keys,
    voiceKey,
    workerKey,
    memoryKey,
    reserveKeys,
    slots: buildSlotAssignments(keys)
  };
}

export type GeminiApiErrorKind = "rpd_quota" | "rpm_quota" | "transient" | "auth" | "model_not_found" | "other";

export function classifyGeminiApiError(err: any): GeminiApiErrorKind {
  const msg = String(err?.message || err || "");
  if (/PerDay|RequestsPerDay|GenerateRequestsPerDay|daily|per\s+day|quota_limit_value["']?\s*:\s*["']?0\b/i.test(msg)) return "rpd_quota";
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests|PerMinute/i.test(msg)) return "rpm_quota";
  if (/API_KEY_INVALID|invalid api key|PERMISSION_DENIED|\b401\b|\b403\b/i.test(msg)) return "auth";
  if (/404|not found|is not supported/i.test(msg)) return "model_not_found";
  if (/\b500\b|\b502\b|\b503\b|\b504\b|UNAVAILABLE|INTERNAL|overloaded|high demand|fetch failed|ECONNRESET|ETIMEDOUT|timeout/i.test(msg)) {
    return "transient";
  }
  return "other";
}

export function getGeminiErrorCooldownMs(kind: GeminiApiErrorKind): number {
  if (kind === "rpd_quota" || kind === "auth" || kind === "model_not_found") return 30 * 60 * 1000;
  if (kind === "rpm_quota") return 65 * 1000;
  if (kind === "transient") return 15 * 1000;
  return 0;
}

interface MultiplexKeyState {
  lastUsedAt: number;
  holders: Set<string>;
  recentCallTimestamps: number[]; // sliding 60s window for RPM protection
  recentTokenEvents: Array<{ ts: number; tokens: number }>; // sliding 60s window for TPM protection
  dayCount: number; // activity count in current 24h PT reset window
  dayWindowId: string; // YYYY-MM-DD in Pacific Time (Gemini RPD reset zone)
  authCooldownUntil: number;
  modelCooldowns: Map<string, number>;
  modelCooldownKinds: Map<string, GeminiApiErrorKind>;
}

const getGeminiPacificDayId = (nowMs = Date.now()): string => {
  // Gemini free-tier RPD quotas reset at midnight Pacific Time (UTC-8 / UTC-7).
  return new Date(nowMs - 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
};

/**
 * Shared Quota-Optimal Lease-Based API Key Multiplexer across all MEERA brains & background tasks.
 * Priority when selecting among eligible (non-cooldown) keys:
 * 1) Never pick a key currently held by another brain/worker while any unheld key exists.
 * 2) Prefer keys with lowest recent RPM burst (0 calls in the last 60s beats hot keys).
 * 3) Prefer keys with lowest total activity in the current 24h reset window (equal RPD wear).
 * 4) Tie-break by oldest lastUsedAt (longest cooling / idle rest time).
 */
class GeminiKeyMultiplexer {
  private readonly states = new Map<string, MultiplexKeyState>();
  private readonly pinnedKeys = new Map<string, string>();

  private getKeyId(apiKey: string): string {
    return crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
  }

  getKeyIdForKey(apiKey: string): string {
    const clean = String(apiKey || "").trim();
    return clean ? this.getKeyId(clean) : "";
  }

  getPinnedKey(holderId: string): string | undefined {
    return this.pinnedKeys.get(holderId);
  }

  private getState(apiKey: string, now = Date.now()): MultiplexKeyState {
    const id = this.getKeyId(apiKey);
    const todayId = getGeminiPacificDayId(now);
    let st = this.states.get(id);
    if (!st) {
      st = {
        lastUsedAt: 0,
        holders: new Set<string>(),
        recentCallTimestamps: [],
        recentTokenEvents: [],
        dayCount: 0,
        dayWindowId: todayId,
        authCooldownUntil: 0,
        modelCooldowns: new Map<string, number>(),
        modelCooldownKinds: new Map<string, GeminiApiErrorKind>()
      };
      this.states.set(id, st);
    } else if (st.dayWindowId !== todayId) {
      st.dayWindowId = todayId;
      st.dayCount = 0;
    }
    return st;
  }

  private countRecentRpmCalls(st: MultiplexKeyState, now = Date.now()): number {
    const cutoff = now - 60 * 1000;
    while (st.recentCallTimestamps.length > 0 && st.recentCallTimestamps[0] < cutoff) {
      st.recentCallTimestamps.shift();
    }
    return st.recentCallTimestamps.length;
  }

  private countRecentTpmTokens(st: MultiplexKeyState, now = Date.now()): number {
    const cutoff = now - 60 * 1000;
    while (st.recentTokenEvents.length > 0 && st.recentTokenEvents[0].ts < cutoff) {
      st.recentTokenEvents.shift();
    }
    let total = 0;
    for (const ev of st.recentTokenEvents) total += ev.tokens;
    return total;
  }

  private recordActivity(st: MultiplexKeyState, now = Date.now()): void {
    const todayId = getGeminiPacificDayId(now);
    if (st.dayWindowId !== todayId) {
      st.dayWindowId = todayId;
      st.dayCount = 0;
    }
    st.lastUsedAt = now;
    st.dayCount += 1;
    st.recentCallTimestamps.push(now);
    if (st.recentCallTimestamps.length > 64) st.recentCallTimestamps.shift();
  }

  setPinnedHold(holderId: string, apiKey?: string | null): void {
    const prevKey = this.pinnedKeys.get(holderId);
    if (prevKey && prevKey !== apiKey) {
      const prevSt = this.getState(prevKey);
      prevSt.holders.delete(holderId);
    }
    const clean = String(apiKey || "").trim();
    if (!clean) {
      this.pinnedKeys.delete(holderId);
      return;
    }
    const now = Date.now();
    this.pinnedKeys.set(holderId, clean);
    const st = this.getState(clean, now);
    st.holders.add(holderId);
    this.recordActivity(st, now);
  }

  releaseHold(holderId: string, apiKey?: string | null): void {
    const clean = String(apiKey || "").trim();
    if (clean) {
      this.getState(clean).holders.delete(holderId);
      if (this.pinnedKeys.get(holderId) === clean) {
        this.pinnedKeys.delete(holderId);
      }
      return;
    }
    const prev = this.pinnedKeys.get(holderId);
    if (prev) {
      this.getState(prev).holders.delete(holderId);
      this.pinnedKeys.delete(holderId);
    }
    for (const st of this.states.values()) {
      st.holders.delete(holderId);
    }
  }

  isInCooldown(apiKey: string, model?: string, now = Date.now()): boolean {
    const st = this.getState(apiKey, now);
    if (st.authCooldownUntil > now) return true;
    if (model && (st.modelCooldowns.get(model) || 0) > now) return true;
    return false;
  }

  private countOtherHolders(apiKey: string, selfHolderId?: string): number {
    const holders = this.getState(apiKey).holders;
    if (!selfHolderId) return holders.size;
    let count = 0;
    for (const h of holders) {
      if (h !== selfHolderId && !h.startsWith(`${selfHolderId}:`)) count++;
    }
    return count;
  }

  rankCandidates(
    candidateKeys: string[],
    model?: string,
    selfHolderId?: string,
    respectCooldowns = true
  ): string[] {
    const unique = parseRawApiKeyList(candidateKeys);
    if (unique.length === 0) return [];
    const now = Date.now();
    const eligible = respectCooldowns
      ? unique.filter((k) => !this.isInCooldown(k, model, now))
      : unique;
    if (eligible.length === 0) return [];
    return eligible.sort((a, b) => {
      const aHeld = this.countOtherHolders(a, selfHolderId);
      const bHeld = this.countOtherHolders(b, selfHolderId);
      const aFreeBucket = aHeld === 0 ? 0 : 1;
      const bFreeBucket = bHeld === 0 ? 0 : 1;
      if (aFreeBucket !== bFreeBucket) return aFreeBucket - bFreeBucket;
      if (aHeld !== bHeld) return aHeld - bHeld;

      const stA = this.getState(a, now);
      const stB = this.getState(b, now);
      const tpmA = this.countRecentTpmTokens(stA, now);
      const tpmB = this.countRecentTpmTokens(stB, now);
      const hotTpmA = tpmA >= 18_000 ? 1 : 0;
      const hotTpmB = tpmB >= 18_000 ? 1 : 0;
      if (hotTpmA !== hotTpmB) return hotTpmA - hotTpmB;

      const rpmA = this.countRecentRpmCalls(stA, now);
      const rpmB = this.countRecentRpmCalls(stB, now);
      if (rpmA !== rpmB) return rpmA - rpmB;

      if (Math.abs(tpmA - tpmB) >= 2000) return tpmA - tpmB;
      if (stA.dayCount !== stB.dayCount) return stA.dayCount - stB.dayCount;
      return stA.lastUsedAt - stB.lastUsedAt;
    });
  }

  acquireSpecificLease(holderId: string, apiKey: string): () => void {
    const clean = String(apiKey || "").trim();
    if (!clean) return () => { };
    const now = Date.now();
    const st = this.getState(clean, now);
    st.holders.add(holderId);
    this.recordActivity(st, now);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      st.holders.delete(holderId);
    };
  }

  acquireFreeKey(
    holderId: string,
    candidateKeys: string[],
    model?: string
  ): { key: string; release: () => void } | null {
    let ranked = this.rankCandidates(candidateKeys, model, holderId, true);
    if (ranked.length === 0) {
      ranked = this.rankCandidates(candidateKeys, model, holderId, false);
    }
    const chosen = ranked[0];
    if (!chosen) return null;
    return {
      key: chosen,
      release: this.acquireSpecificLease(holderId, chosen)
    };
  }

  reportSuccess(apiKey: string, tokensUsed = 0): void {
    const clean = String(apiKey || "").trim();
    if (!clean) return;
    const now = Date.now();
    const st = this.getState(clean, now);
    st.lastUsedAt = now;
    const cleanTokens = Number(tokensUsed);
    if (Number.isFinite(cleanTokens) && cleanTokens > 0) {
      st.recentTokenEvents.push({ ts: now, tokens: Math.round(cleanTokens) });
      if (st.recentTokenEvents.length > 64) st.recentTokenEvents.shift();
    }
  }

  reportError(apiKey: string, model: string | undefined, err: any): { kind: GeminiApiErrorKind; cooldownMs: number } {
    const kind = classifyGeminiApiError(err);
    const cooldownMs = getGeminiErrorCooldownMs(kind);
    const clean = String(apiKey || "").trim();
    if (clean && cooldownMs > 0) {
      const st = this.getState(clean);
      const until = Date.now() + cooldownMs;
      // Only global auth errors (or calls without a model name) poison the entire key across all models.
      // Per-model RPD/RPM exhaustion stays isolated to that specific model so other models keep running.
      if (kind === "auth" || !model) {
        st.authCooldownUntil = Math.max(st.authCooldownUntil, until);
      }
      if (model) {
        st.modelCooldowns.set(model, Math.max(st.modelCooldowns.get(model) || 0, until));
        st.modelCooldownKinds.set(model, kind);
      }
    }
    return { kind, cooldownMs };
  }

  /**
   * Returns the minimum wait (ms) before a temporarily rate-limited/transient key+model becomes eligible,
   * ignoring hard auth / RPD / model_not_found blocks.
   */
  getShortestSoftRetryDelayMs(candidateKeys: string[], models: string[], now = Date.now()): number | null {
    const uniqueKeys = parseRawApiKeyList(candidateKeys);
    let minWait = Infinity;
    for (const key of uniqueKeys) {
      const st = this.getState(key, now);
      if (st.authCooldownUntil > now) continue;
      for (const m of models) {
        const until = st.modelCooldowns.get(m) || 0;
        const kind = st.modelCooldownKinds.get(m);
        if (until <= now) return 0;
        if (kind === "rpm_quota" || kind === "transient") {
          const remaining = until - now;
          if (remaining < minWait) minWait = remaining;
        }
      }
    }
    if (minWait === Infinity) return null;
    return Math.max(1000, minWait);
  }

  /**
   * Returns a quiet wait (ms) allowing all temporarily soft-limited (RPM/TPM/transient) keys
   * in the pool to cool down cleanly together, ignoring hard auth / RPD / model_not_found blocks.
   * Returns 0 if at least one key+model is immediately eligible; null if none are softly recoverable.
   */
  getQuietPoolResetDelayMs(candidateKeys: string[], models: string[], minFloorMs = 66_000, now = Date.now()): number | null {
    const uniqueKeys = parseRawApiKeyList(candidateKeys);
    let maxSoftWait = 0;
    let foundSoft = false;
    for (const key of uniqueKeys) {
      const st = this.getState(key, now);
      if (st.authCooldownUntil > now) continue;
      for (const m of models) {
        const until = st.modelCooldowns.get(m) || 0;
        const kind = st.modelCooldownKinds.get(m);
        if (until <= now) return 0;
        if (kind === "rpm_quota" || kind === "transient") {
          foundSoft = true;
          const remaining = until - now;
          if (remaining > maxSoftWait) maxSoftWait = remaining;
        }
      }
    }
    if (!foundSoft) return null;
    return Math.min(Math.max(maxSoftWait + 1500, minFloorMs), 92_000);
  }

  /**
   * Clears only short-lived soft cooldowns (RPM / transient), preserving RPD, auth, and model_not_found blocks.
   */
  clearSoftCooldowns(): void {
    for (const st of this.states.values()) {
      for (const [m, kind] of Array.from(st.modelCooldownKinds.entries())) {
        if (kind === "rpm_quota" || kind === "transient") {
          st.modelCooldowns.delete(m);
          st.modelCooldownKinds.delete(m);
        }
      }
    }
  }

  clearAllCooldowns(): void {
    for (const st of this.states.values()) {
      st.authCooldownUntil = 0;
      st.modelCooldowns.clear();
      st.modelCooldownKinds.clear();
    }
  }

  hasCooldowns(): boolean {
    const now = Date.now();
    for (const st of this.states.values()) {
      if (st.authCooldownUntil > now) return true;
      for (const until of st.modelCooldowns.values()) {
        if (until > now) return true;
      }
    }
    return false;
  }
}

export const keyMultiplexer = new GeminiKeyMultiplexer();
