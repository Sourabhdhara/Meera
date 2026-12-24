/**
 * MEERA 100% Pure TypeScript Local Doc Deep-Research RAG
 * Uses SQLite FTS4 (sql.js WASM, tokenize=unicode61, snippet(), offsets())
 * with BM25 multi-hop scoring — zero Python or external binaries required.
 */
import fs from "fs";
import os from "os";
import path from "path";
import initSqlJs, { Database } from "sql.js";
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

const MAX_FILE_BYTES = 12 * 1024 * 1024;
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

let ragDbPromise: Promise<Database> | null = null;
let ragDbInstance: Database | null = null;

function resolveSqlWasmPath(): string {
  const candidates = [
    path.join(process.cwd(), "node_modules", "sql.js", "dist", "sql-wasm.wasm"),
    path.join(process.env.MEERA_APP_ROOT || process.cwd(), "node_modules", "sql.js", "dist", "sql-wasm.wasm"),
    ...(typeof __dirname !== "undefined" ? [path.join(__dirname, "..", "node_modules", "sql.js", "dist", "sql-wasm.wasm")] : [])
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

async function getRagDb(customDbPath?: string): Promise<Database> {
  if (!customDbPath && ragDbInstance) return ragDbInstance;
  if (!customDbPath && ragDbPromise) return ragDbPromise;

  const targetPath = customDbPath || RAG_DB_PATH;
  const loader = (async () => {
    const wasmFile = resolveSqlWasmPath();
    const SQL = await initSqlJs({
      locateFile: () => wasmFile
    });
    let db: Database;
    if (fs.existsSync(targetPath)) {
      try {
        db = new SQL.Database(fs.readFileSync(targetPath));
      } catch {
        db = new SQL.Database();
      }
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      db = new SQL.Database();
    }

    db.run(`
      CREATE TABLE IF NOT EXISTS docs_meta (
        doc_path TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        title TEXT NOT NULL,
        ext TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_docs_meta_folder ON docs_meta(folder);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts4(
        doc_path,
        folder,
        title,
        chunk_index,
        content,
        tokenize=unicode61
      );
    `);

    if (!customDbPath) ragDbInstance = db;
    return db;
  })();

  if (!customDbPath) {
    ragDbPromise = loader;
    try {
      return await loader;
    } catch (e) {
      ragDbPromise = null;
      throw e;
    }
  }
  return loader;
}

function flushRagDbToDisk(db: Database, customDbPath?: string): void {
  const targetPath = customDbPath || RAG_DB_PATH;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, Buffer.from(db.export()));
  fs.renameSync(tmpPath, targetPath);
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

function tokenizeQueryTerms(rawQuery: string): string[] {
  const rawMatches: string[] = String(rawQuery || "").match(/[\p{L}\p{M}\p{N}_]+/gu) || [];
  const matches = rawMatches.filter((w) => w.length >= 2);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const low = m.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(m);
    }
    if (out.length >= 14) break;
  }
  return out;
}

function buildFts4Query(terms: string[], mode: "and" | "or"): string {
  if (terms.length === 0) return "";
  const safe = terms.map((t) => `"${t.replace(/"/g, "")}"`);
  return mode === "or" ? safe.join(" OR ") : safe.join(" ");
}

/** Computes BM25 score across SQLite FTS4 hits using offsets(chunks_fts) term occurrences. */
function computeBm25Score(
  terms: string[],
  offsetsStr: string,
  title: string,
  content: string,
  totalChunks: number
): number {
  const docLen = Math.max(20, content.split(/\s+/).length);
  const avgDocLen = 140;
  const k1 = 1.5;
  const b = 0.75;

  // FTS4 offsets() yields tuples of 4 ints: [colIdx, termIdx, byteOffset, byteLen]
  const nums = String(offsetsStr || "").trim().split(/\s+/).map(Number).filter(Number.isFinite);
  const termFreqs = new Map<number, number>();
  for (let i = 0; i + 3 < nums.length; i += 4) {
    const colIdx = nums[i];
    const termIdx = nums[i + 1];
    const weight = colIdx === 2 ? 2.5 : 1.0; // Boost title matches
    termFreqs.set(termIdx, (termFreqs.get(termIdx) || 0) + weight);
  }

  let score = 0;
  const lowTitle = title.toLowerCase();
  for (let ti = 0; ti < terms.length; ti++) {
    const tf = termFreqs.get(ti) || (lowTitle.includes(terms[ti].toLowerCase()) ? 1 : 0);
    if (tf <= 0) continue;
    const idf = Math.log(1 + (Math.max(1, totalChunks) + 0.5) / 1.5);
    const denom = tf + k1 * (1 - b + b * (docLen / avgDocLen));
    score += idf * ((tf * (k1 + 1)) / denom);
  }
  return score;
}

export async function getLocalRagStatus(): Promise<RagStatusResult> {
  try {
    const db = await getRagDb();
    const docCount = Number(db.exec("SELECT COUNT(*) FROM docs_meta")[0]?.values?.[0]?.[0] || 0);
    const chunkCount = Number(db.exec("SELECT COUNT(*) FROM chunks_fts")[0]?.values?.[0]?.[0] || 0);
    const foldersRows = db.exec("SELECT DISTINCT folder FROM docs_meta ORDER BY folder ASC LIMIT 50")[0]?.values || [];
    const recentRows = db.exec("SELECT doc_path, title, chunk_count, indexed_at FROM docs_meta ORDER BY indexed_at DESC LIMIT 20")[0]?.values || [];
    return {
      ok: true,
      engine: "sqlite_fts4_bm25_js",
      db_path: RAG_DB_PATH,
      docs_count: docCount,
      chunks_count: chunkCount,
      folders: foldersRows.map((r) => String(r[0] || "")),
      recent_docs: recentRows.map((r) => ({
        path: String(r[0] || ""),
        title: String(r[1] || ""),
        chunks: Number(r[2] || 0),
        indexed_at: String(r[3] || "")
      }))
    };
  } catch (e: any) {
    return {
      ok: false,
      engine: "sqlite_fts4_bm25_js",
      db_path: RAG_DB_PATH,
      docs_count: 0,
      chunks_count: 0,
      folders: [],
      recent_docs: [],
      error: e?.message || String(e)
    };
  }
}

let ragIndexMutex: Promise<void> = Promise.resolve();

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
  let releaseMutex!: () => void;
  const prevLock = ragIndexMutex;
  ragIndexMutex = new Promise<void>((res) => { releaseMutex = res; });
  await prevLock;

  try {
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

  const db = await getRagDb();
  const fileEngine = new FileEngine();
  const limit = Math.max(10, Math.min(500, Math.round(maxFilesPerFolder || 150)));
  const errors: string[] = [];
  let totalDiscovered = 0;
  let totalIndexed = 0;
  let totalSkipped = 0;
  let totalChunks = 0;

  // Phase 1 (async filesystem & document extraction OUTSIDE SQLite transaction to prevent nested TX races)
  const pendingDocs: Array<{
    folder: string;
    fullPath: string;
    ext: string;
    size: number;
    mtimeMs: number;
    chunks: string[];
  }> = [];

  const metaCheckStmt = db.prepare("SELECT size, mtime_ms, chunk_count FROM docs_meta WHERE doc_path = ?");
  const toParse: Array<{ folder: string; fullPath: string; ext: string; size: number; mtimeMs: number }> = [];
  try {
    for (const folder of uniqueFolders) {
      const candidates = await collectCandidateFiles(folder, limit);
      totalDiscovered += candidates.length;
      for (const item of candidates) {
        metaCheckStmt.bind([item.fullPath]);
        const hasPrev = metaCheckStmt.step();
        const prevRow = hasPrev ? metaCheckStmt.get() : null;
        metaCheckStmt.reset();
        if (
          prevRow &&
          Number(prevRow[0]) === item.size &&
          Number(prevRow[1]) === item.mtimeMs &&
          Number(prevRow[2]) > 0
        ) {
          totalSkipped++;
          continue;
        }
        toParse.push({ folder, ...item });
      }
    }
  } finally {
    metaCheckStmt.free();
  }

  for (const item of toParse) {
    try {
      const parsed = await fileEngine.readDocumentText(item.fullPath, DEFAULT_MAX_CHARS);
      if (!parsed.ok || !parsed.text?.trim()) continue;
      const chunks = splitIntoChunks(parsed.text);
      if (chunks.length === 0) continue;
      pendingDocs.push({ ...item, chunks });
    } catch (e: any) {
      errors.push(`${path.basename(item.fullPath)}: ${e?.message || e}`);
    }
  }

  // Phase 2 (purely synchronous atomic SQLite commit)
  const delChunksStmt = db.prepare("DELETE FROM chunks_fts WHERE doc_path = ?");
  const insChunkStmt = db.prepare("INSERT INTO chunks_fts(doc_path, folder, title, chunk_index, content) VALUES (?, ?, ?, ?, ?)");
  const upsertMetaStmt = db.prepare(`
    INSERT INTO docs_meta(doc_path, folder, title, ext, size, mtime_ms, chunk_count, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_path) DO UPDATE SET
      folder=excluded.folder,
      title=excluded.title,
      ext=excluded.ext,
      size=excluded.size,
      mtime_ms=excluded.mtime_ms,
      chunk_count=excluded.chunk_count,
      indexed_at=excluded.indexed_at
  `);

  try {
    if (pendingDocs.length > 0) {
      db.run("BEGIN TRANSACTION;");
      for (const doc of pendingDocs) {
        delChunksStmt.run([doc.fullPath]);
        for (let ci = 0; ci < doc.chunks.length; ci++) {
          insChunkStmt.run([doc.fullPath, doc.folder, path.basename(doc.fullPath), ci, doc.chunks[ci]]);
          totalChunks++;
        }
        upsertMetaStmt.run([
          doc.fullPath,
          doc.folder,
          path.basename(doc.fullPath),
          doc.ext,
          doc.size,
          doc.mtimeMs,
          doc.chunks.length,
          new Date().toISOString()
        ]);
        totalIndexed++;
      }
      db.run("COMMIT;");
    }
  } catch (txErr: any) {
    try { db.run("ROLLBACK;"); } catch { }
    errors.push(txErr?.message || String(txErr));
  } finally {
    delChunksStmt.free();
    insChunkStmt.free();
    upsertMetaStmt.free();
  }

  flushRagDbToDisk(db);
  return {
    ok: true,
    folders_scanned: uniqueFolders,
    files_discovered: totalDiscovered,
    files_indexed: totalIndexed,
    files_skipped_unchanged: totalSkipped,
    chunks_indexed: totalChunks,
    errors: errors.slice(0, 10)
  };
  } finally {
    releaseMutex();
  }
}

export async function clearLocalRagIndex(folderPath?: string): Promise<{ ok: boolean; error?: string }> {
  let releaseMutex!: () => void;
  const prevLock = ragIndexMutex;
  ragIndexMutex = new Promise<void>((res) => { releaseMutex = res; });
  await prevLock;
  try {
    const db = await getRagDb();
    const folder = folderPath ? resolveUserFolder(folderPath) : "";
    if (folder) {
      db.run("DELETE FROM chunks_fts WHERE LOWER(folder) LIKE LOWER(?)", [`${folder}%`]);
      db.run("DELETE FROM docs_meta WHERE LOWER(folder) LIKE LOWER(?)", [`${folder}%`]);
    } else {
      db.run("DELETE FROM chunks_fts");
      db.run("DELETE FROM docs_meta");
    }
    flushRagDbToDisk(db);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    releaseMutex();
  }
}

export async function searchLocalRag(
  query: string,
  folderPath?: string,
  topK: number = 8
): Promise<{ ok: boolean; hits: RagSearchHit[]; error?: string }> {
  try {
    const db = await getRagDb();
    const limit = Math.max(1, Math.min(30, Math.round(topK || 8)));
    const terms = tokenizeQueryTerms(query);
    if (terms.length === 0) return { ok: true, hits: [] };

    const folderFilter = folderPath ? resolveUserFolder(folderPath) : "";
    const totalChunks = Number(db.exec("SELECT COUNT(*) FROM chunks_fts")[0]?.values?.[0]?.[0] || 1);
    const hits: RagSearchHit[] = [];
    const seen = new Set<string>();

    for (const mode of ["and", "or"] as const) {
      const ftsQ = buildFts4Query(terms, mode);
      if (!ftsQ) continue;

      let sql = `
        SELECT doc_path, folder, title, chunk_index, content,
               snippet(chunks_fts, '[', ']', '...', 4, 18) AS snip,
               offsets(chunks_fts) AS offs
        FROM chunks_fts
        WHERE chunks_fts MATCH ?
      `;
      const params: any[] = [ftsQ];
      if (folderFilter) {
        sql += " AND LOWER(folder) LIKE LOWER(?)";
        params.push(`${folderFilter}%`);
      }
      sql += " LIMIT 48";

      const stmt = db.prepare(sql);
      stmt.bind(params);
      try {
        while (stmt.step()) {
          const row = stmt.get();
          const docPath = String(row[0] || "");
          const chunkIdx = Number(row[3] || 0);
          const key = `${docPath}#${chunkIdx}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const title = String(row[2] || "");
          const content = String(row[4] || "");
          const bm25 = computeBm25Score(terms, String(row[6] || ""), title, content, totalChunks);
          hits.push({
            doc_path: docPath,
            folder: String(row[1] || ""),
            title,
            chunk_index: chunkIdx,
            content,
            bm25,
            snippet: String(row[5] || "")
          });
        }
      } catch {
        // Ignore FTS query syntax fallback
      } finally {
        stmt.free();
      }
      if (hits.length >= Math.min(3, limit) || mode === "or") break;
    }

    hits.sort((a, b) => b.bm25 - a.bm25);
    return { ok: true, hits: hits.slice(0, limit) };
  } catch (e: any) {
    return { ok: false, hits: [], error: e?.message || String(e) };
  }
}

function getChunkNeighbors(db: Database, docPath: string, chunkIndex: number): string {
  const stmt = db.prepare(
    "SELECT chunk_index, content FROM chunks_fts WHERE doc_path = ? AND CAST(chunk_index AS INTEGER) BETWEEN ? AND ? ORDER BY CAST(chunk_index AS INTEGER) ASC"
  );
  stmt.bind([docPath, Math.max(0, chunkIndex - 1), chunkIndex + 1]);
  const parts: string[] = [];
  try {
    while (stmt.step()) {
      const r = stmt.get();
      const txt = String(r[1] || "").trim();
      if (txt) parts.push(txt);
    }
  } finally {
    stmt.free();
  }
  return parts.join("\n");
}

function extractFollowupKeywords(hits: RagSearchHit[], originalQuery: string): string {
  const rawOrig: string[] = originalQuery.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu) || [];
  const origTokens = new Set(rawOrig.filter((w) => w.length >= 3));
  const freq = new Map<string, number>();
  const stop = new Set(["the", "and", "for", "that", "this", "with", "from", "are", "was", "have", "not", "your", "you", "can", "hai", "hain", "mein", "aur", "par", "nahi", "kya", "kar"]);
  for (const h of hits.slice(0, 4)) {
    const rawTokens: string[] = h.content.toLowerCase().match(/[\p{L}\p{M}]+/gu) || [];
    const tokens = rawTokens.filter((w) => w.length >= 4);
    for (const t of tokens) {
      if (stop.has(t) || origTokens.has(t)) continue;
      freq.set(t, (freq.get(t) || 0) + 1);
    }
  }
  return Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]).join(" ");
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
  const folderAlreadyIndexed = Boolean(
    opts?.folderPath &&
    status.folders.some((f) => f.toLowerCase() === resolveUserFolder(opts.folderPath!).toLowerCase())
  );
  if ((opts?.autoIndexIfEmpty !== false) && (status.docs_count === 0 || (opts?.folderPath && !folderAlreadyIndexed))) {
    const folders = opts?.folderPath ? [opts.folderPath] : ["~/Documents", "~/Desktop", "~/Downloads"];
    await indexLocalFolders(folders, opts?.folderPath ? 150 : 80);
    status = await getLocalRagStatus();
  }

  const topK = Math.max(3, Math.min(12, Math.round(opts?.topK || 6)));
  const hop1 = await searchLocalRag(q, opts?.folderPath, topK);
  let combinedHits = [...hop1.hits];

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

  const db = await getRagDb();
  const topHits = combinedHits.slice(0, topK);
  const passages = topHits.map((h, i) => {
    const expanded = i < 4 ? getChunkNeighbors(db, h.doc_path, h.chunk_index) : h.content;
    return {
      file: h.title,
      path: h.doc_path,
      chunk_index: h.chunk_index,
      snippet: h.snippet || h.content.slice(0, 220),
      excerpt: (expanded || h.content).slice(0, 1400),
      score: Number(h.bm25.toFixed(3))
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
