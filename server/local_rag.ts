/**
 * MEERA Local Doc Deep-Research RAG (SQLite FTS5 + BM25 Multi-Hop)
 * Indexes local folders incrementally using MEERA's document parsers
 * (.pdf, .docx, .pptx, .md, .txt, .ts, .js, .py, .json, .csv, etc.)
 * into %APPDATA%\MEERA\local_rag.db via Python SQLite FTS5.
 */
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { FileEngine } from "./desktop/core/files";
import { DATA_DIR } from "./server_paths";

const RAG_DB_PATH = path.join(DATA_DIR, "local_rag.db");

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "dist", "build", "out", ".next",
  "__pycache__", ".venv", "venv", "$recycle.bin", "system volume information",
  "appdata", ".cache", ".wwebjs_cache", "windows", "program files"
]);

const INDEXABLE_EXTS = new Set([
  ".pdf", ".docx", ".pptx",
  ".txt", ".md", ".markdown", ".rst", ".csv", ".log", ".json", ".yaml", ".yml",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".ps1", ".sh", ".bat",
  ".html", ".htm", ".xml", ".sql", ".c", ".cpp", ".h", ".java"
]);

const MAX_FILE_BYTES = 12 * 1024 * 1024; // 12 MB safety cap per document
const DEFAULT_MAX_CHARS = 160_000;

export interface RagSearchHit {
  doc_path: string;
  folder: string;
  title: string;
  chunk_index: number;
  content: string;
  bm25: number;
  snippet: string;
}

export interface RagStatusResult {
  ok: boolean;
  engine: string;
  db_path: string;
  docs_count: number;
  chunks_count: number;
  folders: string[];
  recent_docs: Array<{ path: string; title: string; chunks: number; indexed_at: string }>;
  error?: string;
}

function resolveRagWorkerScript(): string | null {
  const candidates = [
    path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "local_rag_worker.py"),
    path.join(__dirname, "local_rag_worker.py"),
    path.join(process.cwd(), "dist", "local_rag_worker.py"),
    path.join(process.cwd(), "server", "local_rag_worker.py")
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function runPythonRagWorker(payload: Record<string, any>, timeoutMs = 45000): Promise<any> {
  const scriptPath = resolveRagWorkerScript();
  if (!scriptPath) {
    return Promise.resolve({ ok: false, error: "local_rag_worker.py not found." });
  }
  const reqBody = JSON.stringify({ db_path: RAG_DB_PATH, ...payload });
  return new Promise((resolve) => {
    const child = spawn("python", [scriptPath], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      resolve({ ok: false, error: `FTS5 worker timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout?.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim() || "{}");
        resolve(parsed);
      } catch {
        resolve({ ok: false, error: stderr.trim() || `FTS5 worker exited (${code})` });
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    try {
      child.stdin?.end(reqBody, "utf8");
    } catch (e: any) {
      clearTimeout(timer);
      resolve({ ok: false, error: e?.message || "Failed writing stdin to FTS5 worker" });
    }
  });
}

function resolveUserFolder(rawFolder: string): string {
  const home = os.homedir();
  const oneDrive = process.env.OneDrive || path.join(home, "OneDrive");
  let cleaned = String(rawFolder || "").trim();
  if (!cleaned) cleaned = "~/Documents";
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(home, cleaned.slice(2));
  }
  const lower = cleaned.toLowerCase();
  const aliases: Record<string, string[]> = {
    desktop: [path.join(home, "Desktop"), path.join(oneDrive, "Desktop")],
    documents: [path.join(home, "Documents"), path.join(oneDrive, "Documents")],
    downloads: [path.join(home, "Downloads")]
  };
  if (aliases[lower]) {
    const hit = aliases[lower].find((p) => fs.existsSync(p));
    if (hit) return hit;
  }
  const resolved = path.resolve(cleaned);
  if (!fs.existsSync(resolved) && resolved.startsWith(home)) {
    const rel = path.relative(home, resolved);
    const od = path.join(oneDrive, rel);
    if (fs.existsSync(od)) return od;
  }
  return resolved;
}

export function getDefaultRagFolders(): string[] {
  const candidates = ["~/Documents", "~/Desktop", "~/Downloads"]
    .map(resolveUserFolder)
    .filter((p) => fs.existsSync(p));
  return Array.from(new Set(candidates));
}

function splitIntoChunks(text: string, chunkChars = 900, overlap = 140): string[] {
  const clean = String(text || "").replace(/\r\n/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim();
  if (!clean) return [];
  if (clean.length <= chunkChars) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length && chunks.length < 180) {
    let end = Math.min(clean.length, start + chunkChars);
    if (end < clean.length) {
      const lastBreak = clean.lastIndexOf("\n", end);
      const lastSpace = clean.lastIndexOf(" ", end);
      if (lastBreak > start + chunkChars * 0.55) end = lastBreak;
      else if (lastSpace > start + chunkChars * 0.65) end = lastSpace;
    }
    const piece = clean.slice(start, end).trim();
    if (piece.length >= 20) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 120, end - overlap);
  }
  return chunks;
}

async function collectCandidateFiles(
  rootFolder: string,
  maxFiles: number
): Promise<Array<{ fullPath: string; size: number; mtimeMs: number; ext: string }>> {
  const results: Array<{ fullPath: string; size: number; mtimeMs: number; ext: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootFolder, depth: 0 }];
  const maxDepth = 5;

  while (queue.length > 0 && results.length < maxFiles) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      const name = ent.name;
      if (!name || name.startsWith(".") || name.startsWith("~$")) continue;
      const fullPath = path.join(dir, name);

      if (ent.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(name.toLowerCase())) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (!INDEXABLE_EXTS.has(ext)) continue;

      try {
        const st = await fs.promises.stat(fullPath);
        if (st.size < 16 || st.size > MAX_FILE_BYTES) continue;
        results.push({ fullPath, size: st.size, mtimeMs: Math.round(st.mtimeMs), ext });
      } catch { }
    }
  }
  return results;
}

export async function getLocalRagStatus(): Promise<RagStatusResult> {
  const res = await runPythonRagWorker({ action: "status" }, 10000);
  if (!res?.ok) {
    return {
      ok: false,
      engine: "sqlite_fts5_bm25",
      db_path: RAG_DB_PATH,
      docs_count: 0,
      chunks_count: 0,
      folders: [],
      recent_docs: [],
      error: res?.error || "FTS5 index unavailable"
    };
  }
  return {
    ok: true,
    engine: res.engine || "sqlite_fts5_bm25",
    db_path: RAG_DB_PATH,
    docs_count: res.docs_count || 0,
    chunks_count: res.chunks_count || 0,
    folders: res.folders || [],
    recent_docs: res.recent_docs || []
  };
}

export async function indexLocalFolders(
  folders?: string[],
  maxFilesPerFolder: number = 150
): Promise<{
  ok: boolean;
  folders_scanned: string[];
  files_discovered: number;
  files_indexed: number;
  files_skipped_unchanged: number;
  chunks_indexed: number;
  errors: string[];
}> {
  const targetFolders = (folders && folders.length > 0 ? folders : ["~/Documents", "~/Desktop", "~/Downloads"])
    .map(resolveUserFolder)
    .filter((p) => fs.existsSync(p));
  const uniqueFolders = Array.from(new Set(targetFolders));

  if (uniqueFolders.length === 0) {
    return {
      ok: false,
      folders_scanned: [],
      files_discovered: 0,
      files_indexed: 0,
      files_skipped_unchanged: 0,
      chunks_indexed: 0,
      errors: ["None of the requested folders exist."]
    };
  }

  const fileEngine = new FileEngine();
  const limit = Math.max(10, Math.min(500, Math.round(maxFilesPerFolder || 150)));
  const errors: string[] = [];
  let totalDiscovered = 0;
  let totalIndexed = 0;
  let totalSkipped = 0;
  let totalChunks = 0;

  for (const folder of uniqueFolders) {
    const candidates = await collectCandidateFiles(folder, limit);
    totalDiscovered += candidates.length;
    if (candidates.length === 0) continue;

    const metaRes = await runPythonRagWorker({
      action: "get_meta",
      doc_paths: candidates.map((c) => c.fullPath)
    });
    const existingMeta: Record<string, { size: number; mtime_ms: number; chunk_count: number }> =
      metaRes?.ok && metaRes.meta ? metaRes.meta : {};

    const batch: any[] = [];
    for (const item of candidates) {
      const prev = existingMeta[item.fullPath];
      if (prev && prev.size === item.size && prev.mtime_ms === item.mtimeMs && prev.chunk_count > 0) {
        totalSkipped++;
        continue;
      }
      try {
        const parsed = await fileEngine.readDocumentText(item.fullPath, DEFAULT_MAX_CHARS);
        if (!parsed.ok || !parsed.text?.trim()) continue;
        const chunks = splitIntoChunks(parsed.text);
        if (chunks.length === 0) continue;
        batch.push({
          doc_path: item.fullPath,
          folder,
          title: path.basename(item.fullPath),
          ext: item.ext,
          size: item.size,
          mtime_ms: item.mtimeMs,
          indexed_at: new Date().toISOString(),
          chunks
        });
      } catch (e: any) {
        errors.push(`${path.basename(item.fullPath)}: ${e?.message || e}`);
      }

      if (batch.length >= 20) {
        const up = await runPythonRagWorker({ action: "upsert_batch", docs: batch }, 45000);
        if (up?.ok) {
          totalIndexed += up.upserted_docs || 0;
          totalChunks += up.upserted_chunks || 0;
        } else if (up?.error) {
          errors.push(up.error);
        }
        batch.length = 0;
      }
    }

    if (batch.length > 0) {
      const up = await runPythonRagWorker({ action: "upsert_batch", docs: batch }, 45000);
      if (up?.ok) {
        totalIndexed += up.upserted_docs || 0;
        totalChunks += up.upserted_chunks || 0;
      } else if (up?.error) {
        errors.push(up.error);
      }
    }
  }

  return {
    ok: true,
    folders_scanned: uniqueFolders,
    files_discovered: totalDiscovered,
    files_indexed: totalIndexed,
    files_skipped_unchanged: totalSkipped,
    chunks_indexed: totalChunks,
    errors: errors.slice(0, 10)
  };
}

export async function clearLocalRagIndex(folderPath?: string): Promise<{ ok: boolean; error?: string }> {
  const folder = folderPath ? resolveUserFolder(folderPath) : "";
  return runPythonRagWorker({ action: "clear", folder }, 15000);
}

export async function searchLocalRag(
  query: string,
  folderPath?: string,
  topK: number = 8
): Promise<{ ok: boolean; hits: RagSearchHit[]; error?: string }> {
  const folder = folderPath ? resolveUserFolder(folderPath) : "";
  const res = await runPythonRagWorker({ action: "search", query, folder, top_k: topK }, 15000);
  if (!res?.ok) return { ok: false, hits: [], error: res?.error || "Search failed" };
  return { ok: true, hits: Array.isArray(res.hits) ? res.hits : [] };
}

function extractFollowupKeywords(hits: RagSearchHit[], originalQuery: string): string {
  const origTokens = new Set((originalQuery.toLowerCase().match(/[\w\u0900-\u097F]{3,}/g) || []));
  const freq = new Map<string, number>();
  const stop = new Set(["the", "and", "for", "that", "this", "with", "from", "are", "was", "have", "not", "your", "you", "can", "hai", "hain", "mein", "aur", "par", "nahi", "kya", "kar"]);
  for (const h of hits.slice(0, 4)) {
    const tokens = h.content.toLowerCase().match(/[a-z\u0900-\u097F]{4,}/g) || [];
    for (const t of tokens) {
      if (stop.has(t) || origTokens.has(t)) continue;
      freq.set(t, (freq.get(t) || 0) + 1);
    }
  }
  const ranked = Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
  return ranked.join(" ");
}

export async function localDeepResearch(
  query: string,
  opts?: {
    folderPath?: string;
    topK?: number;
    autoIndexIfEmpty?: boolean;
    synthesize?: (prompt: string) => Promise<string | null>;
  }
): Promise<{
  ok: boolean;
  query: string;
  indexed_docs_total: number;
  sources: string[];
  answer?: string;
  passages: Array<{ file: string; path: string; chunk_index: number; snippet: string; excerpt: string; score: number }>;
  error?: string;
}> {
  const q = String(query || "").trim();
  if (!q) {
    return { ok: false, query: "", indexed_docs_total: 0, sources: [], passages: [], error: "query is required." };
  }

  let status = await getLocalRagStatus();
  if ((opts?.autoIndexIfEmpty !== false) && (status.docs_count === 0 || opts?.folderPath)) {
    const folders = opts?.folderPath ? [opts.folderPath] : ["~/Documents", "~/Desktop", "~/Downloads"];
    await indexLocalFolders(folders, opts?.folderPath ? 150 : 80);
    status = await getLocalRagStatus();
  }

  const topK = Math.max(3, Math.min(12, Math.round(opts?.topK || 6)));
  const hop1 = await searchLocalRag(q, opts?.folderPath, topK);
  let combinedHits = [...hop1.hits];

  // Multi-hop expansion: if few hits, follow top keywords from hop 1
  if (combinedHits.length > 0 && combinedHits.length < 4) {
    const hop2Query = extractFollowupKeywords(combinedHits, q);
    if (hop2Query) {
      const hop2 = await searchLocalRag(`${q} ${hop2Query}`, opts?.folderPath, 4);
      const seen = new Set(combinedHits.map((h) => `${h.doc_path}#${h.chunk_index}`));
      for (const h of hop2.hits) {
        const key = `${h.doc_path}#${h.chunk_index}`;
        if (!seen.has(key)) {
          seen.add(key);
          combinedHits.push(h);
        }
      }
    }
  }

  const topHits = combinedHits.slice(0, topK);
  let neighborMap: Record<string, Array<{ chunk_index: number; content: string }>> = {};
  if (topHits.length > 0) {
    const nRes = await runPythonRagWorker({
      action: "neighbors",
      pairs: topHits.slice(0, 4).map((h) => ({ doc_path: h.doc_path, chunk_index: h.chunk_index }))
    });
    if (nRes?.ok && nRes.neighbors) neighborMap = nRes.neighbors;
  }

  const passages = topHits.map((h) => {
    const nKey = `${h.doc_path}#${h.chunk_index}`;
    const mergedText = Array.isArray(neighborMap[nKey]) && neighborMap[nKey].length > 0
      ? neighborMap[nKey].map((x) => x.content).join("\n")
      : h.content;
    return {
      file: h.title,
      path: h.doc_path,
      chunk_index: h.chunk_index,
      snippet: h.snippet || h.content.slice(0, 220),
      excerpt: mergedText.slice(0, 1400),
      score: Number((-h.bm25).toFixed(3))
    };
  });

  const sources = Array.from(new Set(passages.map((p) => p.path)));
  let synthesized: string | undefined;

  if (opts?.synthesize && passages.length > 0) {
    try {
      const contextBlock = passages
        .map((p, i) => `[Source ${i + 1}: ${p.file} (${p.path})]\n${p.excerpt.slice(0, 1000)}`)
        .join("\n\n");
      const out = await opts.synthesize(
        `You are MEERA doing offline/local document deep research. Answer Sourabh's question strictly using ONLY the local document excerpts below, citing filenames naturally. If the excerpts don't contain the answer, say so clearly.\n\nQuestion: ${q}\n\nLocal Documents:\n${contextBlock}`
      );
      if (out && out.trim()) synthesized = out.trim();
    } catch { }
  }

  return {
    ok: true,
    query: q,
    indexed_docs_total: status.docs_count,
    sources,
    ...(synthesized ? { answer: synthesized } : {}),
    passages
  };
}
