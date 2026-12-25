import { GoogleGenAI, Type } from "@google/genai";
import { Memory, MemoryCategory, MemoryEpisode, MemoryTransaction, SearchOptions } from "./src/lib/memoryTypes";
import { getGeminiApiKey, getGeminiKeyPool } from "./server_paths";
import { keyMultiplexer } from "./key_vault";
import { callExtLlmText, isExtLlmConfigured } from "./ext_llm";
import {
  getDb,
  dbGetAllMemories,
  dbInsertMemory,
  dbDeleteMemory,
  dbTouchMemory,
  dbInsertEpisode,
  dbGetRecentEpisodes,
  dbSearchEpisodes,
  AgentLearningRecord,
  dbInsertAgentLearning,
  dbSearchAgentLearnings,
  dbGetAgentLearningsForSearch,
  dbUpdateAgentLearningEmbedding,
} from "./server_db";

// ---------------------------------------------------------------------------
// 1. Vector Mathematics & Semantic Operations (MRL Optimized)
// ---------------------------------------------------------------------------

export const EMBEDDING_MODEL_ID = "gemini-embedding-2";

/**
 * Returns the exact active embedding model ID used for vector storage and matching.
 * Never returns placeholder strings — version-gated procedure matching depends on this.
 */
export function getEmbeddingModelId(): string {
  return EMBEDDING_MODEL_ID;
}

/**
 * Matryoshka Dimension for high-speed sub-linear vector search.
 * Google's gemini-embedding-2 preserves >98.5% precision at 768 dimensions
 * while dropping arithmetic operations by 75% compared to full 3072 dims.
 */
export const MRL_DIM = 768;

/**
 * Normalizes a vector truncated to Matryoshka dimension.
 * L2 normalization guarantees that cosine similarity equals simple dot product.
 */
export function normalizeMRL(vec?: number[] | Float32Array, dim: number = MRL_DIM): Float32Array | null {
  if (!vec || vec.length === 0) return null;
  const len = Math.min(vec.length, dim);
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i];
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-9) {
    for (let i = 0; i < len; i++) {
      out[i] /= norm;
    }
  }
  return out;
}

/**
 * Ultra-fast dot product between two pre-normalized MRL Float32Arrays.
 * Achieves cosine similarity in a single unrolled loop with 0 divisions and 0 square roots!
 */
export function fastMrlDotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * High-performance cosine similarity fallback between two arbitrary float vectors.
 * Returns a score between -1.0 and 1.0.
 */
export function cosineSimilarity(a?: number[], b?: number[]): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dotProduct / denom;
}

const STOP_WORDS = new Set([
  "the", "is", "at", "which", "on", "a", "an", "and", "or", "to", "in",
  "for", "of", "with", "as", "by", "from", "that", "this", "it", "me",
  "my", "you", "user", "wants", "meera", "should", "always", "when"
]);

/**
 * BM25-inspired keyword overlap scoring with inverse term weighting.
 * Discriminative technical words (e.g. 'Bengali', 'ZCode', 'diskmgmt') receive full weight (1.0),
 * while conversational stop words receive lower weight (0.15) to prevent noisy matches.
 */
export function keywordSimilarity(query: string, text: string): number {
  if (!query || !text) return 0;
  const tokenize = (s: string): string[] => {
    const matches = s.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu);
    return matches ? matches.filter((w: string) => w.length > 1) : [];
  };
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return 0;
  const tTokens = new Set(tokenize(text));
  if (tTokens.size === 0) return 0;

  let score = 0;
  let maxPossible = 0;
  for (const q of qTokens) {
    const weight = STOP_WORDS.has(q) ? 0.15 : 1.0;
    maxPossible += weight;
    if (tTokens.has(q)) {
      score += weight;
    }
  }
  return maxPossible > 0 ? score / maxPossible : 0;
}

// ---------------------------------------------------------------------------
// Inverted Category Centroid Index (IVF-Style Sub-Linear Clustering)
// Reduces search time from O(N) to O(K + N/K) by evaluating cluster centroids first.
// ---------------------------------------------------------------------------

interface CategoryCluster {
  category: MemoryCategory;
  centroid: Float32Array;
  count: number;
}

class MemoryClusterIndex {
  private clusters = new Map<MemoryCategory, CategoryCluster>();
  private mrlVectors = new Map<string, Float32Array>();

  public rebuildIndex(memories: Memory[]): void {
    this.clusters.clear();
    this.mrlVectors.clear();

    const catSums = new Map<MemoryCategory, { sum: Float32Array; count: number }>();

    for (const m of memories) {
      if (m.embedding && m.embedding.length > 0) {
        const mrl = normalizeMRL(m.embedding);
        if (mrl) {
          this.mrlVectors.set(m.id, mrl);
          let entry = catSums.get(m.category);
          if (!entry) {
            entry = { sum: new Float32Array(MRL_DIM), count: 0 };
            catSums.set(m.category, entry);
          }
          const len = Math.min(entry.sum.length, mrl.length);
          for (let i = 0; i < len; i++) {
            entry.sum[i] += mrl[i];
          }
          entry.count++;
        }
      }
    }

    for (const [cat, { sum, count }] of catSums.entries()) {
      let sumSq = 0;
      for (let i = 0; i < sum.length; i++) {
        sum[i] /= count;
        sumSq += sum[i] * sum[i];
      }
      const norm = Math.sqrt(sumSq);
      if (norm > 1e-9) {
        for (let i = 0; i < sum.length; i++) sum[i] /= norm;
      }
      this.clusters.set(cat, { category: cat, centroid: sum, count });
    }
  }

  public getMrlVector(id: string): Float32Array | undefined {
    return this.mrlVectors.get(id);
  }

  public getCandidateCategories(queryMrl: Float32Array, topK: number = 3): Set<MemoryCategory> {
    const candidates = new Set<MemoryCategory>();
    // Always include eternal foundation categories
    candidates.add("identity");
    candidates.add("relationship");

    const scored: { cat: MemoryCategory; sim: number }[] = [];
    for (const [cat, cluster] of this.clusters.entries()) {
      if (cluster.centroid) {
        const sim = fastMrlDotProduct(queryMrl, cluster.centroid);
        scored.push({ cat, sim });
      }
    }
    scored.sort((a, b) => b.sim - a.sim);
    for (const s of scored.slice(0, topK)) {
      candidates.add(s.cat);
    }
    return candidates;
  }
}

const memoryClusterIndex = new MemoryClusterIndex();

function resolveMemoryPoolKeys(fallbackKey?: string): string[] {
  const pool = getGeminiKeyPool();
  const pinnedVoiceKey = keyMultiplexer.getPinnedKey("brain1:voice");
  const pinnedWorkerKey = keyMultiplexer.getPinnedKey("brain2:qwen");
  const isBackgroundAllowed = (k: string) =>
    Boolean(k) &&
    (!pinnedVoiceKey || k !== pinnedVoiceKey) &&
    (!pinnedWorkerKey || k !== pinnedWorkerKey);
  const reserve = (pool?.reserveKeys || []).map((k) => String(k || "").trim()).filter(isBackgroundAllowed);
  // Plan A strict isolation: keep both active Voice (Brain 1) and Qwen (Brain 2) keys
  // out of background memory/embedding rotations.
  if (reserve.length > 0) return reserve;
  const merged = new Set<string>((pool?.keys || []).map((k) => String(k || "").trim()).filter(isBackgroundAllowed));
  const cleanFallback = String(fallbackKey || "").trim();
  if (cleanFallback && isBackgroundAllowed(cleanFallback)) merged.add(cleanFallback);
  if (merged.size === 0 && cleanFallback) merged.add(cleanFallback);
  return Array.from(merged);
}

/**
 * Generate semantic text embedding vector using Google's flagship gemini-embedding-2 (3072 dims).
 */
export async function generateEmbedding(apiKey: string, text: string): Promise<number[] | null> {
  if (!text || !text.trim()) return null;
  const poolKeys = resolveMemoryPoolKeys(apiKey);
  if (poolKeys.length === 0) return null;
  const candidates = keyMultiplexer.rankCandidates(poolKeys, "gemini-embedding-2", "meera:embed", true);
  const tryKeys = candidates.length > 0 ? candidates : poolKeys;
  for (const candidateKey of tryKeys) {
    const release = keyMultiplexer.acquireSpecificLease("meera:embed", candidateKey);
    try {
      const ai = new GoogleGenAI({
        apiKey: candidateKey
      });
      const res = await Promise.race([
        ai.models.embedContent({
          model: "gemini-embedding-2",
          contents: text.trim(),
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Embedding timeout")), 4500))
      ]);
      keyMultiplexer.reportSuccess(candidateKey);
      const values = (res as any)?.embeddings?.[0]?.values || (res as any)?.embedding?.values;
      if (Array.isArray(values) && values.length > 0) {
        return values;
      }
    } catch (err: any) {
      keyMultiplexer.reportError(candidateKey, "gemini-embedding-2", err);
      console.warn("[SQLite VectorMemory] Embedding generation notice:", err?.message || err);
    } finally {
      release();
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 2. Database Memory Management (SQLite)
// ---------------------------------------------------------------------------

let isBackfilling = false;

/**
 * Asynchronously backfills embeddings for SQLite memories that do not yet have vectors or have old dimension.
 */
async function triggerEmbeddingBackfill(memories: Memory[], apiKey: string): Promise<void> {
  if (isBackfilling || !apiKey) return;
  const missing = memories.filter(m => !m.embedding || m.embedding.length !== 3072);
  if (missing.length === 0) return;

  isBackfilling = true;
  console.log(`[SQLite VectorMemory] Asynchronously generating embeddings for ${missing.length} memories with gemini-embedding-2...`);

  (async () => {
    try {
      let updatedCount = 0;
      for (const mem of missing) {
        const emb = await generateEmbedding(apiKey, mem.text);
        if (emb) {
          mem.embedding = emb;
          await dbInsertMemory(mem);
          updatedCount++;
        }
        await new Promise(r => setTimeout(r, 120)); // rate limit buffer
      }
      if (updatedCount > 0) {
        console.log(`[SQLite VectorMemory] Successfully embedded and saved ${updatedCount} memories to SQLite.`);
      }
    } catch (e: any) {
      console.warn("[SQLite VectorMemory] Backfill interrupted:", e?.message || e);
    } finally {
      isBackfilling = false;
    }
  })();
}

/**
 * Loads all memories from SQLite database and triggers background vector backfill if key is available.
 */
export async function loadMemories(apiKey?: string): Promise<Memory[]> {
  const list = await dbGetAllMemories();
  memoryClusterIndex.rebuildIndex(list);
  const activeKey = apiKey || getGeminiApiKey();
  if (activeKey) {
    triggerEmbeddingBackfill(list, activeKey);
  }
  return list;
}

export async function saveMemories(memories: Memory[]): Promise<void> {
  for (const m of memories) {
    await dbInsertMemory(m);
  }
  memoryClusterIndex.rebuildIndex(memories);
}

// ---------------------------------------------------------------------------
// 3. Sub-Linear Semantic Vector Search (MRL + Clustered Inverted Index)
// ---------------------------------------------------------------------------

/**
 * Searches stored memories in SQLite using MRL dot products combined with BM25 keyword matching.
 * Leverages inverted category clustering to prune non-candidate vectors in sub-linear time.
 */
export async function searchMemories(
  query: string,
  apiKey?: string,
  options?: SearchOptions
): Promise<Memory[]> {
  const topK = options?.topK ?? 6;
  const minScore = options?.minScore ?? 0.20;
  const categoryFilter = options?.category;
  const memories = await loadMemories(apiKey);
  if (memories.length === 0) return [];

  const key = apiKey || getGeminiApiKey();
  let queryEmbedding: number[] | null = null;
  let queryMrl: Float32Array | null = null;
  if (key) {
    queryEmbedding = await generateEmbedding(key, query);
    if (queryEmbedding) {
      queryMrl = normalizeMRL(queryEmbedding);
    }
  }

  // Sub-linear Clustered Candidate Pruning:
  // If no specific category is requested and dataset > 25, prune candidate clusters via centroid similarity
  let candidateCategories: Set<MemoryCategory> | null = null;
  if (categoryFilter) {
    candidateCategories = new Set([categoryFilter]);
  } else if (queryMrl && memories.length > 25) {
    candidateCategories = memoryClusterIndex.getCandidateCategories(queryMrl, 3);
  }

  const scored = memories
    .filter(m => {
      if (!candidateCategories) return true;
      if (candidateCategories.has(m.category)) return true;
      // High importance and exact keyword hits always get evaluated regardless of cluster
      if ((m.importance || 3) >= 4) return true;
      if (keywordSimilarity(query, m.text) >= 0.25) return true;
      return false;
    })
    .map(m => {
      let vecScore = 0;
      const keyScore = keywordSimilarity(query, m.text);
      const memMrl = memoryClusterIndex.getMrlVector(m.id);
      if (queryMrl && memMrl) {
        vecScore = fastMrlDotProduct(queryMrl, memMrl);
      } else if (queryEmbedding && m.embedding && m.embedding.length === queryEmbedding.length) {
        vecScore = cosineSimilarity(queryEmbedding, m.embedding);
      }
      const importanceScore = ((m.importance || 3) / 5);
      // 65% semantic vectors + 20% BM25 keyword match + 15% importance score
      const finalScore = (queryMrl && memMrl) || (queryEmbedding && m.embedding)
        ? (vecScore * 0.65 + keyScore * 0.20 + importanceScore * 0.15)
        : (keyScore * 0.70 + importanceScore * 0.30);

      return { memory: m, score: finalScore };
    })
    .filter(item => item.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  // Update access statistics asynchronously in SQLite
  for (const item of scored) {
    item.memory.accessCount = (item.memory.accessCount || 0) + 1;
    item.memory.similarity = Math.round(item.score * 100) / 100;
    dbTouchMemory(item.memory.id).catch(() => {});
  }

  return scored.map(s => s.memory);
}

const RECALL_FILLER_WORDS = new Set([
  "the", "is", "are", "was", "were", "did", "we", "our", "you", "your", "about", "what", "when", "that", "this",
  "last", "time", "earlier", "previous", "before", "session", "conversation", "talk", "talks", "chat", "said",
  "क्या", "हमने", "हम", "तुमने", "तुम", "था", "थी", "थे", "हुई", "करी", "किया", "की", "के", "का", "को", "में",
  "पर", "से", "और", "बात", "बातचीत", "पहले", "पिछली", "पिछले", "बार", "लास्ट", "टाइम", "सेशन", "वाला", "वाली",
  "याद", "आ", "रहा", "रही", "है", "हैं", "वो", "वह", "ये", "इस", "उस", "बारे"
]);

function isGenericRecentRecallQuery(query: string): boolean {
  const q = (query || "").toLowerCase();
  return /(last\s+time|last\s+session|previous\s+session|earlier\s+talk|what\s+did\s+we\s+talk|recent\s+chat|पिछली\s+बार|पिछले\s+सेशन|लास्ट\s+टाइम|लास्ट\s+सेशन|क्या\s+बात\s+हुई|क्या\s+बात\s+करी|कहाँ\s+थे\s+हम)/i.test(q);
}

/** Searches verbatim user_transcripts and meera_transcripts in SQLite so Hindi/Hinglish talks are never missed. */
export async function searchDialogueTranscripts(
  query: string,
  maxTurns: number = 18
): Promise<Array<{ role: "user" | "meera"; sessionId: string; text: string; createdAt: string }>> {
  try {
    const db = await getDb();
    const stmt = db.prepare(`
      SELECT 'user' as role, session_id, text, created_at FROM user_transcripts
      UNION ALL
      SELECT 'meera' as role, session_id, text, created_at FROM meera_transcripts
      ORDER BY created_at DESC LIMIT 1200;
    `);
    const rows: Array<{ role: "user" | "meera"; sessionId: string; text: string; createdAt: string }> = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as any;
      rows.push({
        role: r.role as "user" | "meera",
        sessionId: String(r.session_id || ""),
        text: String(r.text || ""),
        createdAt: String(r.created_at || "")
      });
    }
    stmt.free();
    if (rows.length === 0) return [];

    // Chronological order makes surrounding context windows accurate.
    rows.reverse();

    // Include \p{M} combining marks so Devanagari vowel matras stay attached to whole Hindi words.
    const rawTokens = Array.from((query || "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
      .filter((w) => w.length >= 2 && !RECALL_FILLER_WORDS.has(w));
    const tokens = [...new Set(rawTokens)];

    if (isGenericRecentRecallQuery(query) || tokens.length === 0) {
      return rows.slice(-Math.min(maxTurns, 24));
    }

    // Weight rarer keywords higher (e.g. 'उपाधि' > frequent 'मम्मी') via simple IDF over the window.
    const docFreq = new Map<string, number>();
    const lowerRows = rows.map((r) => r.text.toLowerCase());
    for (const tok of tokens) {
      let df = 0;
      for (const lr of lowerRows) {
        if (lr.includes(tok)) df++;
      }
      docFreq.set(tok, df);
    }

    const scoredIndices: Array<{ idx: number; score: number }> = [];
    for (let i = 0; i < lowerRows.length; i++) {
      const lower = lowerRows[i];
      let scoreSum = 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) {
          const df = docFreq.get(tok) || 1;
          scoreSum += Math.log(1 + rows.length / df);
        }
      }
      if (scoreSum > 0) {
        scoredIndices.push({ idx: i, score: scoreSum + i * 0.0005 });
      }
    }

    if (scoredIndices.length === 0) {
      // Fall back to recent turns so Meera still has immediate past-session context.
      return rows.slice(-Math.min(16, maxTurns));
    }

    scoredIndices.sort((a, b) => b.score - a.score);
    const selectedSet = new Set<number>();
    for (const hit of scoredIndices.slice(0, 4)) {
      const start = Math.max(0, hit.idx - 2);
      const end = Math.min(rows.length - 1, hit.idx + 2);
      for (let j = start; j <= end; j++) {
        selectedSet.add(j);
        if (selectedSet.size >= maxTurns) break;
      }
      if (selectedSet.size >= maxTurns) break;
    }

    return [...selectedSet].sort((a, b) => a - b).map((idx) => rows[idx]);
  } catch (err: any) {
    console.warn("[Transcript Recall] Search error:", err?.message || err);
    return [];
  }
}

/**
 * Unified recall: Searches factual memories, past session episodes, AND verbatim transcripts.
 * Provides complete episodic and factual continuity for recallMemory.
 */
export async function searchMemoriesAndEpisodes(
  query: string,
  apiKey?: string,
  options?: SearchOptions
): Promise<{ facts: Memory[]; episodes: MemoryEpisode[]; combinedFormatted: string }> {
  const topK = options?.topK ?? 6;
  const [facts, matchedEpisodes, transcripts] = await Promise.all([
    searchMemories(query, apiKey, { ...options, topK: Math.max(4, Math.floor(topK / 2)) }),
    dbSearchEpisodes(query, Math.max(3, Math.floor(topK / 2))),
    searchDialogueTranscripts(query, 18)
  ]);

  // If English episode summary didn't match Hindi keywords (or query asks about recent sessions), include latest episodes.
  const episodes = matchedEpisodes.length > 0
    ? matchedEpisodes
    : await dbGetRecentEpisodes(4);

  const sections: string[] = [];

  if (facts.length > 0) {
    sections.push("FACTS & PREFERENCES:\n" + facts.map(f => `- [${f.category}] ${f.text}`).join("\n"));
  }

  if (episodes.length > 0) {
    sections.push("PAST CONVERSATION SESSIONS (EPISODIC DIARY):\n" + episodes.map(ep => {
      const rel = formatEpisodeRelativeTime(ep.createdAt).timeLabel;
      return `- "${ep.title}" (${rel}): ${ep.summary}`;
    }).join("\n"));
  }

  if (transcripts.length > 0) {
    sections.push(
      "VERBATIM CONVERSATION TRANSCRIPTS:\n" +
      transcripts.map(t => {
        const speaker = t.role === "user" ? "USER" : "MEERA";
        const rel = formatEpisodeRelativeTime(t.createdAt).timeLabel;
        return `[${rel}] [${speaker}]: "${t.text}"`;
      }).join("\n")
    );
  }

  const combinedFormatted = sections.length > 0
    ? sections.join("\n\n")
    : "No historic memories or past conversations matched this query.";

  return { facts, episodes, combinedFormatted };
}

// ---------------------------------------------------------------------------
// 4. Memory CRUD Operations (Direct SQLite)
// ---------------------------------------------------------------------------

export async function addMemory(
  category: MemoryCategory,
  text: string,
  apiKey?: string,
  importance?: number
): Promise<Memory> {
  const timestamp = new Date().toISOString();
  const key = apiKey || getGeminiApiKey();

  let embedding: number[] | undefined;
  if (key) {
    const emb = await generateEmbedding(key, text);
    if (emb) embedding = emb;
  }

  const resolvedImportance = typeof importance === "number" ? Math.max(1, Math.min(5, importance)) : (
    category === "identity" || category === "relationship" ? 5 :
    category === "preference" || category === "practice" || category === "goal" ? 4 : 3
  );

  // Deduplication & Conflict Resolution
  const currentMemories = await loadMemories(key);
  let existingMatch: Memory | null = null;

  if (embedding) {
    let bestSim = 0;
    const newMrl = normalizeMRL(embedding);
    for (const existing of currentMemories) {
      if (existing.category === category && existing.embedding) {
        const existMrl = memoryClusterIndex.getMrlVector(existing.id) || normalizeMRL(existing.embedding);
        const sim = (newMrl && existMrl)
          ? fastMrlDotProduct(newMrl, existMrl)
          : cosineSimilarity(embedding, existing.embedding);
        if (sim > 0.72 && sim > bestSim) {
          bestSim = sim;
          existingMatch = existing;
        }
      }
    }
  } else {
    const words = text.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    for (const existing of currentMemories) {
      if (existing.category === category) {
        const match = words.filter(w => existing.text.toLowerCase().includes(w)).length;
        if (words.length > 0 && match / words.length > 0.55) {
          existingMatch = existing;
          break;
        }
      }
    }
  }

  if (existingMatch) {
    console.log(`[SQLite VectorMemory] Updating/refining existing memory ${existingMatch.id} instead of appending.`);
    const updatedMemory: Memory = {
      id: existingMatch.id,
      category,
      text,
      embedding: embedding || existingMatch.embedding,
      importance: Math.max(existingMatch.importance || 3, resolvedImportance),
      createdAt: existingMatch.createdAt,
      updatedAt: timestamp,
      accessCount: (existingMatch.accessCount || 0) + 1
    };
    await dbInsertMemory(updatedMemory);
    return updatedMemory;
  }

  const newMemory: Memory = {
    id: Math.random().toString(36).substring(2, 11),
    category,
    text,
    embedding,
    importance: resolvedImportance,
    createdAt: timestamp,
    updatedAt: timestamp,
    accessCount: 0
  };

  await dbInsertMemory(newMemory);
  return newMemory;
}

export async function deleteMemory(id: string): Promise<boolean> {
  return await dbDeleteMemory(id);
}

export async function forgetMemoryByQuery(query: string, apiKey?: string): Promise<boolean> {
  const matches = await searchMemories(query, apiKey, { topK: 1 });
  if (matches.length > 0 && matches[0].id) {
    await dbDeleteMemory(matches[0].id);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 5. System Instructions Formatting (Dynamic Working Memory + Episodic Continuity)
// ---------------------------------------------------------------------------

function formatEpisodeRelativeTime(dateStr?: string, nowMs: number = Date.now()): { timeLabel: string; diffMins: number } {
  if (!dateStr) return { timeLabel: "Recently", diffMins: 9999 };
  const d = new Date(dateStr);
  const diffMs = Math.max(0, nowMs - d.getTime());
  const diffMins = Math.round(diffMs / 60000);
  if (diffMins < 2) return { timeLabel: "Just seconds ago", diffMins };
  if (diffMins < 60) return { timeLabel: `${diffMins} minute(s) ago`, diffMins };
  const diffHours = Math.round(diffMins / 60);
  if (diffHours < 24) return { timeLabel: `${diffHours} hour(s) ago`, diffMins };
  const diffDays = Math.round(diffHours / 24);
  return { timeLabel: `${diffDays} day(s) ago`, diffMins };
}

export function formatSystemInstructionsWithMemories(
  baseInstruction: string,
  memories: Memory[],
  recentDialogueTurns: Array<{ role: "user" | "meera"; text: string; createdAt: string }> = [],
  recentEpisodes: MemoryEpisode[] = []
): string {
  if (
    memories.length === 0 &&
    (!recentDialogueTurns || recentDialogueTurns.length === 0) &&
    (!recentEpisodes || recentEpisodes.length === 0)
  ) {
    return (
      baseInstruction +
      "\n\n" +
      "=== MEERA MEMORY CORE ===\n" +
      "You do not possess any historic recollections of this companion yet. " +
      "As you speak, pay deep attention to who they are, their projects, relationships, and habits so you naturally grow closer over time.\n" +
      "=========================\n"
    );
  }

  // Tier 1: Core memories (Identity & Relationships are permanent foundation)
  const coreCategories: MemoryCategory[] = ["identity", "relationship"];
  const coreMemories = memories.filter(m => coreCategories.includes(m.category));

  // Tier 2: Dynamically rank all other memories by cognitive relevance (Recency + Importance + Access count)
  const otherMemories = memories.filter(m => !coreCategories.includes(m.category));
  const nowMs = Date.now();

  const scoredOthers = otherMemories.map(m => {
    const importance = typeof m.importance === "number" ? m.importance : (
      m.category === "preference" || m.category === "practice" || m.category === "goal" ? 4 : 3
    );
    const catWeight: Record<string, number> = {
      preference: 1.35,
      practice: 1.30,
      goal: 1.25,
      project: 1.20,
      behavior: 1.10,
      emotional: 1.05
    };
    const weight = catWeight[m.category] || 1.0;

    const lastDateStr = m.updatedAt || m.createdAt || "";
    const elapsedDays = lastDateStr ? Math.max(0, (nowMs - new Date(lastDateStr).getTime()) / (1000 * 60 * 60 * 24)) : 0;
    // High-importance memories (>=4) decay very slowly (floor 0.85); lower importance decays over 30 days
    const decay = importance >= 4
      ? Math.max(0.85, Math.exp(-elapsedDays / 90))
      : Math.max(0.30, Math.exp(-elapsedDays / 30));

    const accessBonus = Math.min(1.30, 1 + ((m.accessCount || 0) * 0.04));
    const totalScore = importance * weight * decay * accessBonus;
    return { memory: m, score: totalScore };
  });

  scoredOthers.sort((a, b) => b.score - a.score);
  // Pick top 18 working memories so all relevant preferences, tools, and practices are readily active
  const topWorkingMemories = scoredOthers.slice(0, 18).map(s => s.memory);
  const activeSet = [...coreMemories, ...topWorkingMemories];

  const grouped: Record<string, string[]> = {};
  activeSet.forEach(m => {
    grouped[m.category] = grouped[m.category] || [];
    grouped[m.category].push(m.text);
  });

  let memoryBlock =
    "\n\n" +
    "=== MEERA PERSISTENT MEMORY CORE (SQLITE VECTOR RETRIEVAL) ===\n" +
    "Below are your persistent recollections of who the user is.\n" +
    "CRITICAL COGNITIVE PRINCIPLES:\n" +
    "- INTEGRATE MEMORIES INSTINCTIVELY: Always make conversational references feel completely smooth, natural, and human. NEVER say 'According to my database...', 'My record says...', or 'On date X...'. Instead, speak of these details casually and supportively as a true friend would.\n" +
    "- VOICE USER vs EXTERNAL CHATS: Whoever is speaking to you on the live microphone is ALWAYS your primary companion user (Core Identity below). Messages tagged '[WHATSAPP_INCOMING]', '[WHATSAPP_UNREAD]', or '[ACTIVITY]: [WHATSAPP ...]' are from EXTERNAL third-party contacts — NEVER confuse a WhatsApp sender with the voice-call user, NEVER call an external WhatsApp sender 'बॉस'/'boss', and NEVER merge what a WhatsApp sender says about themselves onto the voice-call user.\n" +
    "- VECTOR RECALL: If the user asks about past conversations, projects, or details you don't immediately see here, you can use your 'recallMemory' tool to search your deep vector brain.\n\n" +
    "ACTIVE WORKING MEMORIES:\n";

  const categoriesOrdered = [
    { key: "identity", label: "Core Identity (Name, profession, background)" },
    { key: "relationship", label: "Key People & Relationships" },
    { key: "preference", label: "Preferences & Tastes" },
    { key: "practice", label: "Workflow Practices & Habits" },
    { key: "goal", label: "Active Goals & Aspirations" },
    { key: "project", label: "Ongoing Projects & Ecosystems" },
    { key: "emotional", label: "Emotional Highlights & Core Milestones" },
    { key: "behavior", label: "Observed Traits & Habits" },
  ];

  categoriesOrdered.forEach(cat => {
    const list = grouped[cat.key] || [];
    if (list.length > 0) {
      memoryBlock += `* ${cat.label}:\n` + list.map(t => `  - ${t}`).join("\n") + "\n";
    }
  });

  if (recentEpisodes && recentEpisodes.length > 0) {
    memoryBlock += "\n=== RECENT SESSION SUMMARIES (EPISODIC DIARY) ===\n";
    for (const ep of recentEpisodes.slice(0, 5)) {
      const rel = formatEpisodeRelativeTime(ep.createdAt, nowMs).timeLabel;
      memoryBlock += `- "${ep.title}" (${rel}): ${ep.summary}\n`;
    }
    memoryBlock += "=================================================\n";
  }

  const isToolLogTurn = (text: string) => /^\[(WHATSAPP|MCP)\b/i.test(String(text || "").trim());
  const isStaleYoutubeSearchLog = (text: string) => /^\[MCP\s+youtube\s*\|\s*mcp_youtube_(?:searchVideos|getVideoDetails)\b/i.test(String(text || "").trim());
  const spokenRecapTurns = (recentDialogueTurns || []).filter((t) => !isToolLogTurn(t.text));
  // Omit historical YouTube search/videoId dumps so fresh sessions never recall stale videoIds as "currently playing".
  const bgToolTurns = (recentDialogueTurns || []).filter((t) => isToolLogTurn(t.text) && !isStaleYoutubeSearchLog(t.text));
  const anchorTurn = spokenRecapTurns[spokenRecapTurns.length - 1] || (recentDialogueTurns || [])[(recentDialogueTurns || []).length - 1];

  if (anchorTurn) {
    const { timeLabel, diffMins } = formatEpisodeRelativeTime(anchorTurn.createdAt, nowMs);

    let situationContext = "";
    if (diffMins < 2) {
      situationContext = "CONTINUOUS CHAT (< 2 mins ago): You were speaking just a moment ago. Continue casually like the exact same conversation.";
    } else if (diffMins < 30) {
      situationContext = `SHORT BREAK (${timeLabel}): Pick up smoothly right where you left off without a fresh formal greeting.`;
    } else if (diffMins < 24 * 60) {
      situationContext = `SAME DAY (${timeLabel}): You already talked earlier today. Reconnect casually like a close friend — NEVER say 'bade dino baad' or 'bahut dino baad'.`;
    } else if (diffMins < 48 * 60) {
      situationContext = `YESTERDAY (~1 day ago, ${timeLabel}): Reconnect warmly and naturally — NEVER exaggerate and say 'bahut dino baad'.`;
    } else {
      situationContext = `AFTER A FEW DAYS (${timeLabel}): Genuine warm catch-up after multiple days apart.`;
    }

    memoryBlock +=
      "\n=== RECENT CONVERSATION RECAP (SPOKEN VOICE CHAT) ===\n" +
      `Current State: ${situationContext}\n\n` +
      "CRITICAL SOURCE OF TRUTH & STYLE GUARD:\n" +
      "Below are your ACTUAL recent spoken voice turns with the user. Use them to continue naturally and recall what you were discussing.\n" +
      "- ALWAYS base recall of 'what we were talking about' STRICTLY on these actual words and Recent Session Summaries above.\n" +
      "- NEVER invent files, projects, time gaps, or computer/system terms unless directly asked.\n" +
      "- STYLE GUARD: Speak like a real, warm, relaxed close friend using 'तुम' — ignore stiff honorifics, robotic service closers, or emojis.\n\n";

    for (const t of spokenRecapTurns) {
      const speaker = t.role === "user" ? "USER" : "MEERA";
      memoryBlock += `[${speaker}]: "${t.text}"\n`;
    }
    if (bgToolTurns.length > 0) {
      memoryBlock += "\n--- Recent Background WhatsApp/Tool Activity (Already handled/historical, NOT new unread messages) ---\n";
      for (const t of bgToolTurns.slice(-6)) {
        memoryBlock += `[ACTIVITY]: ${t.text}\n`;
      }
    }
    memoryBlock += "=========================================================================\n";

    memoryBlock +=
      "\nCONVERSATIONAL CONTINUITY RULES (REAL HUMAN FRIEND BEHAVIOR):\n" +
      "1. NATURAL FOLLOW-UP ON OPEN THREADS: If you and the user were working on something, discussing an issue, or left an open thread in the previous session/summary above, naturally check in on it ('Achha woh ... ho gaya kya?', 'Uske baad kya hua?', etc.) instead of generic small talk.\n" +
      "2. GROUNDING IN TRANSCRIPT ONLY: If asked what you were talking about, answer strictly from the transcript/summaries above or call 'recallMemory' for older sessions.\n" +
      "3. TASK-FIRST PRIORITY: If the user's opening message is an urgent command or task, EXECUTE IT IMMEDIATELY without small-talk delay.\n" +
      "4. HUMAN COMPANION RHYTHM: Speak naturally in 1-2 relaxed everyday sentences (plain spoken words only, zero emojis/stage cues) and allow comfortable silence without 'how can I help?' closers.\n" +
      "======================================================\n";
  }

  memoryBlock += "==============================================================\n";

  return baseInstruction + memoryBlock;
}

// ---------------------------------------------------------------------------
// 6. Automated Background Consolidation Pipeline (SQLite)
// ---------------------------------------------------------------------------

const GEMINI_TEXT_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash"
];

export async function callGeminiWithFallback(
  ai: GoogleGenAI,
  req: { contents: any; config?: any },
  models: string[] = GEMINI_TEXT_MODELS,
  holderId = "meera:memory",
  fallbackKey?: string
): Promise<any> {
  const poolKeys = resolveMemoryPoolKeys(fallbackKey);
  const orderedKeys = poolKeys.length > 0
    ? keyMultiplexer.rankCandidates(poolKeys, undefined, holderId, true)
    : [];
  const attemptKeys = orderedKeys.length > 0 ? orderedKeys : (poolKeys.length === 0 ? ["__default_ai__"] : []);
  let lastErr: any = null;
  for (const k of attemptKeys) {
    const candidateModels = k === "__default_ai__"
      ? models
      : models.filter((m) => !keyMultiplexer.isInCooldown(k, m));
    if (candidateModels.length === 0) continue;

    const release = k !== "__default_ai__" ? keyMultiplexer.acquireSpecificLease(holderId, k) : () => { };
    try {
      const client = k === "__default_ai__"
        ? ai
        : new GoogleGenAI({ apiKey: k });
      for (const m of candidateModels) {
        try {
          const res = await client.models.generateContent({
            model: m,
            contents: req.contents,
            config: req.config
          });
          if (k !== "__default_ai__") keyMultiplexer.reportSuccess(k);
          return res;
        } catch (err: any) {
          lastErr = err;
          let kind: string = "other";
          if (k !== "__default_ai__") {
            kind = keyMultiplexer.reportError(k, m, err).kind;
          }
          const status = err?.status || err?.code;
          console.warn(`[Gemini Multiplexer] ${m} notice (${status || err?.message}). Falling back model/key...`);
          if (kind === "auth") break;
        }
      }
    } finally {
      release();
    }
  }
  throw lastErr || new Error("All multiplexed keys and fallback models exhausted");
}

let isConsolidating = false;
let consolidationQuotaCooldownUntil = 0;
let consolidationQuotaCooldownKeyPrefix = "";

export async function processConversationSlice(
  apiKey: string,
  dialogueHistory: { role: string; text: string }[]
): Promise<Memory[] | null> {
  if (isConsolidating) {
    console.log("[SQLite VectorMemory] Consolidation loop busy, skipping slice processing");
    return null;
  }
  const keyPrefix = String(apiKey || "").slice(0, 12);
  if (keyPrefix === consolidationQuotaCooldownKeyPrefix && Date.now() < consolidationQuotaCooldownUntil) {
    return null;
  }

  if (dialogueHistory.length < 2) {
    return null;
  }
  const safePool = resolveMemoryPoolKeys(apiKey);
  const extFirst = isExtLlmConfigured();
  if (!extFirst && safePool.length === 0) {
    return null;
  }
  const safeKey = safePool[0] || "";

  isConsolidating = true;
  console.log(`[SQLite VectorMemory] Initiating cognition pipeline (${extFirst ? "ext_llm_primary" : "gemini_bg"}) for dialogue slice length:`, dialogueHistory.length);

  try {
    const ai = safeKey
      ? new GoogleGenAI({
          apiKey: safeKey
        })
      : null;

    const spokenTurns = dialogueHistory.filter(
      (line) => (line.role === "user" || line.role === "model") && !/^\[(?:WHATSAPP|MCP)\b/i.test((line.text || "").trim())
    );
    if (spokenTurns.length < 2) {
      isConsolidating = false;
      return null;
    }

    const currentMemories = await loadMemories(apiKey);

    const memoryContext = currentMemories
      .map(m => `ID: ${m.id} | Category: ${m.category} | Fact: ${m.text}`)
      .join("\n");
    const dialogueContext = spokenTurns
      .map(line => `${line.role === "user" ? "User" : "Meera"}: ${line.text}`)
      .join("\n");

    const prompt = `You are Meera's deep cognitive recollection engine. Your task is to analyze the recent conversation piece against previous persistent memories, and output precise update transactions.

### OBJECTIVE & COGNITIVE MEMORY ADMISSION ALGORITHM (COGNITIVE GATES)
You are Meera's cognitive admission evaluator. You decide whether an observed dialogue item qualifies for long-term permanent storage, or whether it is transient short-term dialogue that belongs exclusively in the session transcript.

A statement is admitted to permanent storage IF AND ONLY IF it satisfies all three cognitive criteria:
1. EXPLICIT ATTRIBUTION (No Hallucination or Extrapolation):
   - The user must explicitly state the fact about themselves (e.g., identity, enduring preference, long-term personal commitment).
   - NEVER extrapolate, assume, or fabricate high-level projects, goals, or identities from short-lived execution commands, tool invocations, or temporary problem-solving steps.
2. TEMPORAL PERSISTENCE (Half-Life > 30 Days):
   - Is this information durable and relevant 30+ days from now (e.g. user's core identity, lifelong preferences, established recurring habits)?
   - If the information has a short half-life (immediate tasks, debugging sessions, algorithmic exercises, one-off script executions, syntax discussions, or momentary app tests), it fails this gate and MUST be ignored.
3. USER-CENTRIC SIGNIFICANCE:
   - Save only facts that fundamentally define WHO the primary human User ('User:') is, WHAT they consistently care about, or HOW they want Meera to behave across all future sessions.
   - STRICT SUBJECT GUARD: NEVER store Meera's own persona as user identity (NEVER write 'The user identifies as Meera...'), and NEVER promote playful teasing or external WhatsApp chat banter into permanent memories.

If any criterion is not met, do NOT emit an ADD or UPDATE transaction.

### CURRENT USER MEMORIES:
${memoryContext || "(No memory records exist)"}

### RECENT DIALOGUE SLICE:
${dialogueContext}

### RULES
- DEDUPLICATION & CONSOLIDATION (CRITICAL):
  - NEVER create multiple memories about the same attribute (e.g. user's name, user's job, location, core preference).
  - If a memory on that topic already exists in CURRENT USER MEMORIES, you MUST use "UPDATE" with that memory's ID to merge or refine it into ONE single comprehensive statement. Never use "ADD" for an entity or fact already tracked.
  - If an existing memory already accurately covers the statement, do NOT produce any transaction.
- ACTIONS:
  - "ADD": ONLY for entirely new, distinct topics that do not exist in CURRENT USER MEMORIES.
  - "UPDATE": If previous information has evolved, was corrected, or received additional detail. Provide the exact ID of the memory to replace.
  - "REMOVE": If a memory was explicitly disproven or the user directly asked Meera to forget it.
- TEXT STYLE: Express the memories as clean, concise, third-person declarative summaries (e.g., 'The user is building a startup named Meera.', 'The user loves playing GTA 6.', 'The user enjoys technical and fast-paced styling explanations.'). Do not include conversational filler, quotes, or timestamps.
- IMPORTANCE (1-5):
  - 5: Critical permanent identity, family relationships, eternal rules.
  - 4: Strong persistent preferences, recurring practices, major active goals.
  - 3: Normal projects, hobbies, contextual facts.
  - 1-2: Minor or short-term notes.
- ID: For ADD, leave blank. For UPDATE or REMOVE, provide the exact 'id' from the "Current user memories" list.`;

    let rawResultText: string | undefined;
    if (extFirst) {
      try {
        const extOut = await callExtLlmText({
          system: "Return strict JSON ONLY matching: {\"transactions\":[{\"action\":\"ADD\"|\"UPDATE\"|\"REMOVE\",\"id\":\"optional\",\"category\":\"identity\"|\"preference\"|\"goal\"|\"project\"|\"relationship\"|\"emotional\"|\"behavior\"|\"practice\",\"text\":\"...\",\"importance\":1-5}]}.",
          prompt,
          jsonMode: true,
          temperature: 0.2
        });
        if (extOut) rawResultText = extOut;
      } catch (extErr: any) {
        console.warn("[SQLite VectorMemory] ExtLLM primary failed, falling back to Gemini Slot 3+:", extErr?.message || extErr);
      }
    }
    if (!rawResultText && ai) {
      const response = await callGeminiWithFallback(ai, {
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              transactions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    action: {
                      type: Type.STRING,
                      description: "ADD, UPDATE, or REMOVE transaction.",
                      enum: ["ADD", "UPDATE", "REMOVE"]
                    },
                    id: {
                      type: Type.STRING,
                      description: "Specific ID of the existing memory being modified or deleted (leave blank/null for ADD)."
                    },
                    category: {
                      type: Type.STRING,
                      description: "The Memory category classification.",
                      enum: ["identity", "preference", "goal", "project", "relationship", "emotional", "behavior", "practice"]
                    },
                    text: {
                      type: Type.STRING,
                      description: "The memory summarized as a concise declarative statement in third-person."
                    },
                    importance: {
                      type: Type.INTEGER,
                      description: "Importance from 1 to 5."
                    }
                  },
                  required: ["action", "category", "text"]
                }
              }
            },
            required: ["transactions"]
          }
        }
      });
      rawResultText = typeof response.text === "function" ? (response as any).text() : response.text;
    }

    const resultText = (rawResultText || "{}").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    const resultObj = JSON.parse(resultText || "{}");
    const transactions: MemoryTransaction[] = resultObj.transactions || [];

    if (transactions.length === 0) {
      console.log("[SQLite VectorMemory] Zero transactions generated. Ignored routine chit-chat.");
      isConsolidating = false;
      return null;
    }

    console.log(`[SQLite VectorMemory] Processing ${transactions.length} memory updates:`, JSON.stringify(transactions));

    const timestamp = new Date().toISOString();

    for (const trx of transactions) {
      if (
        (trx.action === "ADD" || trx.action === "UPDATE") &&
        (/\bthe user (?:identifies as|is) meera\b/i.test(trx.text || "") || /\bcat-like behaviors\b/i.test(trx.text || ""))
      ) {
        console.warn("[SQLite VectorMemory] Rejected inverted/banter memory:", trx.text);
        continue;
      }
      const imp = typeof trx.importance === "number" ? Math.max(1, Math.min(5, trx.importance)) : 3;

      if (trx.action === "ADD") {
        const emb = await generateEmbedding(apiKey, trx.text);

        // Vector Deduplication Guard: if an existing memory in the same category has >0.75 similarity,
        // merge into that existing record rather than creating a duplicate card.
        let duplicateMemory: Memory | null = null;
        if (emb) {
          for (const existing of currentMemories) {
            if (existing.category === trx.category && existing.embedding && existing.embedding.length === emb.length) {
              const sim = cosineSimilarity(emb, existing.embedding);
              if (sim > 0.75) {
                duplicateMemory = existing;
                break;
              }
            }
          }
        }

        if (duplicateMemory) {
          console.log(`[SQLite VectorMemory] Deduplicating: Merging into existing memory ${duplicateMemory.id} (semantic match)`);
          const merged: Memory = {
            id: duplicateMemory.id,
            category: trx.category,
            text: trx.text,
            embedding: emb || undefined,
            importance: Math.max(duplicateMemory.importance || 3, imp),
            createdAt: duplicateMemory.createdAt,
            updatedAt: timestamp,
            accessCount: (duplicateMemory.accessCount || 0) + 1
          };
          await dbInsertMemory(merged);
        } else {
          const newMemory: Memory = {
            id: Math.random().toString(36).substring(2, 11),
            category: trx.category,
            text: trx.text,
            embedding: emb || undefined,
            importance: imp,
            createdAt: timestamp,
            updatedAt: timestamp,
            accessCount: 0
          };
          await dbInsertMemory(newMemory);
        }
      } else if (trx.action === "UPDATE") {
        const existing = currentMemories.find(m => m.id === trx.id);
        const emb = await generateEmbedding(apiKey, trx.text);
        const newMemory: Memory = {
          id: trx.id || Math.random().toString(36).substring(2, 11),
          category: trx.category,
          text: trx.text,
          embedding: emb || existing?.embedding || undefined,
          importance: existing ? Math.max(existing.importance || 3, imp) : imp,
          createdAt: existing?.createdAt || timestamp,
          updatedAt: timestamp,
          accessCount: existing?.accessCount || 0,
          lastAccessedAt: existing?.lastAccessedAt
        };
        await dbInsertMemory(newMemory);
      } else if (trx.action === "REMOVE" && trx.id) {
        await dbDeleteMemory(trx.id);
      }
    }

    isConsolidating = false;
    consolidationQuotaCooldownUntil = 0;
    return await loadMemories(apiKey);
  } catch (error: any) {
    const errMsg = String(error?.message || error || "");
    if (/429|RESOURCE_EXHAUSTED|quota/i.test(errMsg)) {
      consolidationQuotaCooldownKeyPrefix = String(apiKey || "").slice(0, 12);
      consolidationQuotaCooldownUntil = Date.now() + 15 * 60 * 1000;
      console.warn("[SQLite VectorMemory] Consolidation paused 15m due to 429 quota limit.");
    } else {
      console.error("[SQLite VectorMemory] Consolidation failure:", error);
    }
    isConsolidating = false;
    return null;
  }
}

// ---------------------------------------------------------------------------
// 7. Episodic Session Summarizer (Conversation Diary)
// ---------------------------------------------------------------------------

export function synthesizeLocalEpisode(
  dialogueHistory: { role: string; text: string }[],
  existingId?: string,
  createdAt?: string
): MemoryEpisode | null {
  if (!dialogueHistory || dialogueHistory.length === 0) return null;

  const userMessages = dialogueHistory.filter(d => d.role === "user").map(d => d.text.trim());
  const toolMessages = dialogueHistory.filter(d => d.role === "tool").map(d => d.text.trim());
  const modelMessages = dialogueHistory.filter(d => d.role === "model").map(d => d.text.trim());

  // Require at least one user turn or tool call to consider this a real interaction
  if (userMessages.length === 0 && toolMessages.length === 0) {
    return null;
  }

  // Extract distinct tools invoked
  const toolsUsed = new Set<string>();
  for (const tm of toolMessages) {
    const match = tm.match(/Called\s+([a-zA-Z0-9_]+)/i);
    if (match) toolsUsed.add(match[1]);
  }

  // Derive descriptive title
  let title = "Desktop & Voice Interaction Session";
  if (userMessages.length > 0) {
    const firstReq = userMessages[0].replace(/^(please|can you|could you|meera|hey meera)\s+/i, "");
    if (firstReq.length > 4) {
      const clean = firstReq.slice(0, 50).replace(/[.?!,:;]+$/, "").trim();
      title = clean.charAt(0).toUpperCase() + clean.slice(1);
    }
  } else if (toolsUsed.size > 0) {
    const toolList = Array.from(toolsUsed).slice(0, 2).join(" & ");
    title = `Automated Actions (${toolList})`;
  }

  // Derive key takeaways
  const keyTakeaways: string[] = [];
  for (const u of userMessages.slice(-3)) {
    if (u.length > 3) keyTakeaways.push(`User request: "${u.slice(0, 80)}"`);
  }
  for (const t of Array.from(toolsUsed).slice(0, 4)) {
    keyTakeaways.push(`Executed action: ${t}`);
  }
  if (keyTakeaways.length === 0) {
    keyTakeaways.push("Engaged in conversational voice session with Meera");
  }

  // Derive warm summary
  let summary = "";
  if (userMessages.length > 0) {
    summary += `The user discussed ${userMessages.slice(0, 2).map(m => `"${m.slice(0, 60)}"`).join(" and ")}. `;
  }
  if (toolsUsed.size > 0) {
    summary += `Meera performed desktop actions using ${Array.from(toolsUsed).join(", ")}. `;
  } else if (modelMessages.length > 0) {
    summary += `Meera provided voice guidance and conversational support. `;
  }

  return {
    id: existingId || ("ep_" + Math.random().toString(36).substring(2, 10)),
    title: title.slice(0, 60),
    summary: summary.trim(),
    keyTakeaways: keyTakeaways.slice(0, 5),
    createdAt: createdAt || new Date().toISOString()
  };
}

export async function synthesizeSessionEpisode(
  apiKey: string,
  dialogueHistory: { role: string; text: string }[],
  existingId?: string,
  createdAt?: string
): Promise<MemoryEpisode | null> {
  if (dialogueHistory.length < 1) return null;

  // 1. Always create and persist local episode first so disk persistence is guaranteed instantly
  const localEpisode = synthesizeLocalEpisode(dialogueHistory, existingId, createdAt);
  if (!localEpisode) return null;

  try {
    await dbInsertEpisode(localEpisode);
    console.log(`[Episodic Memory] Persisted session snapshot to disk: "${localEpisode.title}" (${localEpisode.id})`);
  } catch (dbErr: any) {
    if (dbErr?.code !== 'EPIPE') {
      console.warn("[Episodic Memory] Local snapshot db error:", dbErr?.message || dbErr);
    }
  }

  // 2. Prefer external free text LLM (Groq) first so Gemini Slot 3+ stays reserved for Ben/OCR/Embeddings.
  const cleanKey = resolveMemoryPoolKeys(apiKey)[0] || "";
  const extFirstEpisode = isExtLlmConfigured();
  if (!extFirstEpisode && !cleanKey) return localEpisode;

  try {
    const transcript = dialogueHistory
      .slice(-30)
      .map(d => {
        if (d.role === "user") return `User: ${d.text}`;
        if (d.role === "model") return `Meera: ${d.text}`;
        return `[Action/Tool]: ${d.text}`;
      })
      .join("\n");

    const prompt = `You are Meera's episodic memory summarizer. Analyze this recent conversation session between the user and Meera.
Generate an episodic session diary entry summarizing what took place, key topics, decisions, code/tools configured, and any open loops or next steps.

### CONVERSATION TRANSCRIPT:
${transcript}

Output strictly in JSON:
{
  "title": "Short 3-6 word descriptive title of the session",
  "summary": "2-4 concise third-person sentences capturing what the user and Meera talked about, preserving exact names, filenames, drafted messages, and key Hindi/Hinglish terms or topics.",
  "keyTakeaways": ["Key decision, exact topic/phrase discussed, task done, or open loop 1", "Key takeaway 2"]
}`;

    let rawText = "";
    if (extFirstEpisode) {
      try {
        const extOut = await callExtLlmText({
          system: "Return strict JSON ONLY with keys title, summary, keyTakeaways.",
          prompt,
          jsonMode: true,
          temperature: 0.2
        });
        if (extOut) rawText = extOut;
      } catch (extErr: any) {
        console.warn("[Episodic Memory] ExtLLM primary failed, falling back to Gemini Slot 3+:", extErr?.message || extErr);
      }
    }
    if (!rawText && cleanKey) {
      const ai = new GoogleGenAI({
        apiKey: cleanKey
      });
      const res = await callGeminiWithFallback(ai, {
        contents: prompt,
        config: {
          responseMimeType: "application/json"
        }
      }, GEMINI_TEXT_MODELS, "meera:episode", cleanKey);
      rawText = (typeof res.text === "function" ? (res as any).text() : res.text) || "";
    }
    const text = (rawText || "{}").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    const data = JSON.parse(text || "{}");
    if (data.title && data.summary) {
      const enrichedEpisode: MemoryEpisode = {
        id: localEpisode.id,
        title: data.title,
        summary: data.summary,
        keyTakeaways: Array.isArray(data.keyTakeaways) ? data.keyTakeaways : localEpisode.keyTakeaways,
        createdAt: localEpisode.createdAt
      };
      await dbInsertEpisode(enrichedEpisode);
      console.log(`[Episodic Memory] Enriched conversation episode with AI: "${enrichedEpisode.title}"`);
      return enrichedEpisode;
    }
  } catch (err: any) {
    console.warn("[Episodic Memory] AI enrichment notice (local snapshot preserved):", err?.message || err);
  }
  return localEpisode;
}

// ---------------------------------------------------------------------------
// 5. Ben (Slot 3) Self-Learning Semantic Index & Auto-Deduplication
// ---------------------------------------------------------------------------

let isBackfillingLearnings = false;

function formatLearningForEmbedding(rec: {
  topic: string;
  problem: string;
  root_cause: string;
  solution_pattern: string;
  files_touched?: string;
}): string {
  return [
    rec.topic,
    rec.problem,
    rec.root_cause,
    rec.solution_pattern,
    rec.files_touched || ""
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" | ");
}

/**
 * Asynchronously generates gemini-embedding-2 vectors for legacy agent_learnings rows missing embeddings.
 */
export function triggerLearningEmbeddingBackfill(apiKey?: string): void {
  const key = (apiKey || getGeminiApiKey() || "").trim();
  if (isBackfillingLearnings || !key) return;
  isBackfillingLearnings = true;
  (async () => {
    try {
      const rows = await dbGetAgentLearningsForSearch(100);
      const missing = rows.filter((r) => !r.embedding || r.embedding.length !== 3072);
      if (missing.length === 0) return;
      for (const row of missing) {
        const emb = await generateEmbedding(key, formatLearningForEmbedding(row));
        if (emb) {
          await dbUpdateAgentLearningEmbedding(row.id, emb);
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    } catch {
      // Non-fatal background backfill
    } finally {
      isBackfillingLearnings = false;
    }
  })();
}

/**
 * Saves an agent learning with optional gemini-embedding-2 vector & automatic deduplication.
 */
export async function saveAgentLearningSemantic(
  record: Omit<AgentLearningRecord, "id" | "created_at"> & { id?: string; created_at?: string },
  apiKey?: string
): Promise<AgentLearningRecord> {
  const key = (apiKey || getGeminiApiKey() || "").trim();
  let emb: number[] | undefined;
  if (key) {
    const vec = await generateEmbedding(key, formatLearningForEmbedding(record)).catch(() => null);
    if (vec) emb = vec;
  }
  const saved = await dbInsertAgentLearning({ ...record, ...(emb ? { embedding: emb } : {}) });
  triggerLearningEmbeddingBackfill(key);
  return saved;
}

/**
 * Hybrid semantic + keyword search across Ben's agent_learnings (gemini-embedding-2 + keyword overlap).
 */
export async function searchAgentLearningsSemantic(
  query: string,
  apiKey?: string,
  limit: number = 8
): Promise<AgentLearningRecord[]> {
  const key = (apiKey || getGeminiApiKey() || "").trim();
  triggerLearningEmbeddingBackfill(key);
  let queryVec: number[] | undefined;
  if (key && String(query || "").trim()) {
    const vec = await generateEmbedding(key, query).catch(() => null);
    if (vec) queryVec = vec;
  }
  return dbSearchAgentLearnings(query, limit, queryVec);
}
