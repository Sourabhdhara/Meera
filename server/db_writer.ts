/**
 * MEERA Single Serialized DbWriter Queue (sql.js concurrency & durability fix)
 * All writes across Pilot, Runner, Distiller, Ben, and Cron flow through this
 * single serialized queue with a 500ms debounced atomic flush and immediate
 * flushSync() on process exit / SIGINT / SIGTERM.
 */

import type { Database } from "sql.js";

export type DbWriteFn<T = void> = (db: Database) => T | Promise<T>;

const DEFAULT_DEBOUNCE_MS = 500;

export class DbWriter {
  private getDbFn: (() => Promise<Database>) | null = null;
  private flushFn: (() => void) | null = null;
  private debounceMs: number;
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private hooksRegistered = false;
  private pendingCount = 0;

  constructor(debounceMs: number = DEFAULT_DEBOUNCE_MS) {
    this.debounceMs = Math.max(50, debounceMs);
  }

  /**
   * Bind the underlying sql.js getter and atomic disk flush implementation.
   * Safe to call once during module initialization.
   */
  public bind(getDbFn: () => Promise<Database>, flushFn: () => void): void {
    this.getDbFn = getDbFn;
    this.flushFn = flushFn;
    this.registerShutdownHooks();
  }

  private registerShutdownHooks(): void {
    if (this.hooksRegistered) return;
    this.hooksRegistered = true;
    process.once("exit", () => {
      this.flushSync();
    });
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => {
        this.flushSync();
      });
    }
  }

  /**
   * Mark database dirty and schedule a single debounced atomic disk flush (500ms).
   */
  public scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushSync();
    }, this.debounceMs);
    if (typeof this.flushTimer.unref === "function") {
      this.flushTimer.unref();
    }
  }

  /**
   * Immediately flush pending dirty writes to disk synchronously.
   * Safe to call on shutdown/exit or in tests.
   */
  public flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty || !this.flushFn) return;
    try {
      this.dirty = false;
      this.flushFn();
    } catch (err) {
      this.dirty = true;
      console.error("[DbWriter] Synchronous flush failed:", err);
    }
  }

  public isDirty(): boolean {
    return this.dirty;
  }

  public getPendingCount(): number {
    return this.pendingCount;
  }

  /**
   * Serialize an arbitrary write operation against sql.js.
   */
  public enqueue<T>(fn: DbWriteFn<T>, flushNow = false): Promise<T> {
    if (!this.getDbFn) {
      return Promise.reject(new Error("DbWriter is not bound to a database instance."));
    }
    const getDbFn = this.getDbFn;
    this.pendingCount++;
    const task = this.queue.then(async () => {
      try {
        const db = await getDbFn();
        const res = await fn(db);
        if (flushNow) {
          this.dirty = true;
          this.flushSync();
        } else {
          this.scheduleFlush();
        }
        return res;
      } finally {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      }
    });
    // Keep queue alive even if an individual write rejects.
    this.queue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /**
   * Execute a single parameterized write statement through the serialized queue.
   */
  public run(sql: string, params: any[] = [], flushNow = false): Promise<void> {
    return this.enqueue((db) => {
      const stmt = db.prepare(sql);
      try {
        stmt.run(params);
      } finally {
        stmt.free();
      }
    }, flushNow);
  }

  /**
   * Execute multiple writes atomically inside a SQLite transaction.
   */
  public transaction<T>(fn: (db: Database) => T, flushNow = false): Promise<T> {
    return this.enqueue((db) => {
      db.run("BEGIN IMMEDIATE TRANSACTION;");
      try {
        const out = fn(db);
        db.run("COMMIT;");
        return out;
      } catch (err) {
        try {
          db.run("ROLLBACK;");
        } catch {}
        throw err;
      }
    }, flushNow);
  }

  /**
   * Read rows using a prepared statement (waits for any queued prior writes to land in-memory).
   */
  public async queryAll<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T[]> {
    if (!this.getDbFn) {
      throw new Error("DbWriter is not bound to a database instance.");
    }
    await this.queue;
    const db = await this.getDbFn();
    const stmt = db.prepare(sql);
    const out: T[] = [];
    try {
      if (params.length > 0) stmt.bind(params);
      while (stmt.step()) {
        out.push(stmt.getAsObject() as unknown as T);
      }
    } finally {
      stmt.free();
    }
    return out;
  }
}

export const dbWriter = new DbWriter(DEFAULT_DEBOUNCE_MS);
