import { execFile } from "child_process";
import { executeDesktopTool } from "../desktop/index";

/** Returns a compact list of currently open window titles and process names for live state grounding. */
export async function getOpenWindowsCompact(limit: number = 15): Promise<Array<{ title: string; process?: string }>> {
  try {
    const winRes = await executeDesktopTool("list_open_windows", {});
    const winPayload: any = winRes?.result;
    const rawWins = Array.isArray(winPayload?.result)
      ? winPayload.result
      : (Array.isArray(winPayload) ? winPayload : []);
    return rawWins
      .slice(0, limit)
      .map((w: any) => ({ title: String(w?.title || ""), process: String(w?.process || "") }))
      .filter((w: any) => Boolean(w.title));
  } catch {
    return [];
  }
}

/** Queries a Windows Registry value without spawning a visible console window. */
export function regQueryValue(keyPath: string, valueName: string): Promise<{ exists: boolean; raw: string }> {
  return new Promise((resolve) => {
    execFile(
      "reg.exe",
      ["query", keyPath, "/v", valueName],
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err) return resolve({ exists: false, raw: "" });
        return resolve({ exists: true, raw: stdout || "" });
      }
    );
  });
}

/** Returns whether MEERA auto-start is currently active in Windows Registry and Task Manager StartupApproved. */
export async function getWindowsAutoStartEnabled(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const runRes = await regQueryValue("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "MEERA");
  if (!runRes.exists) return false;

  const approvedRes = await regQueryValue("HKCU\\Software\\Microsoft\\Windows\\Explorer\\StartupApproved\\Run", "MEERA");
  if (approvedRes.exists) {
    const match = approvedRes.raw.match(/REG_BINARY\s+([0-9a-fA-F]+)/i);
    if (match && match[1].length >= 2) {
      const firstByte = parseInt(match[1].slice(0, 2), 16);
      // Windows StartupApproved uses odd status bytes (e.g. 0x03) for disabled and even (0x02) for enabled.
      if (!Number.isNaN(firstByte) && (firstByte & 1) === 1) {
        return false;
      }
    }
  }
  return true;
}
