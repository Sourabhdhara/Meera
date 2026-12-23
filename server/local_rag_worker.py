#!/usr/bin/env python3
"""
MEERA Local Doc Deep-Research FTS5 Worker
Uses Python stdlib sqlite3 with SQLite FTS5 + BM25 + snippet() ranking.
Accepts a single JSON action request via stdin or CLI file argument.
"""
import json
import os
import re
import sqlite3
import sys


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """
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
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_docs_meta_folder ON docs_meta(folder);"
    )
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
            doc_path UNINDEXED,
            folder UNINDEXED,
            title,
            chunk_index UNINDEXED,
            content,
            tokenize = 'unicode61'
        );
        """
    )
    conn.commit()


def build_fts_query(raw_query: str, mode: str = "and") -> str:
    tokens = re.findall(r"[\w\u0900-\u097F]+", raw_query or "", flags=re.UNICODE)
    cleaned = [t.strip() for t in tokens if len(t.strip()) >= 2]
    if not cleaned:
        cleaned = [t.strip() for t in tokens if t.strip()]
    if not cleaned:
        return ""
    quoted = [f'"{t}"' for t in cleaned[:14]]
    if mode == "or":
        return " OR ".join(quoted)
    return " ".join(quoted)


def handle_status(conn: sqlite3.Connection) -> dict:
    doc_count = conn.execute("SELECT COUNT(*) FROM docs_meta").fetchone()[0]
    chunk_count = conn.execute("SELECT COUNT(*) FROM chunks_fts").fetchone()[0]
    folders = [
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT folder FROM docs_meta ORDER BY folder ASC LIMIT 50"
        ).fetchall()
    ]
    recent_docs = [
        {"path": r[0], "title": r[1], "chunks": r[2], "indexed_at": r[3]}
        for r in conn.execute(
            "SELECT doc_path, title, chunk_count, indexed_at FROM docs_meta ORDER BY indexed_at DESC LIMIT 20"
        ).fetchall()
    ]
    return {
        "ok": True,
        "engine": "sqlite_fts5_bm25",
        "docs_count": int(doc_count),
        "chunks_count": int(chunk_count),
        "folders": folders,
        "recent_docs": recent_docs,
    }


def handle_get_meta(conn: sqlite3.Connection, doc_paths: list) -> dict:
    if not doc_paths:
        return {"ok": True, "meta": {}}
    out = {}
    for i in range(0, len(doc_paths), 400):
        batch = doc_paths[i : i + 400]
        placeholders = ",".join("?" for _ in batch)
        rows = conn.execute(
            f"SELECT doc_path, size, mtime_ms, chunk_count FROM docs_meta WHERE doc_path IN ({placeholders})",
            batch,
        ).fetchall()
        for r in rows:
            out[r[0]] = {"size": r[1], "mtime_ms": r[2], "chunk_count": r[3]}
    return {"ok": True, "meta": out}


def handle_upsert_batch(conn: sqlite3.Connection, docs: list) -> dict:
    upserted = 0
    total_chunks = 0
    for doc in docs:
        doc_path = str(doc.get("doc_path") or "").strip()
        if not doc_path:
            continue
        folder = str(doc.get("folder") or "")
        title = str(doc.get("title") or os.path.basename(doc_path))
        ext = str(doc.get("ext") or "")
        size = int(doc.get("size") or 0)
        mtime_ms = int(doc.get("mtime_ms") or 0)
        indexed_at = str(doc.get("indexed_at") or "")
        chunks = doc.get("chunks") or []

        conn.execute("DELETE FROM chunks_fts WHERE doc_path = ?", (doc_path,))
        for idx, chunk_text in enumerate(chunks):
            txt = str(chunk_text or "").strip()
            if not txt:
                continue
            conn.execute(
                "INSERT INTO chunks_fts(doc_path, folder, title, chunk_index, content) VALUES (?, ?, ?, ?, ?)",
                (doc_path, folder, title, idx, txt),
            )
            total_chunks += 1

        conn.execute(
            """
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
            """,
            (doc_path, folder, title, ext, size, mtime_ms, len(chunks), indexed_at),
        )
        upserted += 1
    conn.commit()
    return {"ok": True, "upserted_docs": upserted, "upserted_chunks": total_chunks}


def handle_search(conn: sqlite3.Connection, query: str, folder: str, top_k: int) -> dict:
    limit = max(1, min(30, int(top_k or 8)))
    folder_filter = (folder or "").strip()
    hits = []

    for mode in ("and", "or"):
        fts_q = build_fts_query(query, mode)
        if not fts_q:
            break
        sql = (
            "SELECT doc_path, folder, title, chunk_index, content, "
            "bm25(chunks_fts) AS rank, "
            "snippet(chunks_fts, 4, '[', ']', '...', 18) AS snip "
            "FROM chunks_fts WHERE chunks_fts MATCH ? "
        )
        params = [fts_q]
        if folder_filter:
            sql += "AND LOWER(folder) LIKE LOWER(?) "
            params.append(folder_filter + "%")
        sql += "ORDER BY rank ASC LIMIT ?"
        params.append(limit)
        try:
            rows = conn.execute(sql, params).fetchall()
        except sqlite3.OperationalError:
            rows = []
        if rows:
            for r in rows:
                hits.append(
                    {
                        "doc_path": r[0],
                        "folder": r[1],
                        "title": r[2],
                        "chunk_index": int(r[3]),
                        "content": r[4],
                        "bm25": float(r[5]),
                        "snippet": r[6],
                    }
                )
            if len(hits) >= min(3, limit) or mode == "or":
                break

    # Deduplicate by (doc_path, chunk_index) if OR fallback ran
    seen = set()
    unique_hits = []
    for h in hits:
        k = (h["doc_path"], h["chunk_index"])
        if k in seen:
            continue
        seen.add(k)
        unique_hits.append(h)

    return {"ok": True, "hits": unique_hits[:limit]}


def handle_neighbors(conn: sqlite3.Connection, pairs: list) -> dict:
    out = {}
    for item in pairs[:8]:
        doc_path = str(item.get("doc_path") or "")
        idx = int(item.get("chunk_index") or 0)
        if not doc_path:
            continue
        rows = conn.execute(
            "SELECT chunk_index, content FROM chunks_fts WHERE doc_path = ? AND chunk_index BETWEEN ? AND ? ORDER BY chunk_index ASC",
            (doc_path, max(0, idx - 1), idx + 1),
        ).fetchall()
        out[f"{doc_path}#{idx}"] = [
            {"chunk_index": int(r[0]), "content": r[1]} for r in rows
        ]
    return {"ok": True, "neighbors": out}


def handle_clear(conn: sqlite3.Connection, folder: str) -> dict:
    f = (folder or "").strip()
    if f:
        conn.execute("DELETE FROM chunks_fts WHERE LOWER(folder) LIKE LOWER(?)", (f + "%",))
        conn.execute("DELETE FROM docs_meta WHERE LOWER(folder) LIKE LOWER(?)", (f + "%",))
    else:
        conn.execute("DELETE FROM chunks_fts")
        conn.execute("DELETE FROM docs_meta")
    conn.commit()
    return {"ok": True, "cleared": True}


def main() -> None:
    try:
        raw = sys.stdin.read()
        if not raw and len(sys.argv) > 1 and os.path.exists(sys.argv[1]):
            with open(sys.argv[1], "r", encoding="utf-8") as fh:
                raw = fh.read()
        req = json.loads(raw)
        db_path = req["db_path"]
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        conn = sqlite3.connect(db_path, timeout=15.0)
        try:
            ensure_schema(conn)
            action = req.get("action")
            if action == "status":
                res = handle_status(conn)
            elif action == "get_meta":
                res = handle_get_meta(conn, req.get("doc_paths") or [])
            elif action == "upsert_batch":
                res = handle_upsert_batch(conn, req.get("docs") or [])
            elif action == "search":
                res = handle_search(
                    conn,
                    str(req.get("query") or ""),
                    str(req.get("folder") or ""),
                    int(req.get("top_k") or 8),
                )
            elif action == "neighbors":
                res = handle_neighbors(conn, req.get("pairs") or [])
            elif action == "clear":
                res = handle_clear(conn, str(req.get("folder") or ""))
            else:
                res = {"ok": False, "error": f"Unknown action: {action}"}
        finally:
            conn.close()
        sys.stdout.write(json.dumps(res, ensure_ascii=False))
        sys.stdout.flush()
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.stdout.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
