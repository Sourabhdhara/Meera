import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";
import { DATA_DIR } from "../server_paths";

export type BenMediaInspectorFn = (ctx: any, models: string[], mediaPath: string, prompt: string) => Promise<{ ok: boolean; analysis?: string; error?: string }>;
let mediaInspector: BenMediaInspectorFn | null = null;
export function setBenBrowserMediaInspector(fn: BenMediaInspectorFn): void { mediaInspector = fn; }

function findLocalBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH || "",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium"
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "169.254.169.254" || h === "metadata.google.internal" || h.startsWith("169.254.");
}

interface BrowserSessionEntry {
  sessionId: string;
  browser: Awaited<ReturnType<typeof puppeteer.launch>>;
  page: any;
  consoleErrors: string[];
  pageErrors: string[];
  requestFailures: string[];
  headless: boolean;
  lastUsedAt: number;
}

const browserSessions = new Map<string, BrowserSessionEntry>();
const BROWSER_SESSION_IDLE_MS = 10 * 60 * 1000;
let browserExitHookRegistered = false;

async function closeBrowserEntrySafely(entry: BrowserSessionEntry): Promise<void> {
  const proc = (() => {
    try { return entry.browser?.process?.(); } catch { return null; }
  })();
  try {
    await Promise.race([
      entry.browser.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 2500))
    ]);
  } catch {}
  if (proc?.pid) {
    killProcessTreeSync(proc.pid);
  }
}

export async function cleanupActiveBenResources(): Promise<{ closedBrowsers: number; stoppedProcesses: number }> {
  let closedBrowsers = 0;
  let stoppedProcesses = 0;

  const entries = Array.from(browserSessions.entries());
  browserSessions.clear();
  for (const [, entry] of entries) {
    closedBrowsers++;
    await closeBrowserEntrySafely(entry);
  }

  for (const entry of bgProcesses.values()) {
    if (entry.alive && entry.pid) {
      stoppedProcesses++;
      killProcessTreeSync(entry.pid);
      entry.alive = false;
    }
  }

  return { closedBrowsers, stoppedProcesses };
}

function registerBrowserExitHook() {
  if (browserExitHookRegistered) return;
  browserExitHookRegistered = true;
  process.once("exit", () => {
    for (const s of browserSessions.values()) {
      try {
        const pid = s.browser?.process?.()?.pid;
        if (pid) killProcessTreeSync(pid);
        else s.browser.close().catch(() => {});
      } catch {}
    }
    browserSessions.clear();
  });
}

function isBrowserSessionAlive(entry: BrowserSessionEntry): boolean {
  try {
    if (entry.browser && entry.browser.connected === false) return false;
    if (entry.page && typeof entry.page.isClosed === "function" && entry.page.isClosed()) return false;
    return true;
  } catch {
    return false;
  }
}

async function pruneIdleBrowserSessions() {
  const now = Date.now();
  for (const [id, entry] of browserSessions.entries()) {
    if (!isBrowserSessionAlive(entry) || now - entry.lastUsedAt > BROWSER_SESSION_IDLE_MS) {
      browserSessions.delete(id);
      await closeBrowserEntrySafely(entry);
    }
  }
}

function resolveBrowserTargetUrl(rawUrl: string, appRoot: string): { ok: true; url: string } | { ok: false; error: string } {
  let targetUrl = String(rawUrl || "").trim();
  if (!targetUrl) return { ok: false, error: "url (or local .html file path) is required." };
  if (!/^(https?|file):\/\//i.test(targetUrl)) {
    const absLocal = resolvePathAgainstRoot(targetUrl, appRoot);
    if (!fs.existsSync(absLocal)) {
      return { ok: false, error: `Local HTML file not found: ${absLocal}` };
    }
    targetUrl = pathToFileURL(absLocal).href;
  }
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { ok: false, error: `Invalid URL: ${targetUrl}` };
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    return { ok: false, error: `Unsupported protocol: ${parsed.protocol}` };
  }
  if (parsed.protocol !== "file:" && isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, error: "Blocked metadata host." };
  }
  return { ok: true, url: targetUrl };
}

async function inspectBrowserPageState(
  ctx: any,
  models: string[],
  page: any,
  logs: { consoleErrors: string[]; pageErrors: string[]; requestFailures: string[] },
  opts: {
    actionsJson?: string;
    question?: string;
    visualCheck?: boolean;
    viewportWidth?: number;
    viewportHeight?: number;
    navigateUrl?: string;
  }
): Promise<any> {
  const width = Math.min(Math.max(Number(opts.viewportWidth) || 1280, 320), 1920);
  const height = Math.min(Math.max(Number(opts.viewportHeight) || 800, 320), 1200);
  await page.setViewport({ width, height });

  if (opts.navigateUrl) {
    await page.goto(opts.navigateUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 450));
  }

  let parsedActions: Array<{ type: string; selector?: string; text?: string; ms?: number; script?: string }> = [];
  if (opts.actionsJson && opts.actionsJson.trim()) {
    try {
      const raw = JSON.parse(opts.actionsJson);
      if (Array.isArray(raw)) parsedActions = raw.slice(0, 20);
    } catch {
      return { ok: false, error: "Invalid JSON in actions_json." };
    }
  }

  const actionResults: Array<{ step: number; action: string; ok: boolean; detail?: string }> = [];
  for (let i = 0; i < parsedActions.length; i++) {
    const act = parsedActions[i];
    const actType = String(act?.type || "").toLowerCase();
    try {
      if (actType === "click" && act.selector) {
        await page.waitForSelector(act.selector, { timeout: 4000 });
        await page.click(act.selector);
        actionResults.push({ step: i + 1, action: `click(${act.selector})`, ok: true });
      } else if (actType === "type" && act.selector) {
        await page.waitForSelector(act.selector, { timeout: 4000 });
        await page.type(act.selector, String(act.text ?? ""));
        actionResults.push({ step: i + 1, action: `type(${act.selector})`, ok: true });
      } else if (actType === "wait") {
        const waitMs = Math.min(Math.max(Number(act.ms) || 300, 50), 5000);
        await new Promise((r) => setTimeout(r, waitMs));
        actionResults.push({ step: i + 1, action: `wait(${waitMs})`, ok: true });
      } else if (actType === "eval" && act.script) {
        const evalOut = await page.evaluate((code: string) => {
          // eslint-disable-next-line no-eval
          return (0, eval)(code);
        }, String(act.script));
        actionResults.push({ step: i + 1, action: "eval", ok: true, detail: JSON.stringify(evalOut ?? null).slice(0, 300) });
      } else {
        actionResults.push({ step: i + 1, action: actType || "unknown", ok: false, detail: "Unsupported action or missing selector." });
      }
      await new Promise((r) => setTimeout(r, 150));
    } catch (actErr: any) {
      actionResults.push({ step: i + 1, action: actType, ok: false, detail: String(actErr?.message || actErr).slice(0, 200) });
    }
  }

  const domSnapshot = await page.evaluate(() => {
    const docEl = document.documentElement;
    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2500);
    const buttons = Array.from(document.querySelectorAll("button, a, input, select, [role='button']"));
    let zeroSizeInteractive = 0;
    const interactiveSample = buttons.slice(0, 15).map((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (style.display !== "none" && style.visibility !== "hidden" && (rect.width === 0 || rect.height === 0)) {
        zeroSizeInteractive++;
      }
      return {
        tag: el.tagName.toLowerCase(),
        id: (el as HTMLElement).id || undefined,
        text: ((el as HTMLElement).innerText || (el as HTMLInputElement).value || "").trim().slice(0, 40)
      };
    });
    return {
      currentUrl: window.location.href,
      title: document.title || "",
      horizontalOverflow: docEl ? docEl.scrollWidth > window.innerWidth + 2 : false,
      interactiveCount: buttons.length,
      zeroSizeInteractive,
      interactiveSample,
      bodyText
    };
  });

  const shotsDir = path.join(DATA_DIR, "agent_screenshots");
  fs.mkdirSync(shotsDir, { recursive: true });
  try {
    const existing = fs.readdirSync(shotsDir)
      .filter((f) => f.endsWith(".png"))
      .map((f) => ({ f, m: fs.statSync(path.join(shotsDir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const old of existing.slice(24)) {
      fs.unlinkSync(path.join(shotsDir, old.f));
    }
  } catch {}
  const screenshotPath = path.join(shotsDir, `ui_${Date.now()}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: false });

  let visualAnalysis: string | undefined;
  if (opts.visualCheck !== false) {
    const visPrompt = opts.question?.trim() || "Inspect this rendered web UI screenshot carefully: report visual appearance, layout alignment, overlaps, cut-off controls, contrast/readability, and current UI state.";
    const visRes = mediaInspector ? await mediaInspector(ctx, models, screenshotPath, visPrompt) : { ok: false, error: "Media inspector not registered." };
    visualAnalysis = visRes.ok ? visRes.analysis : `Visual inspection error: ${visRes.error}`;
  }

  return {
    ok: true,
    url: domSnapshot.currentUrl,
    title: domSnapshot.title,
    console_errors: logs.consoleErrors.slice(-15),
    page_errors: logs.pageErrors.slice(-15),
    request_failures: logs.requestFailures.slice(-15),
    layout_check: {
      viewport: `${width}x${height}`,
      horizontal_overflow: domSnapshot.horizontalOverflow,
      interactive_count: domSnapshot.interactiveCount,
      zero_size_interactive: domSnapshot.zeroSizeInteractive
    },
    interactive_sample: domSnapshot.interactiveSample,
    action_results: actionResults,
    visible_text: domSnapshot.bodyText,
    screenshot_path: screenshotPath,
    ...(visualAnalysis ? { visual_analysis: visualAnalysis } : {})
  };
}

export async function inspectWebUiWithPuppeteer(
  ctx: any,
  models: string[],
  params: {
    action?: string;
    sessionId?: string;
    url?: string;
    appRoot: string;
    actionsJson?: string;
    question?: string;
    visualCheck?: boolean;
    headless?: boolean;
    useProfile?: boolean;
    viewportWidth?: number;
    viewportHeight?: number;
  }
): Promise<any> {
  registerBrowserExitHook();
  await pruneIdleBrowserSessions();

  const action = String(params.action || "one_shot").trim().toLowerCase();

  if (action === "list") {
    return {
      ok: true,
      sessions: Array.from(browserSessions.values()).map((s) => ({
        session_id: s.sessionId,
        headless: s.headless,
        url: s.page?.url?.() || "",
        last_used_at: new Date(s.lastUsedAt).toISOString()
      }))
    };
  }

  if (action === "close") {
    const sid = String(params.sessionId || "").trim();
    const entry = browserSessions.get(sid);
    if (!entry) return { ok: false, error: `Browser session '${sid}' not found.` };
    browserSessions.delete(sid);
    await closeBrowserEntrySafely(entry);
    return { ok: true, closed: true, session_id: sid };
  }

  if (action === "step") {
    const sid = String(params.sessionId || "").trim();
    const entry = browserSessions.get(sid);
    if (!entry) return { ok: false, error: `Browser session '${sid}' not found (it may have timed out or closed).` };
    if (!isBrowserSessionAlive(entry)) {
      browserSessions.delete(sid);
      await closeBrowserEntrySafely(entry);
      return { ok: false, error: `Browser session '${sid}' was closed or disconnected.` };
    }
    entry.lastUsedAt = Date.now();
    let navigateUrl: string | undefined;
    if (params.url && params.url.trim()) {
      const resolved = resolveBrowserTargetUrl(params.url, params.appRoot);
      if (!resolved.ok) return resolved;
      navigateUrl = resolved.url;
    }
    const report = await inspectBrowserPageState(ctx, models, entry.page, entry, {
      actionsJson: params.actionsJson,
      question: params.question,
      visualCheck: params.visualCheck,
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight,
      navigateUrl
    });
    return { ...report, session_id: sid, session_open: true };
  }

  const exe = findLocalBrowserExecutable();
  if (!exe) {
    return { ok: false, error: "No local Chrome/Edge executable found for Puppeteer." };
  }
  const resolved = resolveBrowserTargetUrl(String(params.url || ""), params.appRoot);
  if (!resolved.ok) return resolved;

  if (action === "open" && browserSessions.size >= 2) {
    return { ok: false, error: "Max 2 concurrent persistent browser sessions reached. Close an old session_id first." };
  }

  const launchOpts: any = {
    executablePath: exe,
    headless: params.headless !== false,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  };
  if (params.useProfile) {
    const profileDir = path.join(DATA_DIR, "agent_browser_profile");
    fs.mkdirSync(profileDir, { recursive: true });
    launchOpts.userDataDir = profileDir;
  }

  const browser = await puppeteer.launch(launchOpts);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const requestFailures: string[] = [];

  try {
    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300));
    });
    page.on("pageerror", (err: any) => {
      pageErrors.push(String(err?.message || err).slice(0, 300));
    });
    page.on("requestfailed", (req: any) => {
      requestFailures.push(`${req.url()} (${req.failure()?.errorText || "failed"})`.slice(0, 250));
    });

    const report = await inspectBrowserPageState(
      ctx,
      models,
      page,
      { consoleErrors, pageErrors, requestFailures },
      {
        actionsJson: params.actionsJson,
        question: params.question,
        visualCheck: params.visualCheck,
        viewportWidth: params.viewportWidth,
        viewportHeight: params.viewportHeight,
        navigateUrl: resolved.url
      }
    );

    if (action === "open") {
      const sessionId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      browserSessions.set(sessionId, {
        sessionId,
        browser,
        page,
        consoleErrors,
        pageErrors,
        requestFailures,
        headless: launchOpts.headless,
        lastUsedAt: Date.now()
      });
      return { ...report, session_id: sessionId, session_open: true };
    }

    await browser.close().catch(() => {});
    return report;
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

interface BgProcessEntry {
  procId: string;
  label: string;
  command: string;
  cwd: string;
  pid: number;
  alive: boolean;
  exitCode: number | null;
  startedAt: string;
  output: string;
  child: ReturnType<typeof spawn>;
}

const bgProcesses = new Map<string, BgProcessEntry>();
let bgExitHookRegistered = false;

function killProcessTreeSync(pid: number) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 4000 });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {}
}

function isDirectShellWriteToMeeraSource(commandOrScript: string, appRoot?: string, cwd?: string): boolean {
  const text = String(commandOrScript || "");
  if (appRoot && cwd && isPathInsideRoot(cwd, appRoot)) {
    return true;
  }
  if (!appRoot) return false;
  const escapedRoot = path.resolve(appRoot).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionsAppRoot = new RegExp(escapedRoot, "i").test(text);
  const inAppRootCwd = !cwd || isPathInsideRoot(cwd, appRoot);
  const hasMeeraSourceTarget = inAppRootCwd && /(?:>|Set-Content|Add-Content|Out-File)\s+['"]?(?:[^'"]*[\\/])?(server|renderer|electron|WhatsApp_MCP_New|dist|scripts)[\\/]/i.test(text);
  if (hasMeeraSourceTarget) return true;
  if (!mentionsAppRoot) return false;
  const hasMutatingOp = /(?:>|>>|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|-OutFile\b|\b(?:del|erase|rmdir|rd|rm|mv|cp|dotnet\s+new|npm\s+init|git\s+(?:checkout|reset|clean|restore))\b)/i.test(text);
  return hasMutatingOp;
}

export async function manageBackgroundProcess(
  params: {
    action: string;
    command?: string;
    cwd?: string;
    label?: string;
    proc_id?: string;
    input?: string;
    append_newline?: boolean;
    wait_ms?: number;
  },
  appRoot: string
): Promise<any> {
  if (!bgExitHookRegistered) {
    bgExitHookRegistered = true;
    process.once("exit", () => {
      for (const entry of bgProcesses.values()) {
        if (entry.alive && entry.pid) killProcessTreeSync(entry.pid);
      }
    });
  }

  const action = String(params.action || "list").trim().toLowerCase();
  if (action === "list") {
    return {
      ok: true,
      processes: Array.from(bgProcesses.values()).map((p) => ({
        proc_id: p.procId,
        label: p.label,
        pid: p.pid,
        alive: p.alive,
        exit_code: p.exitCode,
        started_at: p.startedAt,
        cwd: p.cwd
      }))
    };
  }

  if (action === "logs" || action === "status") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    return {
      ok: true,
      proc_id: entry.procId,
      label: entry.label,
      pid: entry.pid,
      alive: entry.alive,
      exit_code: entry.exitCode,
      cwd: entry.cwd,
      output_tail: entry.output.slice(-4000)
    };
  }

  if (action === "send_input") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    if (!entry.alive || !entry.child.stdin || entry.child.stdin.destroyed || !entry.child.stdin.writable) {
      return { ok: false, error: `Background process '${entry.procId}' is not accepting stdin input (alive=${entry.alive}).` };
    }
    const rawInput = String(params.input ?? "");
    const payload = params.append_newline === false ? rawInput : `${rawInput}\n`;
    try {
      entry.child.stdin.write(payload);
    } catch (stdinErr: any) {
      return { ok: false, error: `Failed writing to stdin (${entry.procId}): ${stdinErr?.message || stdinErr}` };
    }
    const waitMs = Math.min(Math.max(Number(params.wait_ms) || 800, 150), 5000);
    await new Promise((r) => setTimeout(r, waitMs));
    return {
      ok: true,
      sent: true,
      proc_id: entry.procId,
      alive: entry.alive,
      exit_code: entry.exitCode,
      output_tail: entry.output.slice(-4000)
    };
  }

  if (action === "stop") {
    const entry = bgProcesses.get(String(params.proc_id || "").trim());
    if (!entry) return { ok: false, error: `Background process '${params.proc_id}' not found.` };
    if (entry.alive && entry.pid) {
      if (process.platform === "win32") {
        await runCommandChecked("taskkill", ["/PID", String(entry.pid), "/T", "/F"], appRoot, 5000);
      } else {
        try { entry.child.kill("SIGTERM"); } catch {}
      }
      entry.alive = false;
    }
    return {
      ok: true,
      stopped: true,
      proc_id: entry.procId,
      pid: entry.pid,
      output_tail: entry.output.slice(-2000)
    };
  }

  if (action === "start") {
    const cmdText = String(params.command || "").trim();
    if (!cmdText) return { ok: false, error: "command is required for action='start'." };
    const defaultSafeCwd = getExternalSafeWorkspaceRoot();
    fs.mkdirSync(defaultSafeCwd, { recursive: true });
    const workDir = params.cwd ? resolvePathAgainstRoot(params.cwd, defaultSafeCwd) : defaultSafeCwd;
    if (isDirectShellWriteToMeeraSource(cmdText, appRoot, workDir)) {
      return { ok: false, blocked: true, error: "Direct shell writes into MEERA source directories are blocked; use propose_meera_update instead." };
    }
    const activeCount = Array.from(bgProcesses.values()).filter((p) => p.alive).length;
    if (activeCount >= 6) {
      return { ok: false, error: "Max 6 concurrent background processes reached. Stop an unused process first." };
    }
    if (bgProcesses.size >= 12) {
      for (const [k, v] of bgProcesses.entries()) {
        if (!v.alive) {
          bgProcesses.delete(k);
          break;
        }
      }
    }

    if (!fs.existsSync(workDir)) {
      return { ok: false, error: `Working directory does not exist: ${workDir}` };
    }
    const procId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.VSCODE_DEV;
    const child = spawn(cmdText, [], { cwd: workDir, shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: childEnv });

    const entry: BgProcessEntry = {
      procId,
      label: String(params.label || cmdText.slice(0, 48)).trim(),
      command: cmdText,
      cwd: workDir,
      pid: child.pid || 0,
      alive: Boolean(child.pid),
      exitCode: null,
      startedAt: new Date().toISOString(),
      output: "",
      child
    };
    const appendChunk = (chunk: any) => {
      entry.output += String(chunk || "");
      if (entry.output.length > 12000) entry.output = entry.output.slice(-10000);
    };
    child.stdin?.on("error", (err) => {
      appendChunk(`\n[stdin error] ${err?.message || err}`);
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.on("exit", (code) => {
      entry.alive = false;
      entry.exitCode = code;
    });
    child.on("error", (err) => {
      entry.alive = false;
      appendChunk(`\n[spawn error] ${err?.message || err}`);
    });
    bgProcesses.set(procId, entry);

    const waitMs = Math.min(Math.max(Number(params.wait_ms) || 1500, 300), 5000);
    await new Promise((r) => setTimeout(r, waitMs));
    return {
      ok: true,
      proc_id: entry.procId,
      label: entry.label,
      pid: entry.pid,
      alive: entry.alive,
      exit_code: entry.exitCode,
      cwd: entry.cwd,
      output_tail: entry.output.slice(-3000)
    };
  }

  return { ok: false, error: `Unknown action '${action}'. Use start, list, logs, status, or stop.` };
}
