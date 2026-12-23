/**
 * Bilingual (Devanagari <-> Roman Hinglish/English) normalization, phonetic key,
 * and similarity matching for UIA + OCR element targeting.
 * Allows local UIA & OCR to match screen text regardless of whether the target
 * was passed in Hindi ("आपकी कशिश") or Roman English ("Aap Ki Kashish").
 */

const DEVANAGARI_RX = /[\u0900-\u097F]/;

const VOWELS_INDEP: Record<string, string> = {
  "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo",
  "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o"
};

const MATRAS: Record<string, string> = {
  "ा": "a", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo",
  "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o"
};

const CONSONANTS: Record<string, string> = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
  "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
  "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
  "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
  "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
  "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh",
  "ष": "sh", "स": "s", "ह": "h",
  "क़": "q", "ख़": "kh", "ग़": "g", "ज़": "z", "ड़": "d", "ढ़": "dh", "फ़": "f",
  "ळ": "l"
};

const ANUSVARA_CHARS = new Set(["ं", "ँ", "ँ"]);
const HALANT = "्";
const NUKTA = "़";

export function containsDevanagari(s?: string): boolean {
  return DEVANAGARI_RX.test(s || "");
}

/**
 * Transliterates Devanagari text to phonetic Roman Hinglish while keeping any ASCII/numbers.
 * Handles implicit 'a' on non-final consonants and nukta pairs cleanly.
 */
export function devanagariToRoman(input?: string): string {
  const src = normalizeText(input);
  if (!src) return "";
  if (!containsDevanagari(src)) return src;

  let out = "";
  const chars = Array.from(src);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1] || "";

    // Check consonant + nukta pair (e.g. ज़, फ़)
    let cons = CONSONANTS[ch];
    if (next === NUKTA && CONSONANTS[ch + next]) {
      cons = CONSONANTS[ch + next];
      i++;
    }

    if (cons) {
      out += cons;
      const after = chars[i + 1] || "";
      if (after === HALANT) {
        i++; // suppress inherent 'a'
      } else if (MATRAS[after] !== undefined) {
        out += MATRAS[after];
        i++;
      } else if (after && after !== " " && !ANUSVARA_CHARS.has(after)) {
        // Inherent 'a' before a continuing consonant within a word
        out += "a";
      } else if (ANUSVARA_CHARS.has(after)) {
        out += "n";
        i++;
      }
      continue;
    }

    if (VOWELS_INDEP[ch] !== undefined) {
      out += VOWELS_INDEP[ch];
      continue;
    }
    if (MATRAS[ch] !== undefined) {
      out += MATRAS[ch];
      continue;
    }
    if (ANUSVARA_CHARS.has(ch)) {
      out += "n";
      continue;
    }
    if (ch !== HALANT && ch !== NUKTA) {
      out += ch;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

export function normalizeText(s?: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function phoneticKey(s?: string): string {
  const roman = devanagariToRoman(s);
  return roman
    .replace(/aa+/g, "a")
    .replace(/ee+/g, "i")
    .replace(/oo+/g, "u")
    .replace(/ou/g, "au")
    .replace(/bh/g, "v")
    .replace(/ph/g, "f")
    .replace(/w/g, "v")
    .replace(/z/g, "j")
    .replace(/chh/g, "ch")
    .replace(/sh/g, "s")
    .replace(/th/g, "t")
    .replace(/dh/g, "d")
    .replace(/kh/g, "k")
    .replace(/gh/g, "g")
    .replace(/(.)\1+/g, "$1")
    .trim();
}

/** Consonant-weighted phonetic skeleton for resilient cross-script Hinglish comparison. */
function soundSkeleton(s: string): string {
  const p = phoneticKey(s).replace(/\s+/g, "");
  if (p.length <= 2) return p;
  return p[0] + p.slice(1).replace(/[aeiou]/g, "");
}

function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const mapA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    mapA.set(bg, (mapA.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = mapA.get(bg) || 0;
    if (cnt > 0) {
      hits++;
      mapA.set(bg, cnt - 1);
    }
  }
  return (2 * hits) / (a.length + b.length - 2);
}

/**
 * Computes bilingual similarity (0..1) between target query and a screen/UIA label.
 * Handles Hindi<->English transliteration, word splits ("aapki" vs "aap ki"),
 * and longer YouTube titles containing the song title.
 */
export function bilingualSimilarityScore(targetRaw: string, candidateRaw: string): number {
  const tgtNorm = normalizeText(targetRaw);
  const candNorm = normalizeText(candidateRaw);
  if (!tgtNorm || !candNorm) return 0;
  if (tgtNorm === candNorm) return 1.0;

  const tgtPhon = phoneticKey(tgtNorm);
  const candPhon = phoneticKey(candNorm);
  if (!tgtPhon || !candPhon) return 0;
  if (tgtPhon === candPhon) return 0.98;

  const tgtCompact = tgtPhon.replace(/\s+/g, "");
  const candCompact = candPhon.replace(/\s+/g, "");
  if (tgtCompact.length >= 5 && candCompact.includes(tgtCompact)) {
    return 0.94;
  }

  // Consonant-skeleton containment (resilient to short/long vowel spellings like 'sabar' vs 'sab')
  const tgtSkel = soundSkeleton(tgtNorm);
  const candSkel = soundSkeleton(candNorm);
  if (tgtSkel.length >= 5 && candSkel.includes(tgtSkel)) {
    return 0.90;
  }

  // Token-level coverage: how well do target words match candidate words?
  const tgtWords = tgtPhon.split(" ").filter((w) => w.length >= 2);
  const candWords = candPhon.split(" ").filter((w) => w.length >= 2);
  if (tgtWords.length === 0 || candWords.length === 0) return 0;

  let matchedWeight = 0;
  let totalWeight = 0;
  for (const tw of tgtWords) {
    const twSkel = soundSkeleton(tw);
    const weight = Math.max(1, tw.length);
    totalWeight += weight;
    let bestWordSim = 0;
    for (const cw of candWords) {
      if (tw === cw) { bestWordSim = 1; break; }
      const d = bigramDice(tw, cw);
      const sd = bigramDice(twSkel, soundSkeleton(cw));
      bestWordSim = Math.max(bestWordSim, d, sd * 0.95);
    }
    if (bestWordSim >= 0.65) {
      matchedWeight += weight * bestWordSim;
    }
  }
  const tokenCoverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;

  // Also check sliding window Dice across compact strings (handles spacing differences like "aapki" vs "aap ki")
  let bestSlide = 0;
  if (tgtCompact.length >= 5 && candCompact.length >= tgtCompact.length) {
    const win = tgtCompact.length;
    for (let i = 0; i <= candCompact.length - win; i++) {
      const sub = candCompact.slice(i, i + win);
      const d = bigramDice(tgtCompact, sub);
      if (d > bestSlide) bestSlide = d;
    }
  } else {
    bestSlide = bigramDice(tgtCompact, candCompact);
  }

  return Math.max(tokenCoverage, bestSlide);
}
