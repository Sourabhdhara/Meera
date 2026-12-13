import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GoogleGenAI, Type } from "@google/genai";
import { executeDesktopTool, getDesktopToolSchemas } from "./desktop/index";
import {
  AgentProposalRecord,
  dbGetAgentProposal,
  dbGetRecentAgentLearnings,
  dbInsertAgentLearning,
  dbListAgentProposals,
  dbSearchAgentLearnings,
  dbUpsertAgentProposal
} from "./server_db";
import { DATA_DIR } from "./server_paths";

const execFileAsync = promisify(execFile);

const SLOT3_MODELS_DEEP = [
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite"
];

const SLOT3_MODELS_FAST = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash"
];

const SLOT3_DESKTOP_TOOLS = new Set([
  "search_codebase",
  "read_file",
  "edit_file",
  "write_file",
  "append_to_file",
  "list_folder",
  "search_files",
  "recycle_file",
  "read_document",
  "execute_command",
  "execute_powershell_script",
  "trace_git_changes",
  "inspect_runtime_logs",
  "save_automation_script",
  "run_automation_script",
  "search_web_headless",
  "open_web_url",
  "list_running_applications",
  "get_process_details",
  "get_system_status",
  "get_network_status",
  "find_installed_application"
]);

const PC_CLI_CANDIDATES = [
  "git", "node", "npm", "python", "pip", "curl", "certutil",
  "strings", "objdump", "readelf", "gh", "rg", "sg", "ast-grep", "semgrep",
  "r2", "radare2", "jadx", "ghidraRun", "nmap", "tshark",
  "trivy", "gitleaks", "ffmpeg", "docker", "winget", "code"
];

function isPrivateOrLoopbackHost(hostname: string): boolean {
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

const PROTECTED_MEERA_ROOT_ITEMS = new Set([
  "server",
  "renderer",
  "electron",
  "whatsapp_mcp_new",
  "scripts",
  "dist",
  "package.json",
  "package-lock.json",
  "tsconfig.json"
]);

export interface Slot3StagedEdit {
  action: "edit" | "write";
  path: string;
  target?: string;
  replacement?: string;
  content?: string;
}

export interface Slot3JobRecord {
  jobId: string;
  goal: string;
  mode: "deep" | "fast";
  status: "running" | "completed" | "awaiting_approval" | "failed";
  startedAt: string;
  finishedAt?: string;
  steps: string[];
  summary?: string;
  proposalId?: string;
  error?: string;
}

const slot3Jobs: Slot3JobRecord[] = [];
let slot3Queue: Promise<void> = Promise.resolve();

function resolvePathAgainstRoot(rawPath: string, appRoot: string): string {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (clean === "~" || clean.startsWith("~/") || clean.startsWith("~\\")) {
    return path.resolve(path.join(os.homedir(), clean.slice(1)));
  }
  if (/^%([^%]+)%(.*)$/.test(clean)) {
    const m = clean.match(/^%([^%]+)%(.*)$/);
    if (m) return path.resolve(path.join(process.env[m[1]] || "", m[2]));
  }
  return path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(appRoot, clean);
}

export function isProtectedMeeraSourcePath(rawPath: string, appRoot: string): boolean {
  const absTarget = resolvePathAgainstRoot(rawPath, appRoot);
  const absRoot = path.resolve(appRoot);
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]/)[0]?.toLowerCase() || "";
  return PROTECTED_MEERA_ROOT_ITEMS.has(firstSegment);
}

function validateStagedEdits(
  edits: Slot3StagedEdit[],
  appRoot: string
): { ok: true; normalized: Slot3StagedEdit[] } | { ok: false; error: string } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: "edits array must contain at least one edit or write operation." };
  }
  const normalized: Slot3StagedEdit[] = [];
  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    const action = item?.action === "write" ? "write" : "edit";
    const rawPath = String(item?.path || "").trim();
    if (!rawPath) return { ok: false, error: `edits[${i}].path is required.` };
    const absPath = resolvePathAgainstRoot(rawPath, appRoot);
    const rel = path.relative(path.resolve(appRoot), absPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: `edits[${i}].path ('${rawPath}') must stay inside MEERA project root.` };
    }
    if (action === "edit") {
      const target = String(item?.target ?? "");
      const replacement = String(item?.replacement ?? "");
      if (!target) return { ok: false, error: `edits[${i}].target is required for action='edit'.` };
      if (!fs.existsSync(absPath)) return { ok: false, error: `edits[${i}]: file not found '${rel}'.` };
      const current = fs.readFileSync(absPath, "utf-8");
      if (!current.includes(target)) {
        return { ok: false, error: `edits[${i}]: exact target snippet not found in '${rel}'. Read the exact lines first.` };
      }
      normalized.push({ action: "edit", path: rel.replace(/\\/g, "/"), target, replacement });
    } else {
      if (typeof item?.content !== "string") {
        return { ok: false, error: `edits[${i}].content string is required for action='write'.` };
      }
      normalized.push({ action: "write", path: rel.replace(/\\/g, "/"), content: item.content });
    }
  }
  return { ok: true, normalized };
}

function compactSchemaNode(node: any): any {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(compactSchemaNode);
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = k === "description" && typeof v === "string" && v.length > 180 ? `${v.slice(0, 177)}...` : compactSchemaNode(v);
  }
  return out;
}

function buildSlot3ToolDeclarations() {
  const desktopDecls = getDesktopToolSchemas()
    .filter((t: any) => SLOT3_DESKTOP_TOOLS.has(t.name))
    .map((tool: any) => ({
      name: tool.name,
      description: String(tool.description || "").slice(0, 200),
      parameters: compactSchemaNode(tool.parameters || { type: Type.OBJECT, properties: {} })
    }));

  const customDecls = [
    {
      name: "discover_pc_tools",
      description: "Dynamically discovers developer, reverse-engineering, binary-analysis, and security CLI tools currently installed on the user's PC (e.g. git, python, node, strings, objdump, jadx, radare2, semgrep, rg, ast-grep, nmap, trivy).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          extra_query: { type: Type.STRING, description: "Optional extra command name or software keyword to check." }
        }
      }
    },
    {
      name: "fetch_web_page",
      description: "Headlessly fetches and reads a public webpage, GitHub raw file, README, or API documentation URL as plain text without opening a browser.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          url: { type: Type.STRING, description: "Public http/https URL to fetch." },
          max_chars: { type: Type.INTEGER, description: "Max characters to return (default 10000, max 20000)." }
        },
        required: ["url"]
      }
    },
    {
      name: "invoke_mcp_tool",
      description: "Discover and execute connected MCP server tools (e.g. GitHub mcp_github_*, Google Docs/Drive mcp_google_docs_*, YouTube). Pass 'query' to find tools, or 'tool_name' + 'arguments_json' to execute.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: "Keyword to search MCP tool names/descriptions (e.g. 'github', 'repo', 'search')." },
          tool_name: { type: Type.STRING, description: "Exact MCP tool name to run." },
          arguments_json: { type: Type.STRING, description: "JSON object string of arguments for tool_name." }
        }
      }
    },
    {
      name: "recall_learnings",
      description: "Search SQLite self-learning journal for past bugs solved, root causes, git lessons, and verified command patterns.",
      parameters: {
        type: Type.OBJECT,
        properties: { query: { type: Type.STRING, description: "Topic, file, error keyword, or feature." } },
        required: ["query"]
      }
    },
    {
      name: "save_learning",
      description: "Save a newly discovered bug fix, git lesson, or verified engineering pattern so future tasks learn from it.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          topic: { type: Type.STRING, description: "Short topic title." },
          problem: { type: Type.STRING, description: "What went wrong or needed exploration." },
          root_cause: { type: Type.STRING, description: "Exact verified root cause." },
          solution_pattern: { type: Type.STRING, description: "Exact solution or rule learned." },
          verified_cmd: { type: Type.STRING, description: "Command used to verify." },
          files_touched: { type: Type.STRING, description: "Comma-separated file paths." }
        },
        required: ["topic", "problem", "root_cause", "solution_pattern"]
      }
    },
    {
      name: "propose_meera_update",
      description: "Stage a verified code change proposal for MEERA's own codebase (server/, renderer/, WhatsApp_MCP_New/) so Sourabh can approve before applying. Validates all edits exist verbatim on disk first.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: "Short imperative title for the MEERA update." },
          why: { type: Type.STRING, description: "Exact root cause or feature reason." },
          plan: { type: Type.STRING, description: "Concise step-by-step summary of changes." },
          edits_json: {
            type: Type.STRING,
            description: "JSON array of objects: [{\"action\":\"edit\",\"path\":\"server/foo.ts\",\"target\":\"exact text\",\"replacement\":\"new text\"}] or action='write' with 'content'."
          }
        },
        required: ["title", "why", "plan", "edits_json"]
      }
    }
  ];

  return [...desktopDecls, ...customDecls];
}

async function generateSlot3StepWithFallback(
  ai: GoogleGenAI,
  models: string[],
  contents: any[],
  systemInstruction: string,
  tools: any[]
): Promise<{ res: any; modelUsed: string }> {
  let lastErr: any = null;
  for (const model of models) {
    try {
      const res = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: tools }]
        }
      });
      return { res, modelUsed: model };
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || err);
      console.warn(`[Slot3 Engineer] Model ${model} failed (${msg.slice(0, 140)}); trying fallback...`);
    }
  }
  throw lastErr || new Error("All Slot 3 Gemini models failed.");
}

async function runCommandChecked(cmd: string, args: string[], cwd: string, timeoutMs = 90000): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, out: `${stdout || ""}\n${stderr || ""}`.trim() };
  } catch (err: any) {
    const out = `${err?.stdout || ""}\n${err?.stderr || ""}\n${err?.message || err}`.trim();
    return { ok: false, out };
  }
}

export async function approveAndApplyMeeraProposal(
  proposalId: string,
  appRoot: string
): Promise<{ ok: boolean; proposal?: AgentProposalRecord; commitHash?: string; rolledBack?: boolean; error?: string }> {
  const proposal = await dbGetAgentProposal(proposalId);
  if (!proposal) return { ok: false, error: `Proposal '${proposalId}' not found.` };
  if (proposal.status !== "pending_approval") {
    return { ok: false, error: `Proposal '${proposalId}' is already '${proposal.status}'.` };
  }

  let edits: Slot3StagedEdit[] = [];
  try {
    edits = JSON.parse(proposal.edits_json);
  } catch {
    return { ok: false, error: "Invalid stored edits_json on proposal." };
  }

  const checked = validateStagedEdits(edits, appRoot);
  if (!checked.ok) {
    proposal.status = "failed";
    proposal.error = checked.error;
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);
    return { ok: false, error: checked.error };
  }

  const backupDir = path.join(DATA_DIR, "agent_backups", proposal.id);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupEntries: Array<{ absPath: string; relPath: string; existed: boolean; backupFile?: string }> = [];
  const seenFiles = new Set<string>();

  for (const item of checked.normalized) {
    const absPath = resolvePathAgainstRoot(item.path, appRoot);
    if (seenFiles.has(absPath)) continue;
    seenFiles.add(absPath);
    const existed = fs.existsSync(absPath);
    let backupFile: string | undefined;
    if (existed) {
      backupFile = path.join(backupDir, `${backupEntries.length}_${path.basename(absPath)}.bak`);
      fs.copyFileSync(absPath, backupFile);
    }
    backupEntries.push({ absPath, relPath: item.path, existed, backupFile });
  }

  const rollback = () => {
    for (const entry of backupEntries) {
      try {
        if (entry.existed && entry.backupFile && fs.existsSync(entry.backupFile)) {
          fs.copyFileSync(entry.backupFile, entry.absPath);
        } else if (!entry.existed && fs.existsSync(entry.absPath)) {
          fs.unlinkSync(entry.absPath);
        }
      } catch {}
    }
  };

  try {
    for (const item of checked.normalized) {
      const absPath = resolvePathAgainstRoot(item.path, appRoot);
      if (item.action === "edit") {
        const current = fs.readFileSync(absPath, "utf-8");
        if (!current.includes(item.target!)) {
          throw new Error(`Target snippet drifted before apply in '${item.path}'.`);
        }
        fs.writeFileSync(absPath, current.replace(item.target!, item.replacement!), "utf-8");
      } else {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, item.content!, "utf-8");
      }
    }

    // Syntax check touched JS/MJS/CJS files before build
    for (const entry of backupEntries) {
      if (/\.(js|mjs|cjs)$/i.test(entry.absPath)) {
        const syn = await runCommandChecked(process.execPath, ["--check", entry.absPath], appRoot, 20000);
        if (!syn.ok) {
          throw new Error(`Syntax check failed for ${entry.relPath}: ${syn.out}`);
        }
      }
    }

    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const buildRes = await runCommandChecked(npmCmd, ["run", "build"], appRoot, 90000);
    if (!buildRes.ok) {
      throw new Error(`npm run build failed: ${buildRes.out.slice(-800)}`);
    }

    // Scoped Git Commit containing ONLY files touched by this proposal
    const relPaths = backupEntries.map((e) => e.relPath);
    let commitHash = "";
    const addRes = await runCommandChecked("git", ["add", "--", ...relPaths], appRoot, 20000);
    if (addRes.ok) {
      const commitMsg = [
        `fix(slot3): ${proposal.title.slice(0, 72)}`,
        "",
        `Why: ${proposal.why}`,
        `Plan: ${proposal.plan}`,
        `Proposal-ID: ${proposal.id}`,
        `Job-ID: ${proposal.job_id}`
      ].join("\n");
      const commitRes = await runCommandChecked("git", ["commit", "-m", commitMsg, "--", ...relPaths], appRoot, 20000);
      if (commitRes.ok) {
        const rev = await runCommandChecked("git", ["rev-parse", "--short", "HEAD"], appRoot, 10000);
        if (rev.ok) commitHash = rev.out.trim();
      }
    }

    proposal.status = "applied";
    proposal.commit_hash = commitHash;
    proposal.verify_summary = `Syntax + npm run build passed (${relPaths.length} file(s))`;
    proposal.error = "";
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);

    await dbInsertAgentLearning({
      topic: proposal.title,
      problem: proposal.why,
      root_cause: proposal.why,
      solution_pattern: proposal.plan,
      verified_cmd: "npm run build",
      files_touched: relPaths.join(", "),
      commit_hash: commitHash
    });

    return { ok: true, proposal, commitHash };
  } catch (applyErr: any) {
    rollback();
    const errMsg = String(applyErr?.message || applyErr);
    proposal.status = "failed";
    proposal.error = errMsg.slice(0, 800);
    proposal.updated_at = new Date().toISOString();
    await dbUpsertAgentProposal(proposal);
    return { ok: false, rolledBack: true, proposal, error: errMsg };
  }
}

export async function rejectMeeraProposal(proposalId: string): Promise<{ ok: boolean; proposal?: AgentProposalRecord; error?: string }> {
  const proposal = await dbGetAgentProposal(proposalId);
  if (!proposal) return { ok: false, error: `Proposal '${proposalId}' not found.` };
  proposal.status = "rejected";
  proposal.updated_at = new Date().toISOString();
  await dbUpsertAgentProposal(proposal);
  return { ok: true, proposal };
}

export function listSlot3Jobs(limit = 15): Slot3JobRecord[] {
  return slot3Jobs.slice(-limit).reverse();
}

export function getSlot3Job(jobId: string): Slot3JobRecord | undefined {
  return slot3Jobs.find((j) => j.jobId === jobId);
}

export function enqueueSlot3EngineerJob(params: {
  goal: string;
  mode?: "deep" | "fast";
  targetDir?: string;
  apiKey: string;
  appRoot: string;
  getMcpTools?: () => any[];
  callMcpTool?: (name: string, args: Record<string, any>) => Promise<any>;
  logTrace: (event: string, data?: Record<string, any>) => void;
  logError: (msg: string) => void;
  onFinished: (job: Slot3JobRecord) => void;
}): Slot3JobRecord {
  const job: Slot3JobRecord = {
    jobId: `s3_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    goal: String(params.goal || "").trim(),
    mode: params.mode === "fast" ? "fast" : "deep",
    status: "running",
    startedAt: new Date().toISOString(),
    steps: []
  };
  slot3Jobs.push(job);
  if (slot3Jobs.length > 25) slot3Jobs.shift();

  slot3Queue = slot3Queue
    .then(() => runSlot3JobInternal(job, params))
    .catch((err: any) => {
      job.status = "failed";
      job.error = err?.message || String(err);
      job.finishedAt = new Date().toISOString();
      params.logError(`SLOT3 job failed (${job.jobId}): ${job.error}`);
      params.onFinished(job);
    });

  return job;
}

async function runSlot3JobInternal(
  job: Slot3JobRecord,
  params: {
    goal: string;
    mode?: "deep" | "fast";
    targetDir?: string;
    apiKey: string;
    appRoot: string;
    getMcpTools?: () => any[];
    callMcpTool?: (name: string, args: Record<string, any>) => Promise<any>;
    logTrace: (event: string, data?: Record<string, any>) => void;
    logError: (msg: string) => void;
    onFinished: (job: Slot3JobRecord) => void;
  }
): Promise<void> {
  params.logTrace("SLOT3_JOB_STARTED", { jobId: job.jobId, mode: job.mode, goal: job.goal.slice(0, 120) });
  const priorLearnings = await dbSearchAgentLearnings(job.goal, 5).catch(() => []);
  const recentLearnings = priorLearnings.length > 0 ? priorLearnings : await dbGetRecentAgentLearnings(4).catch(() => []);
  const learningsBlock = recentLearnings.length > 0
    ? recentLearnings
        .map((l) => `- [${l.topic}] Problem: ${l.problem} | RootCause: ${l.root_cause} | Solution: ${l.solution_pattern}${l.commit_hash ? ` (git:${l.commit_hash})` : ""}`)
        .join("\n")
    : "(No prior learnings recorded yet.)";

  const workingDir = params.targetDir ? resolvePathAgainstRoot(params.targetDir, params.appRoot) : params.appRoot;
  const systemInstruction = [
    "You are MEERA's Slot 3 Autonomous Engineering, Forensics & Self-Learning Agent (on-demand only).",
    `MEERA Project Root: ${params.appRoot}`,
    `Default Working Directory: ${workingDir}`,
    `MEERA Data/Logs Dir: ${DATA_DIR}`,
    "",
    "CORE WORKFLOW RULES (EFFICIENT & ACCURATE):",
    "1. LOCATE BEFORE READING: Use search_codebase / list_folder / search_files / trace_git_changes FIRST. Read files in tight line ranges (start_line, end_line <= 150 lines) instead of dumping whole files.",
    "2. BATCH TOOL CALLS: Call multiple read/search tools together in one turn when independent to conserve quota.",
    "3. GIT & FILE FORENSICS: Use trace_git_changes or execute_command (`git log --stat`, `git log --diff-filter=D --summary`, PowerShell Recycle Bin inspect) to trace why code changed or when files were deleted.",
    "4. EXTERNAL PROJECTS / SCRIPTS vs MEERA SOURCE CODE:",
    "   - External projects/folders (e.g. Desktop/new project, standalone scripts): write_file, edit_file, npm install/build/test directly, and ALWAYS run a verification command before claiming done.",
    "   - MEERA's OWN source code (server/, renderer/, WhatsApp_MCP_New/, electron/, package.json): NEVER directly edit or overwrite! Read-only inspect, verify exact target snippets, then call `propose_meera_update(title, why, plan, edits_json)` so Sourabh can approve cleanly.",
    "5. OPEN-SOURCE RESEARCH & RE / DEFENSIVE SECURITY: Use search_web_headless + fetch_web_page + invoke_mcp_tool(query='github') to explore open-source repos, clone/inspect codebases locally, and use discover_pc_tools to check installed CLI binaries (git, python, node, strings, objdump, jadx, radare2, semgrep, etc.) for defensive auditing, local binary/APK analysis, and authorized diagnostics.",
    "6. SELF-LEARNING: Check prior learnings below first; after solving a non-trivial bug, finding a deleted file pattern, or verifying a new workflow, call `save_learning(...)` once.",
    "7. STRICT HONESTY: State ONLY file paths, symbols, git commits, and command outputs directly observed in tool outputs.",
    "",
    "PRIOR AGENT LEARNINGS:",
    learningsBlock
  ].join("\n");

  const ai = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } }
  });
  const models = job.mode === "fast" ? SLOT3_MODELS_FAST : SLOT3_MODELS_DEEP;
  const tools = buildSlot3ToolDeclarations();
  const contents: any[] = [{ role: "user", parts: [{ text: job.goal }] }];
  const MAX_ROUNDS = 14;

  let finalReply = "";
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { res, modelUsed } = await generateSlot3StepWithFallback(ai, models, contents, systemInstruction, tools);
    const candidateContent = res?.candidates?.[0]?.content;
    if (candidateContent) contents.push(candidateContent);

    const fnCalls = Array.isArray(res?.functionCalls) && res.functionCalls.length > 0
      ? res.functionCalls
      : (candidateContent?.parts || []).filter((p: any) => p?.functionCall).map((p: any) => p.functionCall);

    if (!fnCalls || fnCalls.length === 0) {
      finalReply = String(res?.text || "").trim() || `Slot 3 completed task using ${modelUsed}.`;
      break;
    }

    const toolResponseParts: any[] = [];
    for (const fc of fnCalls) {
      const tName = String(fc?.name || "");
      const tArgs: Record<string, any> = (fc?.args && typeof fc.args === "object") ? fc.args : {};
      job.steps.push(`${tName}(${JSON.stringify(tArgs).slice(0, 120)})`);
      let output: any;

      try {
        if (tName === "discover_pc_tools") {
          const discovered = await discoverInstalledPcTools();
          let extraCheck: any = undefined;
          const extra = String(tArgs.extra_query || "").trim();
          if (extra && /^[a-z0-9_.\-]+$/i.test(extra)) {
            const cmdRes = await runCommandChecked(process.platform === "win32" ? "where.exe" : "which", [extra], params.appRoot, 2500);
            extraCheck = { query: extra, found: cmdRes.ok, path: cmdRes.ok ? cmdRes.out.split(/\r?\n/)[0] : "" };
          }
          output = {
            ok: true,
            installed: discovered.installed,
            not_installed: discovered.missing,
            ...(extraCheck ? { extra_check: extraCheck } : {})
          };
        } else if (tName === "fetch_web_page") {
          output = await fetchPublicWebPage(String(tArgs.url || ""), Number(tArgs.max_chars || 10000));
        } else if (tName === "invoke_mcp_tool") {
          const allMcp = (params.getMcpTools ? params.getMcpTools() : []).filter(
            (t: any) => !String(t?.name || "").startsWith("mcp_whatsapp_")
          );
          const q = String(tArgs.query || "").trim().toLowerCase();
          const targetTool = String(tArgs.tool_name || "").trim();
          if (!targetTool) {
            const matches = allMcp
              .filter((t: any) => !q || String(t.name || "").toLowerCase().includes(q) || String(t.description || "").toLowerCase().includes(q))
              .slice(0, 12)
              .map((t: any) => ({ name: t.name, description: String(t.description || "").slice(0, 160), schema: compactSchemaNode(t.inputSchema) }));
            output = { ok: true, total_available: allMcp.length, matches };
          } else if (targetTool.startsWith("mcp_whatsapp_") || targetTool.startsWith("telegram_")) {
            output = { ok: false, error: "WhatsApp/Telegram messaging tools are handled by Brain 1/2, not Brain 3." };
          } else if (!params.callMcpTool) {
            output = { ok: false, error: "MCP execution bridge is unavailable in this context." };
          } else {
            let parsedArgs: Record<string, any> = {};
            if (typeof tArgs.arguments_json === "string" && tArgs.arguments_json.trim()) {
              parsedArgs = JSON.parse(tArgs.arguments_json);
            }
            const resMcp = await params.callMcpTool(targetTool, parsedArgs);
            output = resMcp?.enriched ?? resMcp;
          }
        } else if (tName === "recall_learnings") {
          const items = await dbSearchAgentLearnings(String(tArgs.query || ""), 8);
          output = { ok: true, learnings: items };
        } else if (tName === "save_learning") {
          const saved = await dbInsertAgentLearning({
            topic: String(tArgs.topic || "general"),
            problem: String(tArgs.problem || ""),
            root_cause: String(tArgs.root_cause || ""),
            solution_pattern: String(tArgs.solution_pattern || ""),
            verified_cmd: String(tArgs.verified_cmd || ""),
            files_touched: String(tArgs.files_touched || "")
          });
          output = { ok: true, id: saved.id };
        } else if (tName === "propose_meera_update") {
          let parsedEdits: Slot3StagedEdit[];
          try {
            parsedEdits = typeof tArgs.edits_json === "string" ? JSON.parse(tArgs.edits_json) : tArgs.edits_json;
          } catch {
            output = { ok: false, error: "Invalid JSON in edits_json." };
            toolResponseParts.push({ functionResponse: { name: tName, response: { output } } });
            continue;
          }
          const validation = validateStagedEdits(parsedEdits, params.appRoot);
          if (!validation.ok) {
            output = { ok: false, error: validation.error };
          } else {
            const now = new Date().toISOString();
            const proposal: AgentProposalRecord = {
              id: `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              job_id: job.jobId,
              title: String(tArgs.title || "MEERA Update").slice(0, 140),
              why: String(tArgs.why || "").slice(0, 800),
              plan: String(tArgs.plan || "").slice(0, 1000),
              edits_json: JSON.stringify(validation.normalized),
              status: "pending_approval",
              created_at: now,
              updated_at: now
            };
            await dbUpsertAgentProposal(proposal);
            job.proposalId = proposal.id;
            job.status = "awaiting_approval";
            params.logTrace("SLOT3_PROPOSAL_CREATED", { jobId: job.jobId, proposalId: proposal.id, title: proposal.title });
            output = {
              ok: true,
              proposal_id: proposal.id,
              status: "pending_approval",
              files: validation.normalized.map((e) => e.path),
              note: "Staged for user confirmation. Ask Sourabh before applying."
            };
          }
        } else if (SLOT3_DESKTOP_TOOLS.has(tName)) {
          if ((tName === "write_file" || tName === "edit_file" || tName === "append_to_file" || tName === "recycle_file") && isProtectedMeeraSourcePath(String(tArgs.path || ""), params.appRoot)) {
            output = {
              ok: false,
              blocked: true,
              error: `Direct modification to MEERA source file '${tArgs.path}' is blocked. Call propose_meera_update(title, why, plan, edits_json) to stage it for Sourabh's confirmation.`
            };
          } else if (
            (tName === "execute_command" || tName === "execute_powershell_script") &&
            /(?:>|Set-Content|Add-Content|Out-File)\s+['"]?[^'"]*\\(server|renderer|electron|WhatsApp_MCP_New)\\/i.test(String(tArgs.command || tArgs.script || ""))
          ) {
            output = {
              ok: false,
              blocked: true,
              error: "Direct shell writes into MEERA source directories are blocked; use propose_meera_update instead."
            };
          } else {
            output = await executeDesktopTool(tName, tArgs);
          }
        } else {
          output = { ok: false, error: `Tool '${tName}' is not available in Slot 3 Engineer.` };
        }
      } catch (toolErr: any) {
        output = { ok: false, error: toolErr?.message || String(toolErr) };
      }

      toolResponseParts.push({
        functionResponse: {
          name: tName,
          response: { output }
        }
      });
    }

    contents.push({ role: "user", parts: toolResponseParts });
  }

  if (!finalReply) {
    finalReply = job.proposalId
      ? `Slot 3 staged MEERA update proposal ${job.proposalId} and is awaiting Sourabh's approval.`
      : "Slot 3 reached step limit before producing a final summary.";
  }

  if (job.status === "running") {
    job.status = job.proposalId ? "awaiting_approval" : "completed";
  }
  job.summary = finalReply.slice(0, 1500);
  job.finishedAt = new Date().toISOString();
  params.logTrace("SLOT3_JOB_FINISHED", { jobId: job.jobId, status: job.status, proposalId: job.proposalId, steps: job.steps.length });
  params.onFinished(job);
}
