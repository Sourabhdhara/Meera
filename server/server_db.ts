import initSqlJs, { Database } from "sql.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { dataFile } from "./server_paths";
import { Memory, MemoryCategory, MemoryEpisode } from "./src/lib/memoryTypes";
import { GeminiKeyPool, resolveGeminiKeyPool } from "./key_vault";
import { dbWriter } from "./db_writer";

export { dbWriter };

export type DbRecoveryState = "NORMAL" | "RESTORED_FROM_BACKUP" | "FRESH_DB_CREATED";
export let dbRecoveryState: DbRecoveryState = "NORMAL";

function getDbPath(): string {
  return dataFile("meera.db");
}
let dbInstance: Database | null = null;
let initPromise: Promise<Database> | null = null;

// Debounced disk flush routed through the single serialized DbWriter queue (500ms debounce + exit flushSync).
let lastBackupRotateAtMs = 0;
const BACKUP_ROTATE_INTERVAL_MS = 30_000;

function writeFileSynced(filePath: string, data: Buffer): void {
  const fd = fs.openSync(filePath, "w");
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function flushToDiskSync(): void {
  if (!dbInstance) return;
  try {
    const dbPath = getDbPath();
    const targetDir = path.dirname(dbPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const data = dbInstance.export();
    const buffer = Buffer.from(data);
    const nowMs = Date.now();
    const backupPath = `${dbPath}.backup`;
    const shouldRotateBackup = !fs.existsSync(backupPath) || (nowMs - lastBackupRotateAtMs >= BACKUP_ROTATE_INTERVAL_MS);
    // Keep last known-good SQLite images before replacing the live file.
    if (shouldRotateBackup && fs.existsSync(dbPath)) {
      try {
        const existing = fs.readFileSync(dbPath);
        const header = Buffer.from("SQLite format 3\u0000", "ascii");
        if (existing.length >= 100 && existing.subarray(0, 16).equals(header)) {
          // Rotate .backup.2 -> .backup.3, .backup.1 -> .backup.2, .backup -> .backup.1
          for (let gen = 2; gen >= 1; gen--) {
            const src = `${dbPath}.backup.${gen}`;
            const dst = `${dbPath}.backup.${gen + 1}`;
            if (fs.existsSync(src)) {
              try { fs.copyFileSync(src, dst); } catch {}
            }
          }
          if (fs.existsSync(backupPath)) {
            try { fs.copyFileSync(backupPath, `${dbPath}.backup.1`); } catch {}
          }
          const bakTmp = `${backupPath}.tmp.${nowMs}`;
          try {
            writeFileSynced(bakTmp, existing);
            fs.renameSync(bakTmp, backupPath);
            lastBackupRotateAtMs = nowMs;
          } finally {
            try { if (fs.existsSync(bakTmp)) fs.unlinkSync(bakTmp); } catch {}
          }
        }
      } catch (backupErr) {
        console.warn("[SQLite] Could not refresh database backup:", backupErr);
      }
    }
    const tmpPath = `${dbPath}.tmp.${nowMs}`;
    try {
      writeFileSynced(tmpPath, buffer);
      fs.renameSync(tmpPath, dbPath);
    } finally {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    }
    // Seed initial backup immediately on first-ever save when no backup exists yet.
    if (!fs.existsSync(backupPath)) {
      const bakTmp = `${backupPath}.tmp.${nowMs}`;
      try {
        writeFileSynced(bakTmp, buffer);
        fs.renameSync(bakTmp, backupPath);
        lastBackupRotateAtMs = nowMs;
      } catch (backupErr) {
        console.warn("[SQLite] Could not seed initial database backup:", backupErr);
      } finally {
        try { if (fs.existsSync(bakTmp)) fs.unlinkSync(bakTmp); } catch {}
      }
    }
  } catch (err) {
    console.error("[SQLite] Error saving database to disk:", err);
  }
}

export function scheduleSave(): void {
  dbWriter.scheduleFlush();
}

// Bind singleton DbWriter to this module's sql.js lifecycle.
dbWriter.bind(getDb, flushToDiskSync);

/**
 * Initializes SQLite database connection, applies schema, and handles one-time migration.
 */
export async function getDb(): Promise<Database> {
  if (dbInstance) return dbInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
    const SQL = await initSqlJs();
    let db: Database;
    const dbPath = getDbPath();

    if (!fs.existsSync(dbPath)) {
      const legacyPath = path.join(process.env.APPDATA || "", "MYRAA", "meera.db");
      if (fs.existsSync(legacyPath) && path.resolve(legacyPath) !== path.resolve(dbPath)) {
        try {
          const targetDir = path.dirname(dbPath);
          if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
          fs.copyFileSync(legacyPath, dbPath);
          console.log(`[SQLite] Migrated database from legacy path: ${legacyPath}`);
        } catch (e) {
          console.warn("[SQLite] Could not copy legacy database:", e);
        }
      }
    }

    const backupPath = `${dbPath}.backup`;
    const backupCandidates = [
      backupPath,
      `${dbPath}.backup.1`,
      `${dbPath}.backup.2`,
      `${dbPath}.backup.3`
    ];
    const archiveCorrupt = (filePath: string) => {
      try {
        if (fs.existsSync(filePath)) {
          fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
        }
      } catch {}
    };
    const isValidSqlite = (filePath: string): boolean => {
      try {
        const bytes = fs.readFileSync(filePath);
        const header = Buffer.from("SQLite format 3\u0000", "ascii");
        if (bytes.length < 100 || !bytes.subarray(0, 16).equals(header)) return false;
        const probe = new SQL.Database(bytes);
        const result = probe.exec("PRAGMA integrity_check;");
        probe.close();
        const status = result?.[0]?.values?.[0]?.[0];
        return status === "ok";
      } catch {
        return false;
      }
    };

    const liveDbUsable = fs.existsSync(dbPath) && isValidSqlite(dbPath);
    const usableBackupPath = !liveDbUsable
      ? backupCandidates.find((p) => fs.existsSync(p) && isValidSqlite(p))
      : undefined;

    if (liveDbUsable) {
      db = new SQL.Database(fs.readFileSync(dbPath));
      dbRecoveryState = "NORMAL";
      console.log(`[SQLite] Opened database from ${dbPath}`);
    } else if (usableBackupPath) {
      // Live DB is bad, restore from newest verified backup generation and archive corrupt file.
      archiveCorrupt(dbPath);
      const restoreBuf = fs.readFileSync(usableBackupPath);
      writeFileSynced(dbPath, restoreBuf);
      db = new SQL.Database(restoreBuf);
      dbRecoveryState = "RESTORED_FROM_BACKUP";
      console.warn(`[SQLite] Restored corrupted database from ${usableBackupPath}`);
    } else {
      // Archive corrupt files instead of deleting so manual recovery remains possible.
      archiveCorrupt(dbPath);
      for (const bp of backupCandidates) archiveCorrupt(bp);
      dbRecoveryState = "FRESH_DB_CREATED";
      console.warn("[SQLite] Database is missing or corrupted. Fresh new database initialized.");
      db = new SQL.Database();
    }

    // Apply schema
    db.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        text TEXT NOT NULL,
        embedding TEXT,
        access_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_accessed_at TEXT,
        importance INTEGER DEFAULT 3
      );
      CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);

      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        key_takeaways TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_created_at ON episodes(created_at);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS core_directives (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        priority INTEGER DEFAULT 1,
        version INTEGER DEFAULT 1,
        directive TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_transcripts_session ON user_transcripts(session_id);
      CREATE INDEX IF NOT EXISTS idx_user_transcripts_created ON user_transcripts(created_at);

      CREATE TABLE IF NOT EXISTS meera_transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_meera_transcripts_session ON meera_transcripts(session_id);
      CREATE INDEX IF NOT EXISTS idx_meera_transcripts_created ON meera_transcripts(created_at);

      CREATE TABLE IF NOT EXISTS agent_learnings (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        problem TEXT NOT NULL,
        root_cause TEXT NOT NULL,
        solution_pattern TEXT NOT NULL,
        verified_cmd TEXT,
        files_touched TEXT,
        commit_hash TEXT,
        embedding TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_learnings_created ON agent_learnings(created_at);

      CREATE TABLE IF NOT EXISTS agent_proposals (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        plan TEXT NOT NULL,
        edits_json TEXT NOT NULL,
        status TEXT NOT NULL,
        verify_summary TEXT,
        commit_hash TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_proposals_created ON agent_proposals(created_at);

      CREATE TABLE IF NOT EXISTS agent_schedules (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        cron_expr TEXT NOT NULL,
        target TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        max_runs INTEGER DEFAULT 0,
        run_count INTEGER DEFAULT 0,
        consecutive_errors INTEGER DEFAULT 0,
        last_status TEXT,
        last_error TEXT,
        last_run_at TEXT,
        next_run_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_schedules_next ON agent_schedules(next_run_at);

      CREATE TABLE IF NOT EXISTS agent_jobs (
        job_id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        phase INTEGER DEFAULT 1,
        parent_job_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        steps_json TEXT NOT NULL,
        summary TEXT,
        proposal_id TEXT,
        checkpoint_json TEXT,
        error TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_jobs_started ON agent_jobs(started_at);

      -- Procedure Memory v2.2 (Qwen strictly excluded via CHECK constraint on scope)
      CREATE TABLE IF NOT EXISTS learned_procedures (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        scope TEXT NOT NULL CHECK (scope IN ('pilot', 'desktop', 'engineering')),
        kind TEXT NOT NULL CHECK (kind IN ('playbook', 'recipe', 'script')),
        embedding_model TEXT NOT NULL,
        locale TEXT NOT NULL,
        summary TEXT NOT NULL,
        intent_examples_json TEXT NOT NULL,
        param_patterns_json TEXT NOT NULL,
        params_json TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        pitfalls_json TEXT NOT NULL,
        script_path TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'verified', 'deprecated', 'disabled')),
        total_runs INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        takeover_count INTEGER NOT NULL DEFAULT 0,
        consecutive_fails INTEGER NOT NULL DEFAULT 0,
        distinct_ok_params_json TEXT NOT NULL DEFAULT '[]',
        embedding TEXT,
        last_run_at TEXT,
        last_verified_at TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lp_status_scope ON learned_procedures(status, scope);

      CREATE TABLE IF NOT EXISTS procedure_step_stats (
        procedure_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        ok_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_failed_at TEXT,
        PRIMARY KEY (procedure_id, step_id),
        FOREIGN KEY (procedure_id) REFERENCES learned_procedures(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS procedure_runs (
        id TEXT PRIMARY KEY,
        procedure_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        params_json TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('replay_ok', 'takeover_ok', 'failed', 'aborted', 'blocked_safety')),
        failed_step_id TEXT,
        duration_ms INTEGER,
        error_summary TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (procedure_id) REFERENCES learned_procedures(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pr_proc_created ON procedure_runs(procedure_id, created_at);
    `);

    // Ensure importance & learning embedding columns exist for legacy databases
    try {
      db.run("ALTER TABLE memories ADD COLUMN importance INTEGER DEFAULT 3;");
    } catch {}
    try {
      db.run("ALTER TABLE agent_learnings ADD COLUMN embedding TEXT;");
    } catch {}

    // Clean any inverted Meera-as-user identity records or poisoned WhatsApp schema-leak transcripts
    try {
      db.run("DELETE FROM memories WHERE LOWER(text) LIKE '%the user identifies as meera%' OR LOWER(text) LIKE '%the user is meera%';");
      db.run(`
        DELETE FROM meera_transcripts
        WHERE (text LIKE '[WHATSAPP SENT]%' OR text LIKE '[WHATSAPP UNREAD STARTUP]%')
          AND (
            LOWER(text) LIKE '%description description%'
            OR LOWER(text) LIKE '%hoon description%'
            OR LOWER(text) LIKE '%hun description%'
            OR LOWER(text) LIKE '%abhi description%'
            OR LOWER(text) LIKE '%haan description%'
            OR LOWER(text) LIKE '%sorry description%'
            OR LOWER(text) LIKE '%diya description%'
            OR LOWER(text) LIKE '%gaya hai description%'
            OR LOWER(text) LIKE '%ga description%'
          );
      `);
    } catch {}

    // Auto-seed/sync core directives from default_directives.json
    syncCoreDirectives(db);

    // Migrate secrets.json and old files if present
    migrateOldFiles(db);
    initSecrets(db);

    dbInstance = db;
    // Initial flush to ensure meera.db exists physically on disk
    flushToDiskSync();
    return db;
    } catch (initErr) {
      initPromise = null;
      throw initErr;
    }
  })();

  return initPromise;
}

function migrateOldFiles(db: Database): void {
  const oldMemoryFile = dataFile("memories.json");
  const oldSettingsFile = dataFile("settings.json");

  // 1. Migrate old memories.json if present
  if (fs.existsSync(oldMemoryFile)) {
    try {
      const raw = fs.readFileSync(oldMemoryFile, "utf-8");
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length > 0) {
        console.log(`[SQLite Migration] Importing ${list.length} memories from memories.json...`);
        const stmt = db.prepare(`
          INSERT OR REPLACE INTO memories (id, category, text, embedding, access_count, created_at, updated_at, last_accessed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        `);
        const now = new Date().toISOString();
        for (const item of list) {
          stmt.run([
            item.id || Math.random().toString(36).substring(2, 11),
            item.category || "identity",
            item.text || "",
            item.embedding ? JSON.stringify(item.embedding) : null,
            item.accessCount || 0,
            item.createdAt || now,
            item.updatedAt || now,
            item.lastAccessedAt || null
          ]);
        }
        stmt.free();
        console.log("[SQLite Migration] Successfully imported memories into SQLite.");
      }
      // Safely archive old file
      try {
        fs.renameSync(oldMemoryFile, `${oldMemoryFile}.migrated_backup`);
      } catch {}
    } catch (e) {
      console.warn("[SQLite Migration] Memory migration warning:", e);
    }
  }

  // 2. Migrate old settings.json if present
  if (fs.existsSync(oldSettingsFile)) {
    try {
      const raw = fs.readFileSync(oldSettingsFile, "utf-8");
      const settingsObj = JSON.parse(raw);
      if (settingsObj && typeof settingsObj === "object") {
        console.log(`[SQLite Migration] Importing settings from settings.json...`);
        const stmt = db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?);`);
        const now = new Date().toISOString();
        for (const [k, v] of Object.entries(settingsObj)) {
          stmt.run([k, JSON.stringify(v), now]);
        }
        stmt.free();
        console.log("[SQLite Migration] Successfully imported settings into SQLite.");
      }
      try {
        fs.renameSync(oldSettingsFile, `${oldSettingsFile}.migrated_backup`);
      } catch {}
    } catch (e) {
      console.warn("[SQLite Migration] Settings migration warning:", e);
    }
  }

  // 3. Migrate old secrets.json if present
  const oldSecretsFile = dataFile("secrets.json");
  if (fs.existsSync(oldSecretsFile)) {
    try {
      let raw = fs.readFileSync(oldSecretsFile, "utf-8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const key = (parsed.geminiApiKey || "").trim();
        const isCleared = parsed.isCleared === true;
        const now = new Date().toISOString();
        if (key && !isCleared) {
          const stmt = db.prepare("INSERT OR REPLACE INTO secrets (key, value, updated_at) VALUES ('geminiApiKey', ?, ?);");
          stmt.run([key, now]);
          stmt.free();
          console.log("[SQLite Migration] Gemini API key migrated to SQLite secrets table.");
        }
      }
      // Archive old secrets file
      try {
        fs.renameSync(oldSecretsFile, `${oldSecretsFile}.migrated_backup`);
      } catch {
        fs.unlinkSync(oldSecretsFile);
      }
      console.log("[SQLite Migration] Successfully retired secrets.json.");
    } catch (e) {
      console.warn("[SQLite Migration] secrets.json migration notice:", e);
    }
  }
}

let cachedApiKey: string | undefined = undefined;
let cachedKeyPool: GeminiKeyPool = resolveGeminiKeyPool(undefined);
let isKeyInitialized = false;

function refreshCachedPool(rawValue: string | undefined): void {
  cachedApiKey = (rawValue || "").trim() || undefined;
  try {
    cachedKeyPool = resolveGeminiKeyPool(cachedApiKey);
  } catch (e) {
    console.warn("[KeyVault] Failed resolving stored Gemini key bundle:", (e as Error)?.message || e);
    cachedKeyPool = resolveGeminiKeyPool(undefined);
  }
}

function initSecrets(db: Database): void {
  try {
    const stmt = db.prepare("SELECT value FROM secrets WHERE key = 'geminiApiKey';");
    if (stmt.step()) {
      const row = stmt.getAsObject() as any;
      refreshCachedPool(row.value);
    } else {
      refreshCachedPool(undefined);
    }
    stmt.free();
  } catch {
    refreshCachedPool(undefined);
  }
  isKeyInitialized = true;
}

export function dbGetGeminiKeyPool(): GeminiKeyPool {
  return isKeyInitialized ? cachedKeyPool : resolveGeminiKeyPool(undefined);
}

export function dbGetGeminiApiKey(): string | undefined {
  if (isKeyInitialized) {
    return cachedKeyPool.voiceKey;
  }
  return undefined;
}

export function dbGetWorkerGeminiApiKey(): string | undefined {
  if (isKeyInitialized) {
    return cachedKeyPool.workerKey;
  }
  return undefined;
}

export function dbHasGeminiApiKey(): boolean {
  return Boolean(dbGetGeminiApiKey());
}

export async function dbSetGeminiApiKey(key: string): Promise<void> {
  const trimmed = (key || "").trim();
  refreshCachedPool(trimmed);
  isKeyInitialized = true;

  const db = await getDb();
  const now = new Date().toISOString();
  if (trimmed) {
    const stmt = db.prepare("INSERT OR REPLACE INTO secrets (key, value, updated_at) VALUES ('geminiApiKey', ?, ?);");
    stmt.run([trimmed, now]);
    stmt.free();
  } else {
    const stmt = db.prepare("DELETE FROM secrets WHERE key = 'geminiApiKey';");
    stmt.run();
    stmt.free();
  }
  flushToDiskSync();
}

export async function dbClearGeminiApiKey(): Promise<void> {
  await dbSetGeminiApiKey("");
}

// ---------------------------------------------------------------------------
// Memory Database Operations (SQL)
// ---------------------------------------------------------------------------

export async function dbGetAllMemories(): Promise<Memory[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM memories ORDER BY created_at ASC;");
  const memories: Memory[] = [];

  while (stmt.step()) {
    const row = stmt.getAsObject() as any;
    let embedding: number[] | undefined;
    if (row.embedding) {
      try {
        embedding = JSON.parse(row.embedding);
      } catch {}
    }
    memories.push({
      id: row.id,
      category: row.category as MemoryCategory,
      text: row.text,
      embedding,
      importance: typeof row.importance === "number" ? row.importance : 3,
      accessCount: row.access_count || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at || undefined,
    });
  }
  stmt.free();
  return memories;
}

export async function dbInsertMemory(mem: Memory): Promise<void> {
  const db = await getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO memories (id, category, text, embedding, access_count, created_at, updated_at, last_accessed_at, importance)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);
  stmt.run([
    mem.id,
    mem.category,
    mem.text,
    mem.embedding ? JSON.stringify(mem.embedding) : null,
    mem.accessCount || 0,
    mem.createdAt || new Date().toISOString(),
    mem.updatedAt || new Date().toISOString(),
    mem.lastAccessedAt || null,
    typeof mem.importance === "number" ? mem.importance : 3
  ]);
  stmt.free();
  scheduleSave();
}

// ---------------------------------------------------------------------------
// Episodic Conversation Memory Operations (SQL)
// ---------------------------------------------------------------------------

export async function dbInsertEpisode(episode: MemoryEpisode): Promise<void> {
  const db = await getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO episodes (id, title, summary, key_takeaways, created_at)
    VALUES (?, ?, ?, ?, ?);
  `);
  stmt.run([
    episode.id,
    episode.title,
    episode.summary,
    episode.keyTakeaways ? JSON.stringify(episode.keyTakeaways) : null,
    episode.createdAt || new Date().toISOString()
  ]);
  stmt.free();
  flushToDiskSync();
}

export async function dbInsertUserTranscript(sessionId: string, text: string): Promise<void> {
  const trimmed = (text || "").trim();
  if (!trimmed) return;
  const db = await getDb();
  const stmt = db.prepare("INSERT INTO user_transcripts (session_id, text, created_at) VALUES (?, ?, ?);");
  stmt.run([sessionId, trimmed, new Date().toISOString()]);
  stmt.free();
  flushToDiskSync();
}

export async function dbInsertMeeraTranscript(sessionId: string, text: string): Promise<void> {
  const trimmed = (text || "").trim();
  if (!trimmed) return;
  const db = await getDb();
  const stmt = db.prepare("INSERT INTO meera_transcripts (session_id, text, created_at) VALUES (?, ?, ?);");
  stmt.run([sessionId, trimmed, new Date().toISOString()]);
  stmt.free();
  flushToDiskSync();
}

export async function dbGetRecentDialogueTurns(limit: number = 20): Promise<Array<{ role: "user" | "meera"; text: string; createdAt: string }>> {
  const db = await getDb();
  const stmt = db.prepare(`
    SELECT role, text, created_at FROM (
      SELECT * FROM (
        SELECT 'user' as role, text, created_at FROM user_transcripts
        UNION ALL
        SELECT 'meera' as role, text, created_at FROM meera_transcripts
        WHERE text NOT LIKE '[WHATSAPP %' AND text NOT LIKE '[MCP %'
        ORDER BY created_at DESC LIMIT ?
      )
      UNION ALL
      SELECT * FROM (
        SELECT 'meera' as role, text, created_at FROM meera_transcripts
        WHERE text LIKE '[WHATSAPP %' OR text LIKE '[MCP %'
        ORDER BY created_at DESC LIMIT 8
      )
    )
    ORDER BY created_at DESC LIMIT ?;
  `);
  stmt.bind([limit, limit + 8]);
  const turns: Array<{ role: "user" | "meera"; text: string; createdAt: string }> = [];
  while (stmt.step()) {
    const row = stmt.getAsObject() as any;
    turns.push({
      role: row.role as "user" | "meera",
      text: row.text,
      createdAt: row.created_at
    });
  }
  stmt.free();
  return turns.reverse();
}

export async function dbGetRecentEpisodes(limit: number = 5): Promise<MemoryEpisode[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM episodes ORDER BY created_at DESC LIMIT ?;");
  stmt.bind([limit]);
  const episodes: MemoryEpisode[] = [];

  while (stmt.step()) {
    const row = stmt.getAsObject() as any;
    let keyTakeaways: string[] | undefined;
    if (row.key_takeaways) {
      try {
        keyTakeaways = JSON.parse(row.key_takeaways);
      } catch {}
    }
    episodes.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      keyTakeaways,
      createdAt: row.created_at
    });
  }
  stmt.free();
  return episodes;
}

export async function dbGetLatestEpisode(): Promise<MemoryEpisode | null> {
  const recent = await dbGetRecentEpisodes(1);
  return recent.length > 0 ? recent[0] : null;
}

export async function dbSearchEpisodes(query: string, limit: number = 4): Promise<MemoryEpisode[]> {
  const q = (query || "").toLowerCase().trim();
  const episodes = await dbGetRecentEpisodes(30);
  if (!q) return episodes.slice(0, limit);

  const words = q.split(/\s+/).filter(w => w.length > 2);
  if (words.length === 0) return episodes.slice(0, limit);

  const scored = episodes.map(ep => {
    let score = 0;
    const hay = `${ep.title} ${ep.summary} ${(ep.keyTakeaways || []).join(" ")}`.toLowerCase();
    for (const w of words) {
      if (hay.includes(w)) score += 2;
    }
    if (hay.includes(q)) score += 5;
    return { ep, score };
  });

  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(s => s.ep);
}

export async function dbDeleteMemory(id: string): Promise<boolean> {
  const db = await getDb();
  const check = db.prepare("SELECT id FROM memories WHERE id = ?;");
  check.bind([id]);
  const exists = check.step();
  check.free();

  if (!exists) return false;

  const stmt = db.prepare("DELETE FROM memories WHERE id = ?;");
  stmt.run([id]);
  stmt.free();
  scheduleSave();
  return true;
}

export async function dbTouchMemory(id: string): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  db.run("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?;", [now, id]);
  scheduleSave();
}

// ---------------------------------------------------------------------------
// Settings Database Operations (SQL)
// ---------------------------------------------------------------------------

export async function dbGetAllSettings(): Promise<Record<string, unknown>> {
  const db = await getDb();
  const stmt = db.prepare("SELECT key, value FROM settings;");
  const settings: Record<string, unknown> = {};

  while (stmt.step()) {
    const row = stmt.getAsObject() as any;
    try {
      settings[row.key] = JSON.parse(row.value);
    } catch {
      settings[row.key] = row.value;
    }
  }
  stmt.free();
  return settings;
}

export async function dbSetSettingsPatch(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  const db = await getDb();
  const now = new Date().toISOString();
  const stmt = db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?);");

  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    stmt.run([key, JSON.stringify(val), now]);
  }
  stmt.free();
  scheduleSave();

  return await dbGetAllSettings();
}

export async function dbRemoveObsoleteSettings(): Promise<void> {
  const db = await getDb();
  const theme = db.exec("SELECT value FROM settings WHERE key = 'theme' LIMIT 1");
  const characterTheme = db.exec("SELECT value FROM settings WHERE key = 'characterTheme' LIMIT 1");
  if (theme.length && theme[0].values.length && (!characterTheme.length || !characterTheme[0].values.length)) {
    const value = theme[0].values[0][0];
    const copy = db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?);");
    copy.run(["characterTheme", value, new Date().toISOString()]);
    copy.free();
  }
  const stmt = db.prepare("DELETE FROM settings WHERE key IN ('wakeWordEnabled', 'wakePhrase', 'sensitivity', 'theme');");
  stmt.run();
  stmt.free();
  scheduleSave();
}

// ---------------------------------------------------------------------------
// Core Directives & Seed Management
// ---------------------------------------------------------------------------

let lastSyncedDirectivesKey = "";

function syncCoreDirectives(db: Database, skipIfUnchanged: boolean = false): void {
  try {
    const root = process.env.MEERA_APP_ROOT || process.cwd();
    const curDir = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
    const seedCandidates = [
      path.join(root, "server", "data", "default_directives.json"),
      path.join(root, "dist", "data", "default_directives.json"),
      path.join(curDir, "data", "default_directives.json"),
      path.join(curDir, "..", "server", "data", "default_directives.json"),
      path.join(process.cwd(), "server", "data", "default_directives.json")
    ];
    let seedFile = "";
    for (const cand of seedCandidates) {
      if (fs.existsSync(cand)) {
        seedFile = cand;
        break;
      }
    }
    if (!seedFile) {
      console.warn("[Core Directives] default_directives.json not found on disk; skipping seed.");
      return;
    }

    const st = fs.statSync(seedFile);
    const cacheKey = `${seedFile}:${st.mtimeMs}:${st.size}`;
    if (skipIfUnchanged && lastSyncedDirectivesKey === cacheKey) {
      return;
    }

    const raw = fs.readFileSync(seedFile, "utf-8");
    const directives = JSON.parse(raw);
    if (!Array.isArray(directives)) return;

    const now = new Date().toISOString();
    const activeIds = new Set<string>();

    const stmt = db.prepare(`
      INSERT OR REPLACE INTO core_directives (id, category, priority, version, directive, updated_at)
      VALUES (?, ?, ?, ?, ?, ?);
    `);

    for (const d of directives) {
      if (d.id && d.directive) {
        activeIds.add(d.id);
        stmt.run([
          d.id,
          d.category || "general",
          typeof d.priority === "number" ? d.priority : 1,
          typeof d.version === "number" ? d.version : 1,
          d.directive,
          now
        ]);
      }
    }
    stmt.free();

    // Clean up any stale directives that were removed from JSON
    if (activeIds.size > 0) {
      const allRows = db.prepare("SELECT id FROM core_directives;");
      const toDelete: string[] = [];
      while (allRows.step()) {
        const id = (allRows.getAsObject() as any).id;
        if (!activeIds.has(id)) toDelete.push(id);
      }
      allRows.free();
      if (toDelete.length > 0) {
        const delStmt = db.prepare("DELETE FROM core_directives WHERE id = ?;");
        for (const delId of toDelete) {
          delStmt.run([delId]);
        }
        delStmt.free();
        console.log(`[Core Directives] Purged ${toDelete.length} removed directives from database.`);
      }
    }

    lastSyncedDirectivesKey = cacheKey;
    scheduleSave();
    console.log(`[Core Directives] Successfully synced ${directives.length} directives into SQLite.`);
  } catch (err: any) {
    console.error("[Core Directives] Error syncing directives:", err?.message || err);
  }
}

export async function dbGetCoreDirectives(maxPriority: number = 2): Promise<string[]> {
  const db = await getDb();
  // Sync only when default_directives.json changed on disk.
  syncCoreDirectives(db, true);
  const stmt = db.prepare("SELECT directive FROM core_directives WHERE priority <= ? ORDER BY priority ASC, id ASC;");
  stmt.bind([maxPriority]);
  const directives: string[] = [];
  while (stmt.step()) {
    const row = stmt.getAsObject() as any;
    if (row.directive) directives.push(row.directive);
  }
  stmt.free();
  return directives;
}

// ---------------------------------------------------------------------------
// Brain 3 Self-Learning & Staged Code Proposals (SQLite)
// ---------------------------------------------------------------------------

export interface AgentLearningRecord {
  id: string;
  topic: string;
  problem: string;
  root_cause: string;
  solution_pattern: string;
  verified_cmd?: string;
  files_touched?: string;
  commit_hash?: string;
  created_at: string;
}

export interface AgentLearningWithEmbedding extends AgentLearningRecord {
  embedding?: number[];
}

function parseLearningRow(row: Record<string, any>): AgentLearningWithEmbedding {
  let embedding: number[] | undefined;
  if (row.embedding) {
    try {
      const parsed = JSON.parse(String(row.embedding));
      if (Array.isArray(parsed) && parsed.length > 0) embedding = parsed;
    } catch {}
  }
  return {
    id: String(row.id || ""),
    topic: String(row.topic || ""),
    problem: String(row.problem || ""),
    root_cause: String(row.root_cause || ""),
    solution_pattern: String(row.solution_pattern || ""),
    verified_cmd: row.verified_cmd ? String(row.verified_cmd) : "",
    files_touched: row.files_touched ? String(row.files_touched) : "",
    commit_hash: row.commit_hash ? String(row.commit_hash) : "",
    created_at: String(row.created_at || ""),
    ...(embedding ? { embedding } : {})
  };
}

function stripLearningEmbedding(item: AgentLearningWithEmbedding): AgentLearningRecord {
  const { embedding: _drop, ...clean } = item;
  return clean;
}

function dotCosine(a?: number[], b?: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-9 ? dot / denom : 0;
}

function pickRicherText(nextVal: string | undefined, prevVal: string | undefined, maxLen: number): string {
  const n = String(nextVal || "").trim();
  const p = String(prevVal || "").trim();
  if (!n) return p.slice(0, maxLen);
  if (!p) return n.slice(0, maxLen);
  return (n.length >= p.length ? n : p).slice(0, maxLen);
}

export async function dbGetAgentLearningsForSearch(limit: number = 300): Promise<AgentLearningWithEmbedding[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_learnings ORDER BY created_at DESC LIMIT ?;");
  stmt.bind([Math.min(Math.max(1, Number(limit) || 25), 500)]);
  const out: AgentLearningWithEmbedding[] = [];
  while (stmt.step()) {
    out.push(parseLearningRow(stmt.getAsObject() as Record<string, any>));
  }
  stmt.free();
  return out;
}

export async function dbUpdateAgentLearningEmbedding(id: string, embedding: number[]): Promise<void> {
  if (!id || !Array.isArray(embedding) || embedding.length === 0) return;
  const db = await getDb();
  const stmt = db.prepare("UPDATE agent_learnings SET embedding = ? WHERE id = ?;");
  stmt.run([JSON.stringify(embedding), id]);
  stmt.free();
  scheduleSave();
}

export async function dbInsertAgentLearning(
  record: Omit<AgentLearningRecord, "id" | "created_at"> & { id?: string; created_at?: string; embedding?: number[] }
): Promise<AgentLearningRecord> {
  const db = await getDb();
  const incomingTopic = String(record.topic || "general").trim().slice(0, 140);
  const incomingProblem = String(record.problem || "").trim().slice(0, 600);
  const incomingRoot = String(record.root_cause || "").trim().slice(0, 600);
  const incomingSolution = String(record.solution_pattern || "").trim().slice(0, 900);
  const incomingCmd = record.verified_cmd ? String(record.verified_cmd).trim().slice(0, 260) : "";
  const incomingFiles = record.files_touched ? String(record.files_touched).trim().slice(0, 400) : "";
  const incomingCommit = record.commit_hash ? String(record.commit_hash).trim().slice(0, 64) : "";
  const incomingEmb = Array.isArray(record.embedding) && record.embedding.length > 0 ? record.embedding : undefined;

  let existingDup: AgentLearningWithEmbedding | undefined;
  if (!record.id) {
    const recent = await dbGetAgentLearningsForSearch(100);
    const normTopic = incomingTopic.toLowerCase();
    const normSol = incomingSolution.toLowerCase();
    for (const prev of recent) {
      if (incomingCommit && prev.commit_hash && prev.commit_hash === incomingCommit) {
        existingDup = prev;
        break;
      }
      if (prev.topic.trim().toLowerCase() === normTopic && (!incomingFiles || prev.files_touched === incomingFiles)) {
        existingDup = prev;
        break;
      }
      if (normSol.length >= 24 && prev.solution_pattern.trim().toLowerCase() === normSol) {
        existingDup = prev;
        break;
      }
      if (incomingEmb && prev.embedding && dotCosine(incomingEmb, prev.embedding) >= 0.88) {
        existingDup = prev;
        break;
      }
    }
  }

  const full: AgentLearningWithEmbedding = existingDup
    ? {
        id: existingDup.id,
        topic: pickRicherText(incomingTopic, existingDup.topic, 140),
        problem: pickRicherText(incomingProblem, existingDup.problem, 600),
        root_cause: pickRicherText(incomingRoot, existingDup.root_cause, 600),
        solution_pattern: pickRicherText(incomingSolution, existingDup.solution_pattern, 900),
        verified_cmd: incomingCmd || existingDup.verified_cmd || "",
        files_touched: pickRicherText(incomingFiles, existingDup.files_touched, 400),
        commit_hash: incomingCommit || existingDup.commit_hash || "",
        embedding: incomingEmb || existingDup.embedding,
        created_at: new Date().toISOString()
      }
    : {
        id: record.id || `lrn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        topic: incomingTopic,
        problem: incomingProblem,
        root_cause: incomingRoot,
        solution_pattern: incomingSolution,
        verified_cmd: incomingCmd,
        files_touched: incomingFiles,
        commit_hash: incomingCommit,
        ...(incomingEmb ? { embedding: incomingEmb } : {}),
        created_at: record.created_at || new Date().toISOString()
      };

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agent_learnings (id, topic, problem, root_cause, solution_pattern, verified_cmd, files_touched, commit_hash, embedding, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);
  stmt.run([
    full.id,
    full.topic,
    full.problem,
    full.root_cause,
    full.solution_pattern,
    full.verified_cmd || "",
    full.files_touched || "",
    full.commit_hash || "",
    full.embedding ? JSON.stringify(full.embedding) : null,
    full.created_at
  ]);
  stmt.free();
  scheduleSave();
  return stripLearningEmbedding(full);
}

export async function dbGetRecentAgentLearnings(limit: number = 25): Promise<AgentLearningRecord[]> {
  const rows = await dbGetAgentLearningsForSearch(Math.min(Math.max(1, Number(limit) || 25), 100));
  return rows.map(stripLearningEmbedding);
}

export async function dbSearchAgentLearnings(
  query: string,
  limit: number = 8,
  queryEmbedding?: number[]
): Promise<AgentLearningRecord[]> {
  const all = await dbGetAgentLearningsForSearch(300);
  const terms = String(query || "")
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}"'`/\\]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const hasVec = Array.isArray(queryEmbedding) && queryEmbedding.length > 0;
  if (terms.length === 0 && !hasVec) {
    return all.slice(0, limit).map(stripLearningEmbedding);
  }
  const scored = all
    .map((item) => {
      const hay = `${item.topic} ${item.problem} ${item.root_cause} ${item.solution_pattern} ${item.files_touched || ""}`.toLowerCase();
      let matched = 0;
      for (const term of terms) {
        if (hay.includes(term)) matched++;
      }
      const kwRatio = terms.length > 0 ? matched / terms.length : 0;
      const vecScore = hasVec && item.embedding ? Math.max(0, dotCosine(queryEmbedding, item.embedding)) : 0;
      const score = hasVec && item.embedding
        ? (vecScore * 0.68 + kwRatio * 0.32)
        : kwRatio;
      const minThreshold = hasVec && item.embedding ? 0.32 : 0.01;
      return { item, score, matched, minThreshold };
    })
    .filter((x) => x.score >= x.minThreshold || x.matched > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => stripLearningEmbedding(x.item));
}

export interface AgentProposalRecord {
  id: string;
  job_id: string;
  title: string;
  why: string;
  plan: string;
  edits_json: string;
  status: string;
  verify_summary?: string;
  commit_hash?: string;
  error?: string;
  created_at: string;
  updated_at: string;
}

export async function dbUpsertAgentProposal(record: AgentProposalRecord): Promise<void> {
  const db = await getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agent_proposals (id, job_id, title, why, plan, edits_json, status, verify_summary, commit_hash, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);
  stmt.run([
    record.id,
    record.job_id,
    record.title,
    record.why,
    record.plan,
    record.edits_json,
    record.status,
    record.verify_summary || "",
    record.commit_hash || "",
    record.error || "",
    record.created_at,
    record.updated_at
  ]);
  stmt.free();
  scheduleSave();
}

export async function dbGetAgentProposal(id: string): Promise<AgentProposalRecord | null> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_proposals WHERE id = ? LIMIT 1;");
  stmt.bind([String(id || "").trim()]);
  let row: AgentProposalRecord | null = null;
  if (stmt.step()) {
    row = stmt.getAsObject() as unknown as AgentProposalRecord;
  }
  stmt.free();
  return row;
}

export async function dbListAgentProposals(limit: number = 25): Promise<AgentProposalRecord[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_proposals ORDER BY created_at DESC LIMIT ?;");
  stmt.bind([Math.min(Math.max(1, Number(limit) || 25), 100)]);
  const out: AgentProposalRecord[] = [];
  while (stmt.step()) {
    out.push(stmt.getAsObject() as unknown as AgentProposalRecord);
  }
  stmt.free();
  return out;
}

export interface AgentScheduleRecord {
  id: string;
  label: string;
  cron_expr: string;
  target: "ben" | "meera";
  prompt: string;
  enabled: number;
  max_runs: number;
  run_count: number;
  consecutive_errors: number;
  last_status?: string;
  last_error?: string;
  last_run_at?: string;
  next_run_at: string;
  created_at: string;
  updated_at: string;
}

export async function dbUpsertAgentSchedule(record: AgentScheduleRecord): Promise<void> {
  const db = await getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agent_schedules
    (id, label, cron_expr, target, prompt, enabled, max_runs, run_count, consecutive_errors, last_status, last_error, last_run_at, next_run_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);
  stmt.run([
    record.id,
    record.label,
    record.cron_expr,
    record.target,
    record.prompt,
    record.enabled ? 1 : 0,
    Number(record.max_runs) || 0,
    Number(record.run_count) || 0,
    Number(record.consecutive_errors) || 0,
    record.last_status || "",
    record.last_error || "",
    record.last_run_at || "",
    record.next_run_at,
    record.created_at,
    record.updated_at
  ]);
  stmt.free();
  scheduleSave();
}

export async function dbGetAgentSchedule(id: string): Promise<AgentScheduleRecord | null> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_schedules WHERE id = ? LIMIT 1;");
  stmt.bind([String(id || "").trim()]);
  let row: AgentScheduleRecord | null = null;
  if (stmt.step()) {
    row = stmt.getAsObject() as unknown as AgentScheduleRecord;
  }
  stmt.free();
  return row;
}

export async function dbListAgentSchedules(limit: number = 50): Promise<AgentScheduleRecord[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_schedules ORDER BY created_at DESC LIMIT ?;");
  stmt.bind([Math.min(Math.max(1, Number(limit) || 50), 100)]);
  const out: AgentScheduleRecord[] = [];
  while (stmt.step()) {
    out.push(stmt.getAsObject() as unknown as AgentScheduleRecord);
  }
  stmt.free();
  return out;
}

export async function dbDeleteAgentSchedule(id: string): Promise<boolean> {
  const db = await getDb();
  const existing = await dbGetAgentSchedule(id);
  if (!existing) return false;
  const stmt = db.prepare("DELETE FROM agent_schedules WHERE id = ?;");
  stmt.run([String(id || "").trim()]);
  stmt.free();
  scheduleSave();
  return true;
}

/**
 * Maintenance: Purge stale or failed agent proposals.
 */
export async function dbPurgeStaleProposals(): Promise<number> {
  const db = await getDb();
  db.run("DELETE FROM agent_proposals WHERE status IN ('failed', 'not found');");
  const purged = typeof (db as any).getRowsModified === "function" ? Number((db as any).getRowsModified()) || 0 : 0;
  if (purged > 0) scheduleSave();
  return purged;
}

export interface AgentJobDbRecord {
  job_id: string;
  goal: string;
  mode: string;
  status: string;
  phase: number;
  parent_job_id?: string;
  started_at: string;
  finished_at?: string;
  steps_json: string;
  summary?: string;
  proposal_id?: string;
  checkpoint_json?: string;
  error?: string;
  updated_at: string;
}

export async function dbUpsertAgentJob(record: AgentJobDbRecord): Promise<void> {
  const db = await getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agent_jobs
    (job_id, goal, mode, status, phase, parent_job_id, started_at, finished_at, steps_json, summary, proposal_id, checkpoint_json, error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);
  stmt.run([
    record.job_id,
    record.goal,
    record.mode,
    record.status,
    Number(record.phase) || 1,
    record.parent_job_id || "",
    record.started_at,
    record.finished_at || "",
    record.steps_json || "[]",
    record.summary || "",
    record.proposal_id || "",
    record.checkpoint_json || "",
    record.error || "",
    record.updated_at
  ]);
  stmt.free();
  scheduleSave();
}

export async function dbGetAgentJob(jobId: string): Promise<AgentJobDbRecord | null> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_jobs WHERE job_id = ? LIMIT 1;");
  stmt.bind([String(jobId || "").trim()]);
  let row: AgentJobDbRecord | null = null;
  if (stmt.step()) {
    row = stmt.getAsObject() as unknown as AgentJobDbRecord;
  }
  stmt.free();
  return row;
}

export async function dbListAgentJobs(limit: number = 25): Promise<AgentJobDbRecord[]> {
  const db = await getDb();
  const stmt = db.prepare("SELECT * FROM agent_jobs ORDER BY started_at DESC LIMIT ?;");
  stmt.bind([Math.min(Math.max(1, Number(limit) || 25), 100)]);
  const out: AgentJobDbRecord[] = [];
  while (stmt.step()) {
    out.push(stmt.getAsObject() as unknown as AgentJobDbRecord);
  }
  stmt.free();
  return out;
}

export async function dbMarkStaleRunningAgentJobsInterrupted(): Promise<number> {
  const db = await getDb();
  const stale = await dbListAgentJobs(50);
  const now = new Date().toISOString();
  let count = 0;
  for (const row of stale) {
    if (row.status === "running") {
      row.status = "interrupted";
      row.finished_at = now;
      row.updated_at = now;
      row.summary = row.summary || "Interrupted by MEERA restart; ready to resume from saved checkpoint or cancel.";
      await dbUpsertAgentJob(row);
      count++;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Procedure Memory v2.2 — Schema Types, Hashing & Serialized CRUD Helpers
// ---------------------------------------------------------------------------

export type ProcedureScope = "pilot" | "desktop" | "engineering";
export type ProcedureKind = "playbook" | "recipe" | "script";
export type ProcedureStatus = "draft" | "verified" | "deprecated" | "disabled";
export type ProcedureRunOutcome = "replay_ok" | "takeover_ok" | "failed" | "aborted" | "blocked_safety";

export interface LearnedProcedureDbRow {
  id: string;
  name: string;
  version: number;
  scope: ProcedureScope;
  kind: ProcedureKind;
  embedding_model: string;
  locale: string;
  summary: string;
  intent_examples_json: string;
  param_patterns_json: string;
  params_json: string;
  steps_json: string;
  pitfalls_json: string;
  script_path: string | null;
  status: ProcedureStatus;
  total_runs: number;
  success_count: number;
  fail_count: number;
  takeover_count: number;
  consecutive_fails: number;
  distinct_ok_params_json: string;
  embedding: string | null;
  last_run_at: string | null;
  last_verified_at: string | null;
  updated_at: string;
  created_at: string;
}

export interface ProcedureStepStatRow {
  procedure_id: string;
  step_id: string;
  attempts: number;
  ok_count: number;
  fail_count: number;
  last_error: string | null;
  last_failed_at: string | null;
}

export interface ProcedureRunRow {
  id: string;
  procedure_id: string;
  goal: string;
  params_json: string | null;
  outcome: ProcedureRunOutcome;
  failed_step_id: string | null;
  duration_ms: number | null;
  error_summary: string | null;
  created_at: string;
}

function canonicalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) sorted[k] = canonicalizeValue(v);
    }
    return sorted;
  }
  return val;
}

/**
 * Deterministic 8-char SHA-256 prefix over canonical(expect|act|target).
 * Including `expect` prevents stat collisions when identical controls (e.g. "Next")
 * appear on consecutive screens in a multi-page flow.
 */
export function computeStepId(expect: unknown, act: unknown, target: unknown): string {
  const payload = `${JSON.stringify(canonicalizeValue(expect))}|${JSON.stringify(canonicalizeValue(act))}|${JSON.stringify(canonicalizeValue(target))}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 8);
}

/**
 * Enforce version-agnostic procedure IDs (strip any accidental `_vN` suffix).
 */
export function normalizeProcedureId(rawId: string): string {
  const cleaned = String(rawId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_v\d+$/i, "");
  return cleaned || `proc_${Date.now()}`;
}

export async function dbUpsertLearnedProcedure(row: LearnedProcedureDbRow): Promise<void> {
  const safeId = normalizeProcedureId(row.id);
  await dbWriter.run(
    `INSERT OR REPLACE INTO learned_procedures (
      id, name, version, scope, kind, embedding_model, locale, summary,
      intent_examples_json, param_patterns_json, params_json, steps_json, pitfalls_json,
      script_path, status, total_runs, success_count, fail_count, takeover_count,
      consecutive_fails, distinct_ok_params_json, embedding,
      last_run_at, last_verified_at, updated_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    [
      safeId,
      row.name,
      Math.max(1, Number(row.version) || 1),
      row.scope,
      row.kind,
      row.embedding_model,
      row.locale,
      row.summary,
      row.intent_examples_json || "[]",
      row.param_patterns_json || "[]",
      row.params_json || "{}",
      row.steps_json || "[]",
      row.pitfalls_json || "[]",
      row.script_path || null,
      row.status || "draft",
      Number(row.total_runs) || 0,
      Number(row.success_count) || 0,
      Number(row.fail_count) || 0,
      Number(row.takeover_count) || 0,
      Number(row.consecutive_fails) || 0,
      row.distinct_ok_params_json || "[]",
      row.embedding || null,
      row.last_run_at || null,
      row.last_verified_at || null,
      row.updated_at || new Date().toISOString(),
      row.created_at || new Date().toISOString()
    ]
  );
}

export async function dbGetLearnedProcedure(id: string): Promise<LearnedProcedureDbRow | null> {
  const rows = await dbWriter.queryAll<LearnedProcedureDbRow>(
    "SELECT * FROM learned_procedures WHERE id = ? LIMIT 1;",
    [normalizeProcedureId(id)]
  );
  return rows[0] || null;
}

export async function dbListLearnedProcedures(
  opts?: { scope?: ProcedureScope; status?: ProcedureStatus; limit?: number }
): Promise<LearnedProcedureDbRow[]> {
  const where: string[] = [];
  const params: any[] = [];
  if (opts?.scope) {
    where.push("scope = ?");
    params.push(opts.scope);
  }
  if (opts?.status) {
    where.push("status = ?");
    params.push(opts.status);
  }
  const lim = Math.min(Math.max(1, Number(opts?.limit) || 100), 500);
  const sql = `SELECT * FROM learned_procedures${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT ?;`;
  params.push(lim);
  return dbWriter.queryAll<LearnedProcedureDbRow>(sql, params);
}

export async function dbDeleteLearnedProcedure(id: string): Promise<boolean> {
  const safeId = normalizeProcedureId(id);
  const existing = await dbGetLearnedProcedure(safeId);
  if (!existing) return false;
  await dbWriter.transaction((db) => {
    const s1 = db.prepare("DELETE FROM procedure_step_stats WHERE procedure_id = ?;");
    s1.run([safeId]);
    s1.free();
    const s2 = db.prepare("DELETE FROM procedure_runs WHERE procedure_id = ?;");
    s2.run([safeId]);
    s2.free();
    const s3 = db.prepare("DELETE FROM learned_procedures WHERE id = ?;");
    s3.run([safeId]);
    s3.free();
  });
  return true;
}

export async function dbRecordProcedureStepStat(
  procedureId: string,
  stepId: string,
  ok: boolean,
  error?: string
): Promise<void> {
  const safeId = normalizeProcedureId(procedureId);
  const now = new Date().toISOString();
  await dbWriter.run(
    `INSERT INTO procedure_step_stats (procedure_id, step_id, attempts, ok_count, fail_count, last_error, last_failed_at)
     VALUES (?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT(procedure_id, step_id) DO UPDATE SET
       attempts = attempts + 1,
       ok_count = ok_count + ?,
       fail_count = fail_count + ?,
       last_error = CASE WHEN ? = 1 THEN last_error ELSE ? END,
       last_failed_at = CASE WHEN ? = 1 THEN last_failed_at ELSE ? END;`,
    [
      safeId,
      stepId,
      ok ? 1 : 0,
      ok ? 0 : 1,
      ok ? null : (error || "step failed").slice(0, 300),
      ok ? null : now,
      ok ? 1 : 0,
      ok ? 0 : 1,
      ok ? 1 : 0,
      ok ? null : (error || "step failed").slice(0, 300),
      ok ? 1 : 0,
      ok ? null : now
    ]
  );
}

export async function dbGetProcedureStepStats(procedureId: string): Promise<ProcedureStepStatRow[]> {
  return dbWriter.queryAll<ProcedureStepStatRow>(
    "SELECT * FROM procedure_step_stats WHERE procedure_id = ? ORDER BY fail_count DESC, attempts DESC;",
    [normalizeProcedureId(procedureId)]
  );
}

export async function dbInsertProcedureRun(run: ProcedureRunRow): Promise<void> {
  const safeProcId = normalizeProcedureId(run.procedure_id);
  await dbWriter.transaction((db) => {
    const ins = db.prepare(`
      INSERT INTO procedure_runs (id, procedure_id, goal, params_json, outcome, failed_step_id, duration_ms, error_summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);
    ins.run([
      run.id,
      safeProcId,
      run.goal.slice(0, 400),
      run.params_json || null,
      run.outcome,
      run.failed_step_id || null,
      run.duration_ms !== null && run.duration_ms !== undefined ? Math.round(run.duration_ms) : null,
      run.error_summary ? run.error_summary.slice(0, 400) : null,
      run.created_at || new Date().toISOString()
    ]);
    ins.free();
    // Rolling cap: keep latest 200 procedure run logs to avoid unbounded DB growth.
    db.run(`
      DELETE FROM procedure_runs
      WHERE id NOT IN (SELECT id FROM procedure_runs ORDER BY created_at DESC LIMIT 200);
    `);
  });
}

export async function dbListProcedureRuns(procedureId?: string, limit: number = 50): Promise<ProcedureRunRow[]> {
  const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
  if (procedureId) {
    return dbWriter.queryAll<ProcedureRunRow>(
      "SELECT * FROM procedure_runs WHERE procedure_id = ? ORDER BY created_at DESC LIMIT ?;",
      [normalizeProcedureId(procedureId), lim]
    );
  }
  return dbWriter.queryAll<ProcedureRunRow>(
    "SELECT * FROM procedure_runs ORDER BY created_at DESC LIMIT ?;",
    [lim]
  );
}
