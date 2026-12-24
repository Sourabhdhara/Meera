/**
 * MEERA Local Voice ID (Multi-Speaker Recognition & Owner Lock)
 * Ported & extended from OpenUltron's voice_id.py (WeSpeaker ResNet34, CC BY 4.0).
 *
 * Features:
 * - 100% offline local speaker embedding via onnxruntime-node (no cloud API / zero quota).
 * - Owner lock: only the enrolled owner can trigger MEERA by default.
 * - Multi-speaker relation registry: enroll family/friends (e.g. "Mummy", "Didi")
 *   from the immediately preceding voice clip or current utterance.
 * - Default policy for relations & unknown voices: MEERA blocks their audio from
 *   hitting Gemini Live so she never chats with them directly, while remembering
 *   who spoke recently so she can inform the owner aloud if asked.
 * - Explicit temporary guest access ("Mummy se baat karo" / "inko jawab do") with
 *   automatic timeout expiry and instant revoke ("sirf mujhse baat karo").
 * - Fail-open safety: if the model isn't downloaded or fails to load, everyone passes
 *   through normally so MEERA never goes deaf.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "./server_paths";

export const VOICE_ID_MODEL_URL =
  "https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/main/voxceleb_resnet34_LM.onnx";
export const VOICE_ID_MODEL_SHA256 =
  "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068";

const VOICE_ID_DIR = path.join(DATA_DIR, "voiceid");
export const VOICE_ID_MODEL_PATH = path.join(VOICE_ID_DIR, "voxceleb_resnet34_LM.onnx");
const VOICE_ID_STORE_PATH = path.join(VOICE_ID_DIR, "speakers.json");

const SAMPLE_RATE = 16000;
const FRAME_LEN = 400; // 25 ms @ 16 kHz
const FRAME_HOP = 160; // 10 ms @ 16 kHz
const FFT_SIZE = 512;
const NUM_MELS = 80;
const MIN_SPEECH_SECONDS = 0.75; // short clips ("stop", "ruko", "haan") pass through
const DEFAULT_OWNER_THRESHOLD = 0.30;
const DEFAULT_RELATION_THRESHOLD = 0.32;
const MAX_CLIP_SAMPLES = SAMPLE_RATE * 6; // keep up to 6 s per rolling clip

export interface StoredSpeaker {
  name: string;
  relation: string;
  samples: number;
  embedding: number[];
  updatedAt: string;
}

export interface VoiceIdStore {
  enabled: boolean;
  ownerThreshold: number;
  relationThreshold: number;
  owner: StoredSpeaker | null;
  relations: Record<string, StoredSpeaker>;
}

export interface GuestAccessState {
  allowed: boolean;
  speakerKey: string | null; // null or "anyone" means any speaker
  speakerName: string | null;
  expiresAt: number;
}

export interface HeardSpeakerEvent {
  kind: "owner" | "relation" | "unknown";
  name: string;
  relation: string;
  score: number;
  at: number;
}

export interface SpeakerMatchResult {
  kind: "owner" | "relation" | "unknown" | "too_short" | "inactive";
  score: number | null;
  ownerScore: number | null;
  speechSeconds?: number;
  name: string;
  relation: string;
  key: string | null;
}

// ---------------------------------------------------------------------------
// Pure-JS 512-pt Radix-2 Cooley-Tukey FFT & Kaldi 80-band log-mel fbank
// (matches OpenUltron voice_id.py / WeSpeaker ResNet34 input bit-for-bit)
// ---------------------------------------------------------------------------
const POVEY_WINDOW = (() => {
  const w = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i++) {
    w[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1)), 0.85);
  }
  return w;
})();

const MEL_BANK = (() => {
  const numBins = FFT_SIZE / 2; // 256
  const hzToMel = (f: number) => 1127.0 * Math.log(1.0 + f / 700.0);
  const melLow = hzToMel(20.0);
  const melHigh = hzToMel(SAMPLE_RATE / 2);
  const edges = new Float64Array(NUM_MELS + 2);
  for (let i = 0; i < NUM_MELS + 2; i++) {
    edges[i] = melLow + ((melHigh - melLow) * i) / (NUM_MELS + 1);
  }
  const bins = new Float64Array(numBins);
  for (let k = 0; k < numBins; k++) {
    bins[k] = hzToMel((k * SAMPLE_RATE) / FFT_SIZE);
  }
  // Flat [NUM_MELS * numBins] bank
  const bank = new Float32Array(NUM_MELS * numBins);
  for (let m = 0; m < NUM_MELS; m++) {
    const lo = edges[m];
    const mid = edges[m + 1];
    const hi = edges[m + 2];
    const off = m * numBins;
    for (let k = 0; k < numBins; k++) {
      const up = (bins[k] - lo) / (mid - lo);
      const down = (hi - bins[k]) / (hi - mid);
      const val = Math.max(0, Math.min(up, down));
      bank[off + k] = val;
    }
  }
  return bank;
})();

const FFT_BITREV = (() => {
  const rev = new Uint16Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return rev;
})();

function fftPower512(frame512: Float64Array, re: Float64Array, im: Float64Array, powerOut: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    re[i] = frame512[FFT_BITREV[i]];
    im[i] = 0;
  }
  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < FFT_SIZE; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wlenRe - curIm * wlenIm;
        curIm = curRe * wlenIm + curIm * wlenRe;
        curRe = nextRe;
      }
    }
  }
  const numBins = FFT_SIZE / 2;
  for (let k = 0; k < numBins; k++) {
    powerOut[k] = re[k] * re[k] + im[k] * im[k];
  }
}

export function computeKaldiFbank(audio: Float32Array): { data: Float32Array; frames: number } {
  const numFrames = 1 + Math.floor((audio.length - FRAME_LEN) / FRAME_HOP);
  if (numFrames <= 0) {
    return { data: new Float32Array(0), frames: 0 };
  }
  const feats = new Float32Array(numFrames * NUM_MELS);
  const frameBuf = new Float64Array(FRAME_LEN);
  const padded = new Float64Array(FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const power = new Float64Array(FFT_SIZE / 2);
  const numBins = FFT_SIZE / 2;

  for (let f = 0; f < numFrames; f++) {
    const start = f * FRAME_HOP;
    let mean = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      const s = audio[start + i] * 32768.0;
      frameBuf[i] = s;
      mean += s;
    }
    mean /= FRAME_LEN;
    for (let i = 0; i < FRAME_LEN; i++) frameBuf[i] -= mean;
    for (let i = FRAME_LEN - 1; i >= 1; i--) {
      frameBuf[i] -= 0.97 * frameBuf[i - 1];
    }
    frameBuf[0] *= 0.03;

    padded.fill(0);
    for (let i = 0; i < FRAME_LEN; i++) padded[i] = frameBuf[i] * POVEY_WINDOW[i];
    fftPower512(padded, re, im, power);

    const outOff = f * NUM_MELS;
    for (let m = 0; m < NUM_MELS; m++) {
      const bOff = m * numBins;
      let energy = 0;
      for (let k = 0; k < numBins; k++) {
        energy += power[k] * MEL_BANK[bOff + k];
      }
      feats[outOff + m] = Math.log(Math.max(energy, 1.19e-7));
    }
  }

  // Per-mel-band mean normalization (CMN)
  for (let m = 0; m < NUM_MELS; m++) {
    let sum = 0;
    for (let f = 0; f < numFrames; f++) sum += feats[f * NUM_MELS + m];
    const bandMean = sum / numFrames;
    for (let f = 0; f < numFrames; f++) feats[f * NUM_MELS + m] -= bandMean;
  }

  return { data: feats, frames: numFrames };
}

export function pcm16Base64ToFloat32(b64: string, inputRate = SAMPLE_RATE): Float32Array {
  const buf = Buffer.from(b64, "base64");
  const sampleCount = Math.floor(buf.byteLength / 2);
  const raw = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    raw[i] = buf.readInt16LE(i * 2) / 32768.0;
  }
  if (!inputRate || inputRate === SAMPLE_RATE || sampleCount === 0) return raw;
  const outLen = Math.max(1, Math.round((sampleCount * SAMPLE_RATE) / inputRate));
  const resampled = new Float32Array(outLen);
  const ratio = sampleCount / outLen;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = raw[Math.min(idx, sampleCount - 1)];
    const s1 = raw[Math.min(idx + 1, sampleCount - 1)];
    resampled[i] = s0 + (s1 - s0) * frac;
  }
  return resampled;
}

export function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Estimates active speech duration using 20 ms frame RMS > 15% of loudest frame
 * (same approach as OpenUltron's voice_id._speech_seconds).
 */
export function estimateSpeechSeconds(audio: Float32Array): number {
  const frameLen = 320; // 20 ms @ 16 kHz
  const numFrames = Math.floor(audio.length / frameLen);
  if (numFrames <= 0) return 0;
  const rms = new Float64Array(numFrames);
  let maxRms = 0;
  for (let f = 0; f < numFrames; f++) {
    let sumSq = 0;
    const off = f * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const s = audio[off + i];
      sumSq += s * s;
    }
    const r = Math.sqrt(sumSq / frameLen);
    rms[f] = r;
    if (r > maxRms) maxRms = r;
  }
  if (maxRms <= 0.004) return 0; // silence / very quiet room hum
  const thresh = 0.15 * maxRms;
  let active = 0;
  for (let f = 0; f < numFrames; f++) {
    if (rms[f] > thresh) active++;
  }
  return active * 0.02;
}

function l2Normalize(vec: ArrayLike<number>): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq) || 1;
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function dotProduct(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

function normalizeSpeakerKey(label: string): string {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "speaker";
}

function createDefaultStore(): VoiceIdStore {
  return {
    enabled: false,
    ownerThreshold: DEFAULT_OWNER_THRESHOLD,
    relationThreshold: DEFAULT_RELATION_THRESHOLD,
    owner: null,
    relations: {}
  };
}

class VoiceIdManager {
  private store: VoiceIdStore = createDefaultStore();
  private ort: any = null;
  private session: any = null;
  private sessionLoading: Promise<any> | null = null;
  private downloading: Promise<{ ok: boolean; error?: string; path?: string }> | null = null;
  private lastLoadError: string | null = null;

  private guestAccess: GuestAccessState = {
    allowed: false,
    speakerKey: null,
    speakerName: null,
    expiresAt: 0
  };
  private lastHeardSpeaker: HeardSpeakerEvent | null = null;
  private lastSpeakerClips: { current: Float32Array[]; previousNonOwner: Float32Array[]; previousAny: Float32Array[] } = {
    current: [],
    previousNonOwner: [],
    previousAny: []
  };
  private recentUtterances: Array<{ audio: Float32Array; wasOwner: boolean; at: number }> = [];

  constructor() {
    this.loadStore();
  }

  private loadStore(): void {
    try {
      if (!fs.existsSync(VOICE_ID_STORE_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(VOICE_ID_STORE_PATH, "utf8"));
      this.store = {
        enabled: Boolean(parsed?.enabled),
        ownerThreshold: typeof parsed?.ownerThreshold === "number" ? parsed.ownerThreshold : DEFAULT_OWNER_THRESHOLD,
        relationThreshold: typeof parsed?.relationThreshold === "number" ? parsed.relationThreshold : DEFAULT_RELATION_THRESHOLD,
        owner: parsed?.owner?.embedding?.length ? parsed.owner : null,
        relations: parsed?.relations && typeof parsed.relations === "object" ? parsed.relations : {}
      };
    } catch {
      this.store = createDefaultStore();
    }
  }

  private saveStore(): void {
    try {
      fs.mkdirSync(VOICE_ID_DIR, { recursive: true });
      fs.writeFileSync(VOICE_ID_STORE_PATH, JSON.stringify(this.store, null, 2), "utf8");
    } catch (err: any) {
      console.error("[VoiceID] Failed to save speakers.json:", err?.message || err);
    }
  }

  isModelDownloaded(): boolean {
    try {
      return fs.existsSync(VOICE_ID_MODEL_PATH) && fs.statSync(VOICE_ID_MODEL_PATH).size > 1_000_000;
    } catch {
      return false;
    }
  }

  isActive(): boolean {
    return Boolean(this.store.enabled && this.store.owner && this.isModelDownloaded());
  }

  hasOwner(): boolean {
    return Boolean(this.store.owner);
  }

  getActiveGuestAccess(): GuestAccessState {
    if (this.guestAccess.allowed && Date.now() > this.guestAccess.expiresAt) {
      this.guestAccess = { allowed: false, speakerKey: null, speakerName: null, expiresAt: 0 };
    }
    return { ...this.guestAccess };
  }

  setGuestAccess(allowed: boolean, speaker?: string, durationSeconds = 120): GuestAccessState {
    if (!allowed) {
      this.guestAccess = { allowed: false, speakerKey: null, speakerName: null, expiresAt: 0 };
      return { ...this.guestAccess };
    }
    const clean = String(speaker || "").trim();
    const isAnyone = !clean || /^(?:anyone|any|someone|guest|koi bhi|ye|inse|isse|inko|unse)$/i.test(clean);
    const key = isAnyone ? "anyone" : normalizeSpeakerKey(clean);
    const matchedRel = !isAnyone ? this.store.relations[key] : null;
    const ttlMs = Math.max(15, Math.min(1800, Number(durationSeconds) || 120)) * 1000;
    this.guestAccess = {
      allowed: true,
      speakerKey: key,
      speakerName: matchedRel ? matchedRel.name : (isAnyone ? "Guest" : clean),
      expiresAt: Date.now() + ttlMs
    };
    return { ...this.guestAccess };
  }

  isGuestAllowedForMatch(match: SpeakerMatchResult): boolean {
    const g = this.getActiveGuestAccess();
    if (!g.allowed) return false;
    if (g.speakerKey === "anyone") return true;
    if (match.kind === "relation" && match.key && g.speakerKey) {
      if (match.key === g.speakerKey) return true;
      // Allow fuzzy match by relation name (e.g. "mother" vs "mummy")
      const relLower = match.relation.toLowerCase();
      const nameLower = match.name.toLowerCase();
      return relLower === g.speakerKey || nameLower === g.speakerKey;
    }
    return false;
  }

  recordHeardSpeaker(ev: HeardSpeakerEvent): void {
    this.lastHeardSpeaker = ev;
  }

  getLastHeardSpeaker(maxAgeMs = 120_000): HeardSpeakerEvent | null {
    if (!this.lastHeardSpeaker) return null;
    if (Date.now() - this.lastHeardSpeaker.at > maxAgeMs) return null;
    return { ...this.lastHeardSpeaker };
  }

  captureClipChunk(pcm16k: Float32Array): void {
    if (pcm16k.length === 0) return;
    this.lastSpeakerClips.current.push(pcm16k);
    let total = 0;
    for (let i = this.lastSpeakerClips.current.length - 1; i >= 0; i--) {
      total += this.lastSpeakerClips.current[i].length;
      if (total > MAX_CLIP_SAMPLES) {
        this.lastSpeakerClips.current = this.lastSpeakerClips.current.slice(i);
        break;
      }
    }
  }

  finalizeUtteranceClip(wasOwner: boolean): Float32Array {
    const merged = concatFloat32(this.lastSpeakerClips.current);
    if (merged.length >= SAMPLE_RATE * 0.6) {
      const trimmed = merged.slice(Math.max(0, merged.length - MAX_CLIP_SAMPLES));
      this.lastSpeakerClips.previousAny = [trimmed];
      if (!wasOwner) {
        this.lastSpeakerClips.previousNonOwner = [trimmed];
      }
      this.recentUtterances.push({ audio: trimmed, wasOwner, at: Date.now() });
      const cutoff = Date.now() - 90_000;
      this.recentUtterances = this.recentUtterances
        .filter((u) => u.at >= cutoff)
        .slice(-10);
    }
    this.lastSpeakerClips.current = [];
    return merged;
  }

  /**
   * Returns a candidate embedding for enrolling a relation while actively filtering out:
   * - the owner's voice (so the owner's "ye meri Didi hai" never poisons Didi's voiceprint)
   * - any other already-enrolled relation's voice (so Mummy's voice never mixes into Didi)
   * Also checks sliding 1.2s windows inside long clips to extract only the pure new speaker.
   */
  async pickPureRelationEmbedding(
    targetName: string,
    preferredSource: "current_utterance" | "previous_speaker" = "previous_speaker"
  ): Promise<{ ok: boolean; embedding?: number[]; error?: string; skippedVoices?: string[]; usedWindowFilter?: boolean }> {
    const targetKey = normalizeSpeakerKey(targetName);
    const cur = concatFloat32(this.lastSpeakerClips.current);
    const candidates: Float32Array[] = [];

    if (preferredSource === "previous_speaker") {
      for (let i = this.recentUtterances.length - 1; i >= 0; i--) {
        candidates.push(this.recentUtterances[i].audio);
      }
      if (estimateSpeechSeconds(cur) >= MIN_SPEECH_SECONDS) candidates.push(cur);
    } else {
      if (estimateSpeechSeconds(cur) >= MIN_SPEECH_SECONDS) candidates.push(cur);
      for (let i = this.recentUtterances.length - 1; i >= 0; i--) {
        candidates.push(this.recentUtterances[i].audio);
      }
    }

    const skippedVoices = new Set<string>();
    const isRejectedByKnownSpeakers = (emb: number[]): string | null => {
      if (this.store.owner?.embedding?.length) {
        const ownerScore = dotProduct(emb, this.store.owner.embedding);
        if (ownerScore >= this.store.ownerThreshold) {
          return this.store.owner.name || "Owner";
        }
      }
      const existingTarget = this.store.relations[targetKey];
      const targetScore = existingTarget?.embedding?.length ? dotProduct(emb, existingTarget.embedding) : -1;
      for (const [k, rel] of Object.entries(this.store.relations)) {
        if (k === targetKey || !rel?.embedding?.length) continue;
        const sc = dotProduct(emb, rel.embedding);
        if (sc >= this.store.relationThreshold && sc > targetScore + 0.05) {
          return rel.name;
        }
      }
      return null;
    };

    for (const clip of candidates) {
      if (estimateSpeechSeconds(clip) < MIN_SPEECH_SECONDS) continue;

      // Fast path: full clip is already pure (not owner, not another known relation)
      const fullEmb = await this.embed(clip);
      const rejectWhole = isRejectedByKnownSpeakers(fullEmb);
      if (!rejectWhole) {
        return { ok: true, embedding: fullEmb, skippedVoices: Array.from(skippedVoices), usedWindowFilter: false };
      }

      // If clip is long (>= 2.0s), try sliding 1.2s windows to isolate only the new person's segment
      if (clip.length >= SAMPLE_RATE * 2.0) {
        const winLen = Math.floor(SAMPLE_RATE * 1.2);
        const hopLen = Math.floor(SAMPLE_RATE * 0.5);
        const pureWindowEmbs: number[][] = [];
        for (let off = 0; off + winLen <= clip.length; off += hopLen) {
          const win = clip.subarray(off, off + winLen);
          if (estimateSpeechSeconds(win) < MIN_SPEECH_SECONDS) continue;
          const wEmb = await this.embed(win);
          if (!isRejectedByKnownSpeakers(wEmb)) {
            pureWindowEmbs.push(wEmb);
          }
        }
        if (pureWindowEmbs.length > 0) {
          const dim = pureWindowEmbs[0].length;
          const mean = new Array<number>(dim).fill(0);
          for (const e of pureWindowEmbs) {
            for (let i = 0; i < dim; i++) mean[i] += e[i];
          }
          for (let i = 0; i < dim; i++) mean[i] /= pureWindowEmbs.length;
          return { ok: true, embedding: l2Normalize(mean), skippedVoices: Array.from(skippedVoices), usedWindowFilter: true };
        }
      }

      skippedVoices.add(rejectWhole);
    }

    if (skippedVoices.size > 0) {
      return {
        ok: false,
        skippedVoices: Array.from(skippedVoices),
        error: `Refused to mix voices: recent clip(s) matched already-known speaker(s) (${Array.from(skippedVoices).join(", ")}). Ask '${targetName}' to speak alone for 1-2 seconds, then try again.`
      };
    }
    return { ok: false, error: "No recent clear voice clip (need >=1s speech). Ask the person to speak a short sentence first." };
  }

  /**
   * Enrolls a relation using a pre-filtered pure embedding (anti-mix safe).
   */
  enrollRelationEmbedding(
    emb: number[],
    name: string,
    relation = "family"
  ): { ok: boolean; key?: string; samples?: number; error?: string } {
    const cleanName = String(name || "").trim();
    if (!cleanName) return { ok: false, error: "Speaker name/label is required." };
    const key = normalizeSpeakerKey(cleanName);
    const existing = this.store.relations[key];
    if (existing && existing.embedding.length === emb.length) {
      const n = existing.samples;
      const blended = emb.map((v, i) => (existing.embedding[i] * n + v) / (n + 1));
      this.store.relations[key] = {
        name: cleanName,
        relation: String(relation || existing.relation).trim() || "family",
        samples: n + 1,
        embedding: l2Normalize(blended),
        updatedAt: new Date().toISOString()
      };
    } else {
      this.store.relations[key] = {
        name: cleanName,
        relation: String(relation || "family").trim() || "family",
        samples: 1,
        embedding: l2Normalize(emb),
        updatedAt: new Date().toISOString()
      };
    }
    this.saveStore();
    return { ok: true, key, samples: this.store.relations[key].samples };
  }

  getRecentClipForEnrollment(source: "current_utterance" | "previous_speaker" = "current_utterance"): Float32Array | null {
    const cur = concatFloat32(this.lastSpeakerClips.current);
    const prevNonOwner = concatFloat32(this.lastSpeakerClips.previousNonOwner);
    const prevAny = concatFloat32(this.lastSpeakerClips.previousAny);

    if (source === "previous_speaker") {
      if (estimateSpeechSeconds(prevNonOwner) >= MIN_SPEECH_SECONDS) return prevNonOwner;
      if (estimateSpeechSeconds(prevAny) >= MIN_SPEECH_SECONDS) return prevAny;
      if (estimateSpeechSeconds(cur) >= MIN_SPEECH_SECONDS) return cur;
      return null;
    }
    if (estimateSpeechSeconds(cur) >= MIN_SPEECH_SECONDS) return cur;
    if (estimateSpeechSeconds(prevAny) >= MIN_SPEECH_SECONDS) return prevAny;
    return null;
  }

  setEnabled(enabled: boolean): VoiceIdStore {
    this.store.enabled = Boolean(enabled);
    this.saveStore();
    return this.store;
  }

  forgetOwner(): boolean {
    const had = Boolean(this.store.owner);
    this.store.owner = null;
    this.store.enabled = false;
    this.saveStore();
    return had;
  }

  forgetRelation(label: string): boolean {
    const key = normalizeSpeakerKey(label);
    if (!this.store.relations[key]) {
      // Try matching by display name or relation
      const targetLower = String(label || "").trim().toLowerCase();
      const foundKey = Object.keys(this.store.relations).find(
        (k) => this.store.relations[k].name.toLowerCase() === targetLower || this.store.relations[k].relation.toLowerCase() === targetLower
      );
      if (!foundKey) return false;
      delete this.store.relations[foundKey];
      this.saveStore();
      return true;
    }
    delete this.store.relations[key];
    this.saveStore();
    return true;
  }

  getStatus() {
    const g = this.getActiveGuestAccess();
    const last = this.getLastHeardSpeaker();
    return {
      modelDownloaded: this.isModelDownloaded(),
      modelDownloading: Boolean(this.downloading),
      modelPath: VOICE_ID_MODEL_PATH,
      runtimeLoaded: Boolean(this.session),
      lastLoadError: this.lastLoadError,
      enabled: this.store.enabled,
      active: this.isActive(),
      ownerThreshold: this.store.ownerThreshold,
      relationThreshold: this.store.relationThreshold,
      owner: this.store.owner
        ? { name: this.store.owner.name, samples: this.store.owner.samples, updatedAt: this.store.owner.updatedAt }
        : null,
      relations: Object.entries(this.store.relations).map(([key, r]) => ({
        key,
        name: r.name,
        relation: r.relation,
        samples: r.samples,
        updatedAt: r.updatedAt
      })),
      guestAccess: g.allowed
        ? { allowed: true, speaker: g.speakerName, remainingSeconds: Math.max(0, Math.round((g.expiresAt - Date.now()) / 1000)) }
        : { allowed: false },
      lastHeardSpeaker: last
        ? { kind: last.kind, name: last.name, relation: last.relation, score: Number(last.score.toFixed(2)), secondsAgo: Math.round((Date.now() - last.at) / 1000) }
        : null
    };
  }

  async ensureModelDownloaded(): Promise<{ ok: boolean; error?: string; path?: string }> {
    if (this.isModelDownloaded()) return { ok: true, path: VOICE_ID_MODEL_PATH };
    if (this.downloading) return this.downloading;

    this.downloading = (async () => {
      fs.mkdirSync(VOICE_ID_DIR, { recursive: true });
      const tmpPath = `${VOICE_ID_MODEL_PATH}.part`;
      try {
        const res = await fetch(VOICE_ID_MODEL_URL, { redirect: "follow" });
        if (!res.ok) throw new Error(`HTTP ${res.status} downloading Voice ID model`);
        const arrBuf = await res.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        const hash = crypto.createHash("sha256").update(buf).digest("hex");
        if (hash !== VOICE_ID_MODEL_SHA256) {
          throw new Error(`SHA-256 mismatch (got ${hash.slice(0, 12)}..., expected ${VOICE_ID_MODEL_SHA256.slice(0, 12)}...)`);
        }
        fs.writeFileSync(tmpPath, buf);
        fs.renameSync(tmpPath, VOICE_ID_MODEL_PATH);
        this.lastLoadError = null;
        console.log(`[VoiceID] Downloaded verified WeSpeaker ResNet34 model (${(buf.byteLength / 1024 / 1024).toFixed(1)} MB).`);
        return { ok: true, path: VOICE_ID_MODEL_PATH };
      } catch (err: any) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { }
        const msg = err?.message || String(err);
        this.lastLoadError = msg;
        console.error("[VoiceID] Model download failed:", msg);
        return { ok: false, error: msg };
      } finally {
        this.downloading = null;
      }
    })();
    return this.downloading;
  }

  private async ensureSession(): Promise<any> {
    if (this.session) return this.session;
    if (this.sessionLoading) return this.sessionLoading;
    if (!this.isModelDownloaded()) {
      throw new Error("Voice ID model not downloaded yet.");
    }
    this.sessionLoading = (async () => {
      try {
        // Dynamic require so esbuild marks onnxruntime-node external and startup never breaks if absent.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        this.ort = require("onnxruntime-node");
        const sess = await this.ort.InferenceSession.create(VOICE_ID_MODEL_PATH, {
          executionProviders: ["cpu"]
        });
        this.session = sess;
        this.lastLoadError = null;
        console.log("[VoiceID] ONNX session loaded (CPUExecutionProvider).");
        return sess;
      } catch (err: any) {
        const msg = err?.message || String(err);
        this.lastLoadError = msg;
        throw new Error(`onnxruntime-node failed to load model: ${msg}`);
      } finally {
        this.sessionLoading = null;
      }
    })();
    return this.sessionLoading;
  }

  async warmup(): Promise<void> {
    if (!this.isModelDownloaded()) {
      const dl = await this.ensureModelDownloaded();
      if (!dl.ok) return;
    }
    try {
      await this.ensureSession();
    } catch { }
  }

  async embed(audio16k: Float32Array): Promise<number[]> {
    const sess = await this.ensureSession();
    const { data, frames } = computeKaldiFbank(audio16k);
    if (frames < 15) {
      throw new Error("Audio clip too short for voice embedding.");
    }
    const tensor = new this.ort.Tensor("float32", data, [1, frames, NUM_MELS]);
    const inputName = sess.inputNames?.[0] || "feats";
    const results = await sess.run({ [inputName]: tensor });
    const outName = sess.outputNames?.[0] || Object.keys(results)[0];
    const rawOut = results[outName].data as Float32Array;
    return l2Normalize(rawOut);
  }

  async enrollOwner(audio16k: Float32Array, name = "Owner"): Promise<{ ok: boolean; samples?: number; error?: string }> {
    try {
      const speechSec = estimateSpeechSeconds(audio16k);
      if (speechSec < MIN_SPEECH_SECONDS) {
        return { ok: false, error: `Clip too short (${speechSec.toFixed(2)}s speech). Please speak for at least 1-2 seconds.` };
      }
      const emb = await this.embed(audio16k);
      // Anti-mix guard: once owner exists, never let a known relation or completely different voice overwrite owner.
      if (this.store.owner && this.store.owner.embedding.length === emb.length) {
        const ownerScore = dotProduct(emb, this.store.owner.embedding);
        for (const rel of Object.values(this.store.relations)) {
          if (!rel?.embedding?.length) continue;
          const relScore = dotProduct(emb, rel.embedding);
          if (relScore >= this.store.relationThreshold && relScore > ownerScore + 0.05) {
            return {
              ok: false,
              error: `Refused to update owner voice: clip matched '${rel.name}' (${relScore.toFixed(2)}) instead of '${this.store.owner.name}' (${ownerScore.toFixed(2)}).`
            };
          }
        }
        if (ownerScore < 0.20) {
          return {
            ok: false,
            error: `Refused to update owner voice: clip did not match existing owner '${this.store.owner.name}' (score=${ownerScore.toFixed(2)}). Say 'forget owner' first to re-enroll a new owner.`
          };
        }
        const n = this.store.owner.samples;
        const blended = emb.map((v, i) => (this.store.owner!.embedding[i] * n + v) / (n + 1));
        this.store.owner = {
          name: String(name || this.store.owner.name).trim() || "Owner",
          relation: "owner",
          samples: n + 1,
          embedding: l2Normalize(blended),
          updatedAt: new Date().toISOString()
        };
      } else {
        this.store.owner = {
          name: String(name || "Owner").trim() || "Owner",
          relation: "owner",
          samples: 1,
          embedding: emb,
          updatedAt: new Date().toISOString()
        };
      }
      this.store.enabled = true;
      this.saveStore();
      return { ok: true, samples: this.store.owner.samples };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async enrollRelation(
    audio16k: Float32Array,
    name: string,
    relation = "family"
  ): Promise<{ ok: boolean; key?: string; samples?: number; error?: string }> {
    try {
      const cleanName = String(name || "").trim();
      if (!cleanName) return { ok: false, error: "Speaker name/label is required (e.g. 'Mummy', 'Didi')." };
      const speechSec = estimateSpeechSeconds(audio16k);
      if (speechSec < MIN_SPEECH_SECONDS) {
        return { ok: false, error: `Clip too short (${speechSec.toFixed(2)}s speech). Ask them to speak 1-2 seconds first.` };
      }
      const emb = await this.embed(audio16k);
      const key = normalizeSpeakerKey(cleanName);
      const existing = this.store.relations[key];
      if (existing && existing.embedding.length === emb.length) {
        const n = existing.samples;
        const blended = emb.map((v, i) => (existing.embedding[i] * n + v) / (n + 1));
        this.store.relations[key] = {
          name: cleanName,
          relation: String(relation || existing.relation).trim() || "family",
          samples: n + 1,
          embedding: l2Normalize(blended),
          updatedAt: new Date().toISOString()
        };
      } else {
        this.store.relations[key] = {
          name: cleanName,
          relation: String(relation || "family").trim() || "family",
          samples: 1,
          embedding: emb,
          updatedAt: new Date().toISOString()
        };
      }
      this.saveStore();
      return { ok: true, key, samples: this.store.relations[key].samples };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async identifySpeaker(audio16k: Float32Array): Promise<SpeakerMatchResult> {
    if (!this.isActive() || !this.store.owner) {
      return { kind: "inactive", score: null, ownerScore: null, speechSeconds: 0, name: "", relation: "", key: null };
    }
    const speechSec = estimateSpeechSeconds(audio16k);
    if (speechSec < MIN_SPEECH_SECONDS) {
      return { kind: "too_short", score: null, ownerScore: null, speechSeconds: speechSec, name: "", relation: "", key: null };
    }
    const emb = await this.embed(audio16k);
    const ownerScore = dotProduct(emb, this.store.owner.embedding);

    let bestRelKey: string | null = null;
    let bestRel: StoredSpeaker | null = null;
    let bestRelScore = -1;
    for (const [key, rel] of Object.entries(this.store.relations)) {
      if (!rel?.embedding?.length) continue;
      const sc = dotProduct(emb, rel.embedding);
      if (sc > bestRelScore) {
        bestRelScore = sc;
        bestRelKey = key;
        bestRel = rel;
      }
    }

    // Owner always wins when score >= ownerThreshold and clearly beats any relation by >= -0.05
    if (ownerScore >= this.store.ownerThreshold && (bestRelScore < ownerScore + 0.08)) {
      return {
        kind: "owner",
        score: ownerScore,
        ownerScore,
        speechSeconds: speechSec,
        name: this.store.owner.name,
        relation: "owner",
        key: "owner"
      };
    }
    if (bestRel && bestRelKey && bestRelScore >= this.store.relationThreshold) {
      return {
        kind: "relation",
        score: bestRelScore,
        ownerScore,
        speechSeconds: speechSec,
        name: bestRel.name,
        relation: bestRel.relation,
        key: bestRelKey
      };
    }
    return {
      kind: "unknown",
      score: Math.max(ownerScore, bestRelScore),
      ownerScore,
      speechSeconds: speechSec,
      name: "Unknown",
      relation: "unknown",
      key: null
    };
  }
}

export const voiceIdManager = new VoiceIdManager();
