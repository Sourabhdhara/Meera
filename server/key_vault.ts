import crypto from "node:crypto";
import zlib from "node:zlib";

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
