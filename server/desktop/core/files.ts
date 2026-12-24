import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as zlib from "zlib";
import { spawn } from "child_process";
import { createRequire } from "module";

const safeRequire = typeof require !== "undefined"
  ? require
  : createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// FileEngine (Tier 1 Direct V8 File I/O Core)
// Provides safe, high-speed file operations, listing, search, and Recycle Bin.
// ---------------------------------------------------------------------------

/**
 * Recovers from truncated user-profile paths produced by voice/LLM typos
 * (e.g. 'C:\Users\Soura\OneDrive\Desktop' -> 'C:\Users\Sourabh Dhara\OneDrive\Desktop')
 * strictly when the literal 'C:\Users\<segment>' folder does not exist on disk.
 */
export function repairTruncatedUserHomePath(resolved: string): string {
  const m = String(resolved || "").match(/^([a-z]:\\Users\\)([^\\]+)(\\.*|$)/i);
  if (!m) return resolved;
  const usersRoot = m[1];
  const segment = m[2];
  const rest = m[3] || "";
  const homeDir = os.homedir();
  const homeBase = path.basename(homeDir);
  if (
    segment.length >= 3 &&
    segment.toLowerCase() !== homeBase.toLowerCase() &&
    (homeBase.toLowerCase().startsWith(segment.toLowerCase()) ||
      homeBase.toLowerCase().split(/\s+/)[0] === segment.toLowerCase()) &&
    !fs.existsSync(path.join(usersRoot, segment))
  ) {
    return path.join(homeDir, rest.replace(/^\\+/, ""));
  }
  return resolved;
}

export class FileEngine {
  private static readonly USER_FOLDER_ALIASES: Record<string, string> = {
    desktop: "Desktop",
    downloads: "Downloads",
    download: "Downloads",
    documents: "Documents",
    document: "Documents",
    docs: "Documents",
    videos: "Videos",
    pictures: "Pictures",
    photos: "Pictures",
    music: "Music",
    onedrive: "OneDrive"
  };

  public resolvePath(inputPath: string): string {
    let p = inputPath.trim();
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = path.join(os.homedir(), p.slice(1));
    } else if (p.startsWith("%") && p.includes("%", 1)) {
      const match = p.match(/^%([^%]+)%(.*)$/);
      if (match) {
        const envVal = process.env[match[1]];
        if (envVal) {
          const rest = match[2].replace(/^[\\/]+/, "");
          p = rest ? path.join(envVal, rest) : envVal;
        }
      }
    } else if (!path.isAbsolute(p)) {
      const norm = p.replace(/\\/g, "/").replace(/^\.\//, "");
      const slashIdx = norm.indexOf("/");
      const head = (slashIdx >= 0 ? norm.slice(0, slashIdx) : norm).toLowerCase();
      const rest = slashIdx >= 0 ? norm.slice(slashIdx + 1) : "";
      const mappedFolder = FileEngine.USER_FOLDER_ALIASES[head];
      if (mappedFolder) {
        const homeTarget = rest
          ? path.join(os.homedir(), mappedFolder, rest)
          : path.join(os.homedir(), mappedFolder);
        const oneDriveTarget = rest
          ? path.join(os.homedir(), "OneDrive", mappedFolder, rest)
          : path.join(os.homedir(), "OneDrive", mappedFolder);
        if (fs.existsSync(homeTarget)) {
          p = homeTarget;
        } else if (fs.existsSync(oneDriveTarget)) {
          p = oneDriveTarget;
        } else {
          p = homeTarget;
        }
      }
    }
    let resolved = repairTruncatedUserHomePath(path.resolve(p));
    // Recover from LLM markdown-escaped underscores (e.g. 'rtu\_result.pdf') if literal path does not exist.
    if (!fs.existsSync(resolved) && resolved.includes("\\_")) {
      const unescaped = resolved.replace(/\\_/g, "_");
      if (fs.existsSync(unescaped)) return unescaped;
    }
    return resolved;
  }

  public async readText(targetPath: string, maxChars: number = 15000, startLine?: number, endLine?: number): Promise<{ ok: boolean; content?: string; path: string; totalLines?: number; truncated?: boolean; error?: string }> {
    const p = this.resolvePath(targetPath);
    try {
      const data = await fs.promises.readFile(p, "utf-8");
      const lines = data.split(/\r?\n/);
      const totalLines = lines.length;

      if (typeof startLine === "number" || typeof endLine === "number") {
        const s = Math.max(1, startLine || 1) - 1;
        const e = Math.min(totalLines, endLine || totalLines);
        const cap = Math.max(maxChars || 15000, endLine ? 24000 : 18000);
        const outLines: string[] = [];
        let charCount = 0;
        let lastIncludedLine = s;
        let rangeTruncated = false;
        for (let idx = s; idx < e; idx++) {
          const numbered = `${idx + 1}: ${lines[idx]}`;
          if (charCount + numbered.length + 1 > cap && outLines.length > 0) {
            rangeTruncated = true;
            break;
          }
          outLines.push(numbered);
          charCount += numbered.length + 1;
          lastIncludedLine = idx + 1;
        }
        const content = rangeTruncated
          ? `${outLines.join("\n")}\n\n[Truncated at line ${lastIncludedLine} of ${totalLines} (${cap} chars limit). Call read_file with start_line=${lastIncludedLine + 1}, end_line=${Math.min(totalLines, lastIncludedLine + 150)} to continue.]`
          : outLines.join("\n");
        return {
          ok: true,
          path: p,
          totalLines,
          truncated: rangeTruncated,
          content
        };
      }

      const truncated = data.length > maxChars;
      return {
        ok: true,
        path: p,
        totalLines,
        truncated,
        content: truncated ? data.slice(0, maxChars) + "\n...[truncated]" : data
      };
    } catch (err: any) {
      return { ok: false, path: p, error: `Failed reading '${p}': ${err.message}` };
    }
  }

  public async editFileContent(targetPath: string, target: string, replacement: string): Promise<{ ok: boolean; path: string; replacements?: number; error?: string }> {
    const p = this.resolvePath(targetPath);
    try {
      if (!fs.existsSync(p)) {
        return { ok: false, path: p, error: `File not found: '${p}'` };
      }
      const data = await fs.promises.readFile(p, "utf-8");
      if (!data.includes(target)) {
        return { ok: false, path: p, error: `Target snippet not found in file. Make sure target matches exact indentation and whitespace.` };
      }
      // Count occurrences
      let count = 0;
      let pos = 0;
      while ((pos = data.indexOf(target, pos)) !== -1) {
        count++;
        pos += target.length;
      }
      const updated = data.split(target).join(replacement);
      await fs.promises.writeFile(p, updated, "utf-8");
      return { ok: true, path: p, replacements: count };
    } catch (err: any) {
      return { ok: false, path: p, error: `Failed editing '${p}': ${err.message}` };
    }
  }

  public async searchCodebase(query: string, searchDir: string = ".", maxResults: number = 30): Promise<{ ok: boolean; matches: Array<{ file: string; line: number; text: string }>; count: number; error?: string }> {
    const rootDir = this.resolvePath(searchDir);
    const matches: Array<{ file: string; line: number; text: string }> = [];

    const ignoreDirs = new Set(["node_modules", ".git", "dist", ".next", "build", ".venv", "venv", "__pycache__"]);

    const walk = async (dir: string) => {
      if (matches.length >= maxResults) return;
      try {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (matches.length >= maxResults) break;
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!ignoreDirs.has(entry.name)) {
              await walk(fullPath);
            }
          } else if (entry.isFile()) {
            // Check file size (< 2MB to prevent lockup)
            try {
              const stat = await fs.promises.stat(fullPath);
              if (stat.size > 2 * 1024 * 1024) continue;
              const content = await fs.promises.readFile(fullPath, "utf-8");
              if (content.toLowerCase().includes(query.toLowerCase())) {
                const lines = content.split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                  if (lines[i].toLowerCase().includes(query.toLowerCase())) {
                    matches.push({
                      file: path.relative(rootDir, fullPath),
                      line: i + 1,
                      text: lines[i].trim().slice(0, 160)
                    });
                    if (matches.length >= maxResults) break;
                  }
                }
              }
            } catch {
              // Ignore binary or unreadable files
            }
          }
        }
      } catch (err: any) {
        // Skip inaccessible dirs
      }
    };

    try {
      await walk(rootDir);
      return { ok: true, matches, count: matches.length };
    } catch (err: any) {
      return { ok: false, matches: [], count: 0, error: err.message };
    }
  }

  public async writeText(targetPath: string, content: string): Promise<{ ok: boolean; path: string; result?: string; error?: string }> {
    const p = this.resolvePath(targetPath);
    try {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.writeFile(p, content, "utf-8");
      return { ok: true, path: p, result: `Successfully wrote ${content.length} characters to '${path.basename(p)}'.` };
    } catch (err: any) {
      return { ok: false, path: p, error: `Failed writing to '${p}': ${err.message}` };
    }
  }

  public async appendText(targetPath: string, content: string, withTimestamp: boolean = true): Promise<{ ok: boolean; path: string; result?: string; error?: string }> {
    const p = this.resolvePath(targetPath);
    const ts = withTimestamp ? `\n[${new Date().toISOString().replace("T", " ").substring(0, 19)}] ` : "\n";
    const line = `${ts}${content}\n`;
    try {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.appendFile(p, line, "utf-8");
      return { ok: true, path: p, result: `Successfully appended note to '${path.basename(p)}'.` };
    } catch (err: any) {
      return { ok: false, path: p, error: `Failed appending to '${p}': ${err.message}` };
    }
  }

  public async listDir(folderPath: string = "~/Desktop"): Promise<{ ok: boolean; directory: string; count: number; entries: any[]; error?: string }> {
    const p = this.resolvePath(folderPath);
    try {
      const dirents = await fs.promises.readdir(p, { withFileTypes: true });
      const entries = dirents.map(d => ({
        name: d.name,
        type: d.isDirectory() ? "directory" : "file"
      }));
      return { ok: true, directory: p, count: entries.length, entries: entries.slice(0, 100) };
    } catch (err: any) {
      return { ok: false, directory: p, count: 0, entries: [], error: `Failed listing folder '${p}': ${err.message}` };
    }
  }

  private static levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let corner = prev[0];
      prev[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const up = prev[j];
        prev[j] = a[i - 1] === b[j - 1] ? corner : 1 + Math.min(corner, prev[j], prev[j - 1]);
        corner = up;
      }
    }
    return prev[b.length];
  }

  private static matchScore(entryName: string, query: string): number {
    const rawQ = query.trim();
    if (!rawQ) return 0;

    // Glob/wildcard matching (e.g. '*.pptx', '*.ppt*', '*PS2*', 'receipt?.pdf')
    if (rawQ.includes("*") || rawQ.includes("?")) {
      const bare = rawQ.replace(/[*?.]/g, "").trim();
      if (!bare) return 0;
      const escaped = rawQ
        .toLowerCase()
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*+/g, ".*")
        .replace(/\?/g, ".");
      try {
        if (new RegExp(`^${escaped}$`, "i").test(entryName)) return 4;
      } catch {}
    }

    const norm = (s: string) => s.toLowerCase().replace(/[*?_\-]+/g, " ").replace(/\s+/g, " ").trim();
    const nNorm = norm(entryName);
    const qNorm = norm(rawQ);
    if (!qNorm) return 0;
    if (nNorm === qNorm) return 4;
    if (nNorm.includes(qNorm)) return 3;

    const qTokens = qNorm.split(" ").filter(Boolean);
    const nTokens = nNorm.split(" ").filter(Boolean);
    if (qTokens.length === 0 || nTokens.length === 0) return 0;

    // Require every query token to match (directly or within 1 typo for length >= 4/5)
    // so British/American spellings (e.g. 'practice' vs 'practise') still match cleanly.
    const allMatched = qTokens.every((qt) =>
      nTokens.some((nt) => {
        if (nt.includes(qt)) return true;
        const minLen = qTokens.length > 1 ? 3 : 5;
        if (qt.length >= minLen && nt.length >= minLen && Math.abs(nt.length - qt.length) <= 1) {
          return FileEngine.levenshtein(qt, nt) <= 1;
        }
        return false;
      })
    );
    return allMatched ? 2 : 0;
  }

  public async search(query: string, searchDir: string = "~"): Promise<{ ok: boolean; count: number; matches: string[]; searched_priority_first?: boolean; note?: string; error?: string }> {
    const rawDir = (searchDir || "~").trim();
    const q = query.trim();
    if (!q) return { ok: true, count: 0, matches: [] };

    const home = os.homedir();
    const resolvedRoot = this.resolvePath(rawDir);
    const isDriveRoot = /^[a-zA-Z]:[\\/]?$/.test(resolvedRoot);
    const isHomeOrBroad = rawDir === "~" || resolvedRoot.toLowerCase() === home.toLowerCase() || isDriveRoot;

    const ignoreDirs = new Set([
      "node_modules", ".git", "dist", ".next", "build", ".venv", "venv", "__pycache__",
      "appdata", "local settings", "application data", "my documents", "nethood", "printhood",
      "recent", "sendto", "templates", "cookies", "start menu",
      "windows", "program files", "program files (x86)", "programdata",
      "$recycle.bin", "system volume information", "recovery", "perflogs", "$winreagent"
    ]);

    const userPriorityFolders = ["Desktop", "Downloads", "Documents", "Videos", "Pictures", "Music", "OneDrive"];
    const queue: Array<{ dir: string; depth: number; maxDepth: number }> = [];
    const queued = new Set<string>();
    const enqueue = (dirPath: string, depth: number, maxDepth: number) => {
      try {
        const key = path.resolve(dirPath).toLowerCase();
        if (queued.has(key)) return;
        if (!fs.existsSync(dirPath)) return;
        queued.add(key);
        queue.push({ dir: dirPath, depth, maxDepth });
      } catch {}
    };

    if (isHomeOrBroad) {
      // Phase 1: Always search standard User folders first (where users save files/projects).
      for (const folder of userPriorityFolders) {
        enqueue(path.join(home, folder), 0, 5);
      }
      const oneDrive = path.join(home, "OneDrive");
      for (const sub of ["Desktop", "Documents", "Pictures", "Videos"]) {
        enqueue(path.join(oneDrive, sub), 0, 5);
      }
      // Phase 2: Remainder of current user's home directory, then explicit root if drive-wide.
      enqueue(home, 0, 4);
      if (isDriveRoot) {
        enqueue(resolvedRoot, 0, 4);
      }
    } else {
      const parts = rawDir.includes(",")
        ? rawDir.split(",").map((s) => s.trim()).filter(Boolean)
        : [rawDir];
      for (const part of parts) {
        const partResolved = this.resolvePath(part);
        enqueue(partResolved, 0, 5);
        const mapped = FileEngine.USER_FOLDER_ALIASES[part.toLowerCase()];
        if (mapped) {
          enqueue(path.join(home, mapped), 0, 5);
          enqueue(path.join(home, "OneDrive", mapped), 0, 5);
        }
      }
    }

    const scored: Array<{ path: string; score: number }> = [];
    const seenMatches = new Set<string>();
    const startedAt = Date.now();
    const TIME_BUDGET_MS = 4500;
    const MAX_MATCHES = 30;
    const MAX_DIRS_VISITED = 2500;
    let dirsVisited = 0;
    let timedOut = false;

    while (queue.length > 0 && scored.length < MAX_MATCHES && dirsVisited < MAX_DIRS_VISITED) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) {
        timedOut = true;
        break;
      }
      const current = queue.shift()!;
      if (current.depth > current.maxDepth) continue;
      dirsVisited++;

      try {
        const list = await fs.promises.readdir(current.dir, { withFileTypes: true });
        for (const item of list) {
          if (item.isSymbolicLink()) continue;
          const lowerName = item.name.toLowerCase();
          if (item.name.startsWith(".") || ignoreDirs.has(lowerName)) continue;

          const full = path.join(current.dir, item.name);
          const score = FileEngine.matchScore(item.name, q);
          if (score > 0 && !seenMatches.has(full.toLowerCase())) {
            seenMatches.add(full.toLowerCase());
            scored.push({ path: full, score });
            if (scored.length >= MAX_MATCHES) break;
          }

          if (item.isDirectory() && current.depth < current.maxDepth) {
            const fullKey = path.resolve(full).toLowerCase();
            if (!queued.has(fullKey)) {
              queued.add(fullKey);
              queue.push({ dir: full, depth: current.depth + 1, maxDepth: current.maxDepth });
            }
          }
        }
      } catch {}
    }

    scored.sort((a, b) => b.score - a.score);
    const matches = scored.map((m) => m.path);
    return {
      ok: true,
      count: matches.length,
      matches,
      searched_priority_first: isHomeOrBroad,
      ...(timedOut ? { note: "Stopped early after 4.5s scan budget to keep voice responsive." } : {})
    };
  }

  public safeDelete(targetPath: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    const p = this.resolvePath(targetPath);
    if (!fs.existsSync(p)) return Promise.resolve({ ok: false, error: `Path does not exist: '${p}'` });
    const isDir = fs.statSync(p).isDirectory();

    return new Promise((resolve) => {
      const escaped = p.replace(/'/g, "''");
      const ps = `
        Add-Type -AssemblyName Microsoft.VisualBasic
        ${isDir
          ? `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`
          : `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`}
      `;
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"]
      });
      let stderr = "";
      child.stderr?.on("data", (d) => { stderr += d.toString(); });
      child.on("close", (code) => {
        if (code === 0) {
          resolve({ ok: true, result: `Safely moved '${path.basename(p)}' to the Windows Recycle Bin.` });
        } else {
          resolve({ ok: false, error: stderr.trim() || "Failed to move path to Recycle Bin." });
        }
      });
      child.on("error", (err) => resolve({ ok: false, error: err.message }));
    });
  }

  public writeToNotepad(content: string, title: string = "Conversation"): { ok: boolean; result: string; path: string } {
    const safeTitle = title.replace(/[^a-zA-Z0-9_\-]/g, "_");
    const tmp = path.join(os.tmpdir(), `${safeTitle}.txt`);
    fs.writeFileSync(tmp, content, "utf-8");
    spawn("notepad.exe", [tmp], { detached: true, stdio: "ignore" }).unref();
    return { ok: true, path: tmp, result: `Wrote content to temporary file ${path.basename(tmp)} and opened in Notepad.` };
  }

  public async readDocumentText(targetPath: string, maxCharacters: number = 25000): Promise<{ ok: boolean; text?: string; format?: string; pages?: number; error?: string }> {
    const p = this.resolvePath(targetPath);
    if (!fs.existsSync(p)) {
      return { ok: false, error: `Document file not found: '${p}'` };
    }

    try {
      const st = await fs.promises.stat(p);
      if (st.size > 50 * 1024 * 1024) {
        return { ok: false, error: `File '${path.basename(p)}' is too large (${Math.round(st.size / (1024 * 1024))} MB > 50 MB limit).` };
      }
    } catch {}

    const ext = path.extname(p).toLowerCase();

    try {
      if (ext === ".pdf") {
        const dataBuffer = await fs.promises.readFile(p);
        let extractedText = "";
        let pageCount = 1;

        try {
          const pdfParse = safeRequire("pdf-parse");
          const res = await pdfParse(dataBuffer);
          extractedText = res.text || "";
          pageCount = res.numpages || 1;
        } catch (pdfErr: any) {
          // Fallback to dynamic class or scanned OCR if needed
        }

        const text = extractedText.trim();
        const truncated = text.length > maxCharacters;
        return {
          ok: text.length > 0,
          format: "pdf",
          pages: pageCount,
          text: truncated ? text.slice(0, maxCharacters) + "\n...[truncated]" : text
        };
      }

      if (ext === ".docx") {
        // Dynamic import / require of mammoth
        const mammothMod = await import("mammoth");
        const mammoth = (mammothMod as any).default || mammothMod;
        const result = await mammoth.extractRawText({ path: p });
        const text = result.value ? result.value.trim() : "";
        const truncated = text.length > maxCharacters;
        return {
          ok: true,
          format: "docx",
          text: truncated ? text.slice(0, maxCharacters) + "\n...[truncated]" : text
        };
      }

      const plainTextExts = new Set([
        ".txt", ".md", ".json", ".csv", ".log", ".html", ".htm", ".xml",
        ".yaml", ".yml", ".ini", ".conf", ".cfg", ".env",
        ".bat", ".cmd", ".ps1", ".psm1", ".sh",
        ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
        ".css", ".scss", ".sql", ".c", ".cpp", ".h", ".hpp", ".java", ".reg"
      ]);
      if (plainTextExts.has(ext)) {
        const data = await fs.promises.readFile(p, "utf-8");
        const truncated = data.length > maxCharacters;
        return {
          ok: true,
          format: ext.slice(1),
          text: truncated ? data.slice(0, maxCharacters) + "\n...[truncated]" : data
        };
      }

      if (ext === ".pptx") {
        const dataBuffer = await fs.promises.readFile(p);
        const { slideCount, text, hasText } = FileEngine.extractPptxText(dataBuffer);
        if (!hasText || !text) {
          return {
            ok: false,
            format: "pptx",
            pages: slideCount,
            error: `No readable text found inside PowerPoint file '${path.basename(p)}'.`
          };
        }
        const truncated = text.length > maxCharacters;
        return {
          ok: true,
          format: "pptx",
          pages: slideCount,
          text: truncated ? text.slice(0, maxCharacters) + "\n...[truncated]" : text
        };
      }

      return {
        ok: false,
        error: `Unsupported document format '${ext}'. Supported formats: .pdf, .docx, .pptx, .txt, .md, .csv, .json, .png, .jpg (for images use find_text_in_image or read_document).`
      };
    } catch (err: any) {
      return { ok: false, error: `Failed parsing document '${path.basename(p)}': ${err.message}` };
    }
  }

  /** Reads matching uncompressed/deflated entries from a ZIP buffer via its Central Directory. */
  private static readZipEntries(buf: Buffer, matchPath: (name: string) => boolean): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    const minOff = Math.max(0, buf.length - 65557);
    let eocd = -1;
    for (let i = buf.length - 22; i >= minOff; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return out;

    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    const cdEnd = Math.min(buf.length, cdOffset + cdSize);

    let ptr = cdOffset;
    while (ptr + 46 <= cdEnd && buf.readUInt32LE(ptr) === 0x02014b50) {
      const method = buf.readUInt16LE(ptr + 10);
      const compSize = buf.readUInt32LE(ptr + 20);
      const nameLen = buf.readUInt16LE(ptr + 28);
      const extraLen = buf.readUInt16LE(ptr + 30);
      const commentLen = buf.readUInt16LE(ptr + 32);
      const localOff = buf.readUInt32LE(ptr + 42);
      const entryName = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
      ptr += 46 + nameLen + extraLen + commentLen;

      if (!matchPath(entryName) || localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;

      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const dataEnd = Math.min(buf.length, dataStart + compSize);
      const slice = buf.subarray(dataStart, dataEnd);

      try {
        const raw = method === 0 ? slice : method === 8 ? zlib.inflateRawSync(slice) : null;
        if (raw) out.set(entryName, raw);
      } catch {}
    }
    return out;
  }

  /** Extracts slide text from a .pptx OOXML ZIP archive without external dependencies. */
  private static extractPptxText(buf: Buffer): { slideCount: number; text: string; hasText: boolean } {
    const entries = FileEngine.readZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
    const slides: Array<{ num: number; xml: string }> = [];
    for (const [name, raw] of entries.entries()) {
      const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      if (m) slides.push({ num: Number(m[1]), xml: raw.toString("utf8") });
    }
    slides.sort((a, b) => a.num - b.num);

    const decodeXml = (s: string) =>
      s
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

    const sections: string[] = [];
    let hasText = false;
    for (const slide of slides) {
      const paras: string[] = [];
      const pRe = /<a:p\b[\s\S]*?<\/a:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(slide.xml)) !== null) {
        const runs: string[] = [];
        const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(pm[0])) !== null) {
          runs.push(decodeXml(tm[1]));
        }
        const line = runs.join("").trim();
        if (line) paras.push(line);
      }
      if (paras.length > 0) hasText = true;
      sections.push(`--- Slide ${slide.num} ---\n${paras.length > 0 ? paras.join("\n") : "(no text on slide)"}`);
    }

    return { slideCount: slides.length, text: hasText ? sections.join("\n\n").trim() : "", hasText };
  }

  /** Extracts embedded slide images in slide order so image-based PPTX decks can be OCR'd. */
  public async extractPptxSlideImages(
    targetPath: string,
    outDir: string,
    maxSlides: number = 12
  ): Promise<Array<{ label: string; imagePath: string }>> {
    const p = this.resolvePath(targetPath);
    if (!fs.existsSync(p)) return [];
    const buf = await fs.promises.readFile(p);
    const entries = FileEngine.readZipEntries(
      buf,
      (n) => /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(n)
        || /^ppt\/media\/.+\.(png|jpe?g|bmp|webp|tiff?)$/i.test(n)
    );

    const mediaByLower = new Map<string, { name: string; data: Buffer }>();
    const relsBySlide: Array<{ num: number; xml: string }> = [];
    for (const [name, data] of entries.entries()) {
      const rm = name.match(/^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/i);
      if (rm) {
        relsBySlide.push({ num: Number(rm[1]), xml: data.toString("utf8") });
      } else {
        mediaByLower.set(name.toLowerCase(), { name, data });
      }
    }
    relsBySlide.sort((a, b) => a.num - b.num);

    await fs.promises.mkdir(outDir, { recursive: true });
    const ordered: Array<{ label: string; imagePath: string }> = [];
    const usedMedia = new Set<string>();

    for (const rel of relsBySlide) {
      if (ordered.length >= maxSlides) break;
      const targetMatches = rel.xml.matchAll(/Target=["']([^"']+)["']/gi);
      for (const tm of targetMatches) {
        const rawTarget = tm[1].replace(/\\/g, "/");
        const resolvedName = rawTarget.startsWith("../")
          ? `ppt/${rawTarget.slice(3)}`
          : rawTarget.startsWith("ppt/")
            ? rawTarget
            : `ppt/slides/${rawTarget}`;
        const hit = mediaByLower.get(resolvedName.toLowerCase());
        if (hit && !usedMedia.has(hit.name.toLowerCase())) {
          usedMedia.add(hit.name.toLowerCase());
          const ext = path.extname(hit.name) || ".jpg";
          const imgPath = path.join(outDir, `slide_${rel.num}${ext}`);
          await fs.promises.writeFile(imgPath, hit.data);
          ordered.push({ label: `Slide ${rel.num}`, imagePath: imgPath });
          break;
        }
      }
    }

    // Fallback if .rels didn't map slides directly: order ppt/media entries numerically.
    if (ordered.length === 0) {
      const remaining = [...mediaByLower.values()].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true })
      );
      for (let i = 0; i < Math.min(maxSlides, remaining.length); i++) {
        const item = remaining[i];
        const ext = path.extname(item.name) || ".jpg";
        const imgPath = path.join(outDir, `slide_${i + 1}${ext}`);
        await fs.promises.writeFile(imgPath, item.data);
        ordered.push({ label: `Slide ${i + 1}`, imagePath: imgPath });
      }
    }

    return ordered;
  }
}

