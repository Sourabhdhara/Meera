import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PC_CLI_CANDIDATES = [
  "git", "node", "npm", "python", "pip", "curl", "certutil",
  "strings", "objdump", "readelf", "gh", "rg", "sg", "ast-grep", "semgrep",
  "r2", "radare2", "jadx", "ghidraRun", "nmap", "tshark",
  "trivy", "gitleaks", "ffmpeg", "docker", "winget", "code"
];

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  if (net.isIPv4(h)) {
    const parts = h.split(".").map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  return false;
}

interface RecycledItemEntry {
  recycle_id: string;
  name: string;
  original_path: string;
  size_bytes: number;
  deleted_at: string;
  deleted_ms: number;
  is_dir: boolean;
  meta_path: string;
  payload_path: string;
}

function windowsFiletimeToDate(filetime: bigint): Date {
  const EPOCH_DIFF = 116444736000000000n;
  const ms = Number((filetime - EPOCH_DIFF) / 10000n);
  return Number.isFinite(ms) ? new Date(ms) : new Date(0);
}

export function scanWindowsRecycleBin(query = ""): RecycledItemEntry[] {
  if (process.platform !== "win32") return [];
  const items: RecycledItemEntry[] = [];
  const q = String(query || "").trim().toLowerCase();

  for (let code = 67; code <= 90; code++) {
    const drive = String.fromCharCode(code);
    const binRoot = `${drive}:\\$Recycle.Bin`;
    if (!fs.existsSync(binRoot)) continue;
    let sids: string[] = [];
    try {
      sids = fs.readdirSync(binRoot);
    } catch {
      continue;
    }
    for (const sid of sids) {
      const sidDir = path.join(binRoot, sid);
      let files: string[] = [];
      try {
        files = fs.readdirSync(sidDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.startsWith("$I")) continue;
        const metaPath = path.join(sidDir, file);
        const payloadName = "$R" + file.slice(2);
        const payloadPath = path.join(sidDir, payloadName);
        if (!fs.existsSync(payloadPath)) continue;
        try {
          const buf = fs.readFileSync(metaPath);
          if (buf.length < 28) continue;
          const version = Number(buf.readBigInt64LE(0));
          const sizeBytes = Number(buf.readBigUInt64LE(8));
          const deletedDate = windowsFiletimeToDate(buf.readBigInt64LE(16));
          let originalPath = "";
          if (version === 2 && buf.length >= 28) {
            const charLen = buf.readUInt32LE(24);
            const byteEnd = Math.min(buf.length, 28 + charLen * 2);
            originalPath = buf.subarray(28, byteEnd).toString("utf16le").replace(/\0+$/g, "");
          } else if (version === 1) {
            originalPath = buf.subarray(24, Math.min(buf.length, 544)).toString("utf16le").split("\0")[0];
          }
          if (!originalPath) continue;
          if (q && !originalPath.toLowerCase().includes(q) && !file.toLowerCase().includes(q)) continue;
          let isDir = false;
          try { isDir = fs.statSync(payloadPath).isDirectory(); } catch {}
          items.push({
            recycle_id: file,
            name: path.basename(originalPath),
            original_path: originalPath,
            size_bytes: sizeBytes,
            deleted_at: deletedDate.toISOString(),
            deleted_ms: deletedDate.getTime(),
            is_dir: isDir,
            meta_path: metaPath,
            payload_path: payloadPath
          });
        } catch {}
      }
    }
  }

  return items.sort((a, b) => b.deleted_ms - a.deleted_ms);
}

export async function recoverRecycleBinAction(
  params: { action: string; query?: string; recycle_id?: string; restore_to?: string; limit?: number },
  workingDir: string
): Promise<any> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Windows Recycle Bin recovery is supported on Windows hosts only." };
  }
  const rawAction = String(params.action || "list").trim().toLowerCase();
  const action =
    rawAction === "restore" || (rawAction === "recover" && Boolean(params.recycle_id || params.query))
      ? "restore"
      : (!rawAction || rawAction === "list" || rawAction === "recover_recycle_bin" || rawAction === "search" || rawAction === "find" || rawAction === "check")
        ? "list"
        : rawAction;

  if (action === "list") {
    const cap = Math.min(Math.max(1, Number(params.limit) || 20), 50);
    const items = scanWindowsRecycleBin(params.query || "");
    return {
      ok: true,
      total_matches: items.length,
      items: items.slice(0, cap).map((x) => ({
        recycle_id: x.recycle_id,
        name: x.name,
        original_path: x.original_path,
        size_bytes: x.size_bytes,
        is_dir: x.is_dir,
        deleted_at: x.deleted_at
      }))
    };
  }

  if (action === "restore") {
    const rid = String(params.recycle_id || "").trim();
    const query = String(params.query || "").trim();
    if (!rid && !query) {
      return { ok: false, error: "Pass recycle_id or query (file name/path) to restore." };
    }
    const all = scanWindowsRecycleBin("");
    let match: RecycledItemEntry | undefined;
    if (rid) {
      match = all.find((x) => x.recycle_id.toLowerCase() === rid.toLowerCase());
      if (!match) return { ok: false, error: `Recycle Bin item '${rid}' not found.` };
    } else {
      const ql = query.toLowerCase();
      const exact = all.filter((x) => x.name.toLowerCase() === ql || x.original_path.toLowerCase() === ql);
      const candidates = exact.length > 0 ? exact : all.filter((x) => x.original_path.toLowerCase().includes(ql));
      if (candidates.length === 0) {
        return { ok: false, error: `No deleted item matching '${query}' found in Recycle Bin.` };
      }
      if (candidates.length > 1 && exact.length !== 1) {
        return {
          ok: false,
          ambiguous: true,
          error: `Multiple deleted items match '${query}'. Pass exact recycle_id to restore cleanly.`,
          matches: candidates.slice(0, 8).map((x) => ({
            recycle_id: x.recycle_id,
            name: x.name,
            original_path: x.original_path,
            deleted_at: x.deleted_at
          }))
        };
      }
      match = candidates[0];
    }

    const destPath = params.restore_to && params.restore_to.trim()
      ? resolvePathAgainstRoot(params.restore_to.trim(), workingDir)
      : match.original_path;
    if (fs.existsSync(destPath)) {
      return {
        ok: false,
        conflict: true,
        error: `Destination already exists: '${destPath}'. Pass restore_to with a new path to avoid overwriting.`,
        recycle_id: match.recycle_id
      };
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try {
      fs.renameSync(match.payload_path, destPath);
    } catch {
      if (match.is_dir) {
        fs.cpSync(match.payload_path, destPath, { recursive: true });
        fs.rmSync(match.payload_path, { recursive: true, force: true });
      } else {
        fs.copyFileSync(match.payload_path, destPath);
        fs.unlinkSync(match.payload_path);
      }
    }
    try { fs.unlinkSync(match.meta_path); } catch {}

    return {
      ok: true,
      restored: true,
      recycle_id: match.recycle_id,
      original_path: match.original_path,
      restored_to: destPath,
      size_bytes: match.size_bytes,
      deleted_at: match.deleted_at
    };
  }

  return { ok: false, error: `Unknown action '${action}'. Use list or restore.` };
}

export async function fetchPublicWebPage(rawUrl: string, maxChars = 10000): Promise<{ ok: boolean; url?: string; contentType?: string; text?: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, error: "Invalid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http/https URLs are supported." };
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "Access to private/loopback addresses is blocked." };
  }
  try {
    const resp = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(12000),
      headers: { "User-Agent": "MEERA-Engineer/1.0" }
    });
    if (!resp.ok) {
      return { ok: false, url: parsed.toString(), error: `HTTP ${resp.status} ${resp.statusText}` };
    }
    const ctype = String(resp.headers.get("content-type") || "text/plain");
    let body = await resp.text();
    if (/text\/html|application\/xhtml/i.test(ctype)) {
      body = body
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
    }
    const cap = Math.min(Math.max(Number(maxChars) || 10000, 1000), 20000);
    return {
      ok: true,
      url: parsed.toString(),
      contentType: ctype,
      text: body.length > cap ? `${body.slice(0, cap)}\n...[truncated]` : body
    };
  } catch (err: any) {
    return { ok: false, url: parsed.toString(), error: err?.message || String(err) };
  }
}

export async function discoverInstalledPcTools(): Promise<{ installed: Array<{ name: string; path: string }>; missing: string[] }> {
  const installed: Array<{ name: string; path: string }> = [];
  const missing: string[] = [];
  const lookupCmd = process.platform === "win32" ? "where.exe" : "which";
  for (const tool of PC_CLI_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(lookupCmd, [tool], { windowsHide: true, timeout: 2500 });
      const firstLine = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
      if (firstLine) {
        installed.push({ name: tool, path: firstLine });
        continue;
      }
    } catch {}
    missing.push(tool);
  }
  return { installed, missing };
}
