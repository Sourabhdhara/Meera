import * as fs from "fs";
import * as path from "path";
import { DATA_DIR } from "../server_paths";
import { redactSecrets } from "../safety";

// ---------------------------------------------------------------------------
// MEERA V2 — Logging (Feature 7).
// Appends timestamped lines to logs/{commands,startup,errors,live_trace}.log.
// Never throws; logging failures are swallowed so they can't break the app.
// ---------------------------------------------------------------------------
export const LOGS_DIR = path.join(DATA_DIR, "logs");
try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* already exists */ }

export function appendLog(fileName: string, message: string): void {
  try {
    const safeMsg = redactSecrets(String(message ?? ""));
    const line = `[${new Date().toISOString()}] ${safeMsg}\n`;
    fs.appendFile(path.join(LOGS_DIR, fileName), line, () => { });
  } catch {
    /* logging is best-effort */
  }
}

export const logCommand = (m: string) => appendLog("commands.log", m);
export const logStartup = (m: string) => appendLog("startup.log", m);
export const logError = (m: string) => appendLog("errors.log", m);
export const logLiveTrace = (event: string, detail?: Record<string, unknown>) =>
  appendLog("live_trace.log", detail ? `${event} ${JSON.stringify(detail)}` : event);

export function formatLogArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

let processHooksInstalled = false;

/** Mirror console.error + unhandled failures into errors.log and swallow EPIPE exits. */
export function installProcessLogHooks(): void {
  if (processHooksInstalled) return;
  processHooksInstalled = true;
  const originalConsoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    originalConsoleError(...args);
    logError(args.map(formatLogArg).join(" ").slice(0, 1000));
  };
  process.stdout?.on("error", (err: any) => { if (err.code !== "EPIPE") console.error(err); });
  process.stderr?.on("error", (err: any) => { if (err.code !== "EPIPE") console.error(err); });
  process.on("uncaughtException", (err) => {
    logError(`UNCAUGHT_EXCEPTION: ${formatLogArg(err).slice(0, 1000)}`);
  });
  process.on("unhandledRejection", (reason) => {
    logError(`UNHANDLED_REJECTION: ${formatLogArg(reason).slice(0, 1000)}`);
  });
}

export function extractToolErrorSummary(output: any): string | null {
  if (!output || typeof output !== "object") return null;
  if (output.isError) {
    const text = Array.isArray(output.content)
      ? output.content.map((c: any) => c?.text || "").join(" ").trim()
      : formatLogArg(output);
    return text || "Tool returned isError=true";
  }
  if (output.error) return formatLogArg(output.error);
  if (output.status === "error" || output.ok === false) {
    return formatLogArg(output.message || output.reason || output);
  }
  return null;
}
