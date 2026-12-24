import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { UIAutomationEngine } from "./uia";

export interface ClickVisualMeta {
  label?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  step?: string;
  state?: string;
  durationLabel?: string;
  lingerMs?: number;
  _fromSweep?: boolean;
}

// Shared persistent HUD overlay daemon so every click renders in <5ms with 50 FPS dart tracking
// and executes glide + physical abort + click in compiled C# (~0.4s total, zero cold PS spawn).
let sharedHudProc: ReturnType<typeof spawn> | null = null;
let sharedHudReady = false;
let sharedHudStartPromise: Promise<boolean> | null = null;
let sharedHudActionSeq = 0;
let sharedHudReqSeq = 0;
let activeSweepToken = 0;
const pendingHudClicks = new Map<string, (status: string) => void>();

function flushPendingHudClicks(status: string) {
  for (const [, cb] of pendingHudClicks) {
    try { cb(status); } catch { }
  }
  pendingHudClicks.clear();
}

function resolveSharedPointerHudPath(): string | null {
  const curDir = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "pointer_hud.ps1"),
    path.join(curDir, "pointer_hud.ps1"),
    path.join(process.cwd(), "dist", "pointer_hud.ps1"),
    path.join(process.cwd(), "server", "desktop", "core", "pointer_hud.ps1")
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function ensurePointerHudDaemon(): Promise<boolean> {
  if (sharedHudProc && !sharedHudProc.killed && sharedHudReady) {
    return Promise.resolve(true);
  }
  if (sharedHudStartPromise) return sharedHudStartPromise;

  const hudScript = resolveSharedPointerHudPath();
  if (!hudScript) return Promise.resolve(false);

  sharedHudStartPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sharedHudStartPromise = null;
      resolve(ok);
    };
    try {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", hudScript, "-Daemon"],
        { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }
      );
      sharedHudProc = child;
      sharedHudReady = false;
      const timer = setTimeout(() => {
        if (!settled) {
          if (sharedHudProc === child) {
            sharedHudProc = null;
            sharedHudReady = false;
          }
          try { if (!child.killed) child.kill(); } catch {}
          finish(false);
        }
      }, 6000);
      let stdoutBuf = "";
      child.stdout?.on("data", (d) => {
        stdoutBuf += d.toString();
        let nlIdx = stdoutBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (line.includes("HUD_READY")) {
            if (!sharedHudReady) {
              clearTimeout(timer);
              sharedHudReady = true;
              finish(true);
            }
          } else if (line.startsWith("HUD_CLICK_DONE:") || line.startsWith("HUD_CMD_DONE:")) {
            const prefixLen = line.startsWith("HUD_CLICK_DONE:") ? "HUD_CLICK_DONE:".length : "HUD_CMD_DONE:".length;
            const rest = line.slice(prefixLen);
            const sep = rest.indexOf(":");
            if (sep > 0) {
              const reqId = rest.slice(0, sep);
              const status = rest.slice(sep + 1);
              const cb = pendingHudClicks.get(reqId);
              if (cb) {
                pendingHudClicks.delete(reqId);
                try { cb(status); } catch { }
              }
            }
          }
          nlIdx = stdoutBuf.indexOf("\n");
        }
      });
      child.on("close", () => {
        clearTimeout(timer);
        if (sharedHudProc === child) {
          sharedHudProc = null;
          sharedHudReady = false;
          flushPendingHudClicks("ERROR:HUD_CLOSED");
        }
        finish(false);
      });
      child.on("error", () => {
        clearTimeout(timer);
        if (sharedHudProc === child) {
          sharedHudProc = null;
          sharedHudReady = false;
          flushPendingHudClicks("ERROR:HUD_ERROR");
        }
        finish(false);
      });
      child.unref();
    } catch {
      finish(false);
    }
  });
  return sharedHudStartPromise;
}

export function shutdownPointerHudDaemon(): void {
  activeSweepToken++;
  flushPendingHudClicks("ERROR:HUD_SHUTDOWN");
  const proc = sharedHudProc;
  sharedHudProc = null;
  sharedHudReady = false;
  sharedHudStartPromise = null;
  if (!proc) return;
  try {
    if (!proc.killed && proc.stdin?.writable) {
      proc.stdin.write("{\"cmd\":\"quit\"}\n");
    }
  } catch {}
  try {
    if (!proc.killed) proc.kill();
  } catch {}
}

// ---------------------------------------------------------------------------
// InputEngine (Tier 4 Input & Keyboard / Mouse Perception Core)
// Simulates keystrokes, shortcuts, curved arc cursor motion, physical abort
// switches (Esc x2 or user mouse move >40px), password-field protection, and
// MEERA's Electric Violet + Rose 50 FPS click overlay HUD.
// ---------------------------------------------------------------------------

export class InputEngine {
  private currentScrollDirection: "down" | "up" = "down";
  private currentScrollSpeedPercent: number = 100; // baseline 100%
  private uiaGuard = new UIAutomationEngine();

  public async warmupPointerHud(): Promise<boolean> {
    return ensurePointerHudDaemon();
  }

  public showPointerHud(x: number, y: number, meta?: ClickVisualMeta): string {
    sharedHudActionSeq = (sharedHudActionSeq % 99) + 1;
    const step = meta?.step || String(sharedHudActionSeq).padStart(2, "0");
    const payload = JSON.stringify({
      cmd: "show",
      cx: Math.round(x),
      cy: Math.round(y),
      bx: Math.round(meta?.bounds?.x || 0),
      by: Math.round(meta?.bounds?.y || 0),
      bw: Math.round(meta?.bounds?.width || 0),
      bh: Math.round(meta?.bounds?.height || 0),
      label: (meta?.label || `Click (${Math.round(x)}, ${Math.round(y)})`).slice(0, 56),
      step,
      state: meta?.state || "gliding",
      dur: meta?.durationLabel || "...",
      linger: meta?.lingerMs || 2200
    });
    const sendNow = () => {
      try {
        if (sharedHudProc && !sharedHudProc.killed && sharedHudProc.stdin?.writable) {
          sharedHudProc.stdin.write(payload + "\n");
        }
      } catch { }
    };
    if (sharedHudReady && sharedHudProc && !sharedHudProc.killed) {
      sendNow();
    } else {
      void ensurePointerHudDaemon().then((ok) => {
        if (ok) sendNow();
      });
    }
    return step;
  }

  private runPowerShell(script: string, timeoutMs: number = 4000): Promise<{ ok: boolean; stdout: string }> {
    return new Promise((resolve) => {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ ok: false, stdout: "" }); }, timeoutMs);
      child.stdout.on("data", d => { stdout += d.toString(); });
      child.on("close", code => { clearTimeout(timer); resolve({ ok: code === 0, stdout: stdout.trim() }); });
      child.on("error", () => { clearTimeout(timer); resolve({ ok: false, stdout: "" }); });
    });
  }

  private async sendHudCmd(payloadObj: Record<string, any>, timeoutMs: number = 2500): Promise<string | null> {
    const ready = await ensurePointerHudDaemon();
    if (!ready || !sharedHudProc || sharedHudProc.killed || !sharedHudProc.stdin?.writable) {
      return null;
    }
    const reqId = `${Date.now()}_${++sharedHudReqSeq}`;
    const line = JSON.stringify({ ...payloadObj, reqId }) + "\n";
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        pendingHudClicks.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pendingHudClicks.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      try {
        sharedHudProc!.stdin!.write(line);
      } catch {
        clearTimeout(timer);
        pendingHudClicks.delete(reqId);
        resolve(null);
      }
    });
  }

  public async clipboardSet(text: string): Promise<{ ok: boolean; result: string; error?: string }> {
    const safeText = String(text ?? "");
    if (!safeText) {
      const fastClear = await this.sendHudCmd({ cmd: "clipboard_set", clear: true }, 1800);
      if (fastClear !== "OK") {
        await this.runPowerShell(`Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue; [System.Windows.Forms.Clipboard]::Clear()`);
      }
      return { ok: true, result: "Cleared clipboard (empty text)." };
    }
    const encoded = Buffer.from(safeText, "utf8").toString("base64");
    const fastRes = await this.sendHudCmd({ cmd: "clipboard_set", b64: encoded }, 2000);
    if (fastRes === "OK") {
      return { ok: true, result: `Copied ${safeText.length} characters to clipboard.` };
    }
    const ps = `
      $ProgressPreference = 'SilentlyContinue';
      Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
      $bytes = [System.Convert]::FromBase64String("${encoded}")
      $str = [System.Text.Encoding]::UTF8.GetString($bytes)
      [System.Windows.Forms.Clipboard]::SetText($str)
    `;
    const res = await this.runPowerShell(ps);
    if (!res.ok) return { ok: false, result: "Failed copying text to clipboard.", error: "Clipboard write failed." };
    return { ok: true, result: `Copied ${safeText.length} characters to clipboard.` };
  }

  public async clipboardGet(): Promise<{ ok: boolean; text: string }> {
    const ps = `
      $ProgressPreference = 'SilentlyContinue';
      Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
      [System.Windows.Forms.Clipboard]::GetText()
    `;
    const res = await this.runPowerShell(ps);
    return { ok: true, text: res.stdout || "" };
  }

  private parseHotkeyCombo(raw: string): number[] {
    const VK_MAP: Record<string, number> = {
      // Modifiers
      "win": 0x5B, "windows": 0x5B, "super": 0x5B, "cmd": 0x5B, "lwin": 0x5B, "rwin": 0x5C,
      "ctrl": 0x11, "control": 0x11, "lctrl": 0xA2, "rctrl": 0xA3,
      "alt": 0x12, "menu": 0x12, "lalt": 0xA4, "ralt": 0xA5,
      "shift": 0x10, "lshift": 0xA0, "rshift": 0xA1,

      // Basic Controls
      "enter": 0x0D, "return": 0x0D,
      "esc": 0x1B, "escape": 0x1B,
      "tab": 0x09,
      "space": 0x20, "spacebar": 0x20,
      "backspace": 0x08, "bs": 0x08, "bksp": 0x08,
      "delete": 0x2E, "del": 0x2E,
      "insert": 0x2D, "ins": 0x2D,

      // Directional Arrows
      "up": 0x26, "arrowup": 0x26, "arrow_up": 0x26,
      "down": 0x28, "arrowdown": 0x28, "arrow_down": 0x28,
      "left": 0x25, "arrowleft": 0x25, "arrow_left": 0x25,
      "right": 0x27, "arrowright": 0x27, "arrow_right": 0x27,

      // Navigation
      "home": 0x24,
      "end": 0x23,
      "pageup": 0x21, "pgup": 0x21, "page_up": 0x21,
      "pagedown": 0x22, "pgdn": 0x22, "page_down": 0x22,

      // Function keys F1 - F24
      "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74, "f6": 0x75,
      "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
      "f13": 0x7C, "f14": 0x7D, "f15": 0x7E, "f16": 0x7F, "f17": 0x80, "f18": 0x81,
      "f19": 0x82, "f20": 0x83, "f21": 0x84, "f22": 0x85, "f23": 0x86, "f24": 0x87,

      // Toggles & System
      "capslock": 0x14, "caps": 0x14,
      "numlock": 0x90,
      "scrolllock": 0x91,
      "printscreen": 0x2C, "prtsc": 0x2C, "prtscn": 0x2C, "snapshot": 0x2C,
      "pause": 0x13, "break": 0x13,

      // Media & Volume
      "volume_up": 0xAF, "volumeup": 0xAF, "volup": 0xAF,
      "volume_down": 0xAE, "volumedown": 0xAE, "voldown": 0xAE,
      "volume_mute": 0xAD, "volumemute": 0xAD, "mute": 0xAD,
      "play_pause": 0xB3, "playpause": 0xB3, "play": 0xB3,
      "next_track": 0xB0, "nexttrack": 0xB0,
      "prev_track": 0xB1, "prevtrack": 0xB1,
      "stop_media": 0xB2,

      // Browser navigation
      "browser_back": 0xA6, "browserback": 0xA6,
      "browser_forward": 0xA7, "browserforward": 0xA7,
      "browser_refresh": 0xA8, "browserrefresh": 0xA8,
      "browser_home": 0xAC, "browserhome": 0xAC,

      // Numpad Numbers
      "num0": 0x60, "num1": 0x61, "num2": 0x62, "num3": 0x63, "num4": 0x64,
      "num5": 0x65, "num6": 0x66, "num7": 0x67, "num8": 0x68, "num9": 0x69,

      // OEM punctuation & symbols (US standard layout)
      ";": 0xBA, "semicolon": 0xBA,
      "=": 0xBB, "equal": 0xBB, "equals": 0xBB, "plus": 0xBB,
      ",": 0xBC, "comma": 0xBC,
      "-": 0xBD, "minus": 0xBD, "dash": 0xBD, "hyphen": 0xBD,
      ".": 0xBE, "period": 0xBE, "dot": 0xBE,
      "/": 0xBF, "slash": 0xBF,
      "`": 0xC0, "backtick": 0xC0, "tilde": 0xC0, "grave": 0xC0,
      "[": 0xDB, "lbracket": 0xDB,
      "\\": 0xDC, "backslash": 0xDC,
      "]": 0xDD, "rbracket": 0xDD,
      "'": 0xDE, "quote": 0xDE, "apostrophe": 0xDE
    };

    const parts = raw.toLowerCase().replace(/\s+/g, "").split("+");
    const codes: number[] = [];
    for (const part of parts) {
      if (!part) continue;
      if (VK_MAP[part] !== undefined) {
        codes.push(VK_MAP[part]);
      } else if (part.length === 1) {
        codes.push(part.toUpperCase().charCodeAt(0));
      }
    }
    return codes;
  }

  public async pressHotkey(keys: string): Promise<{ ok: boolean; result: string }> {
    const raw = keys.toLowerCase().trim();
    const codes = this.parseHotkeyCombo(raw);

    if (codes.length === 0) {
      // Fallback to legacy SendKeys if unrecognized combo
      const psFallback = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("${raw}")`;
      await this.runPowerShell(psFallback);
      return { ok: true, result: `Sent keystroke '${raw}'.` };
    }

    const extendedVks = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0xA3, 0xA5]);
    const extFlags = codes.map((c) => extendedVks.has(c));
    const fastHk = await this.sendHudCmd({ cmd: "hotkey", codes, ext: extFlags }, 1800);
    if (fastHk === "OK") {
      return { ok: true, result: `Successfully pressed hardware key combo '${keys}' (${codes.map(c => "0x" + c.toString(16).toUpperCase()).join("+")}).` };
    }

    const downCalls = codes.map(c => `[WinKb]::keybd_event(${c}, 0, ${extendedVks.has(c) ? 1 : 0}, [UIntPtr]::Zero)`).join("\r\n");
    const upCalls = [...codes].reverse().map(c => `[WinKb]::keybd_event(${c}, 0, ${extendedVks.has(c) ? 3 : 2}, [UIntPtr]::Zero)`).join("\r\n");

    const ps = `
      $ProgressPreference = 'SilentlyContinue';
      Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class WinKb {
        [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
        [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
      }
"@ -ErrorAction SilentlyContinue

      $hDesk = [WinKb]::OpenInputDesktop(0, $false, 0x01FF)
      if ($hDesk -ne [IntPtr]::Zero) { [WinKb]::SetThreadDesktop($hDesk) | Out-Null }

      ${downCalls}
      Start-Sleep -Milliseconds 40
      ${upCalls}

      if ($hDesk -ne [IntPtr]::Zero) { [WinKb]::CloseDesktop($hDesk) | Out-Null }
    `;

    await this.runPowerShell(ps);
    return { ok: true, result: `Successfully pressed hardware key combo '${keys}' (${codes.map(c => "0x" + c.toString(16).toUpperCase()).join("+")}).` };
  }

  public async pasteText(text: string): Promise<{ ok: boolean; result: string }> {
    if (await this.uiaGuard.isFocusedElementPassword()) {
      return { ok: false, result: "Blocked for safety: refusing to paste into a Windows password field." };
    }
    await this.clipboardSet(text);
    await this.pressHotkey("ctrl+v");
    return { ok: true, result: `Pasted ${text.length} characters via clipboard.` };
  }

  public async typeText(text: string): Promise<{ ok: boolean; result: string }> {
    if (await this.uiaGuard.isFocusedElementPassword()) {
      return { ok: false, result: "Blocked for safety: refusing to type into a Windows password field." };
    }
    // If text looks like a path, URL, command, or contains special/non-ASCII/unicode characters, use clean clipboard paste
    if (
      /[^\x20-\x7E]/.test(text) ||
      text.includes("\\") || text.includes("/") || text.includes(":") ||
      text.includes("\n") || text.includes("\r") || text.includes('"') ||
      text.includes("'") || text.includes("$") || text.includes("`") || text.length > 20
    ) {
      return this.pasteText(text);
    }

    const escaped = text.replace(/[{}[\]()+^%~]/g, "{$&}");
    const ps = `Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue; [System.Windows.Forms.SendKeys]::SendWait('${escaped.replace(/'/g, "''")}')`;
    const res = await this.runPowerShell(ps);
    if (!res.ok) return { ok: false, result: "Failed typing text." };
    return { ok: true, result: `Typed ${text.length} characters.` };
  }

  public stopCursorSweep(): void {
    activeSweepToken++;
  }

  public async moveMouse(x: number, y: number, visualMeta?: ClickVisualMeta): Promise<{ ok: boolean; aborted?: boolean; x: number; y: number; result: string }> {
    if (!visualMeta?._fromSweep) {
      activeSweepToken++;
    }
    return this.smoothMoveMouse(x, y, 12, {
      label: visualMeta?.label || `Move to (${Math.round(x)}, ${Math.round(y)})`,
      state: visualMeta?.state || "moving",
      ...visualMeta
    });
  }

  public async sweepCursor(
    pattern: "sweep" | "circle" | "random" | "stop" = "sweep",
    moves: number = 6,
    continuous: boolean = false
  ): Promise<{ ok: boolean; aborted?: boolean; started?: boolean; moves_completed: number; result: string }> {
    if (pattern === "stop") {
      this.stopCursorSweep();
      return { ok: true, moves_completed: 0, result: "Stopped continuous cursor movement." };
    }

    const myToken = ++activeSweepToken;
    let w = 1440;
    let h = 900;
    try {
      const info = await this.getMousePosition();
      if (info.screen_width > 200) w = info.screen_width;
      if (info.screen_height > 200) h = info.screen_height;
    } catch { }

    const padX = Math.max(80, Math.round(w * 0.08));
    const padY = Math.max(80, Math.round(h * 0.10));
    const minX = padX, maxX = Math.max(padX + 100, w - padX);
    const minY = padY, maxY = Math.max(padY + 100, h - padY);
    const cx = Math.round(w / 2);
    const cy = Math.round(h / 2);

    const buildPoints = (count: number) => {
      const pts: Array<{ x: number; y: number }> = [];
      if (pattern === "circle") {
        const rx = Math.round((maxX - minX) * 0.36);
        const ry = Math.round((maxY - minY) * 0.36);
        for (let i = 0; i < count; i++) {
          const angle = (2 * Math.PI * i) / count;
          pts.push({ x: Math.round(cx + rx * Math.cos(angle)), y: Math.round(cy + ry * Math.sin(angle)) });
        }
        if (!continuous) pts.push({ x: cx, y: cy });
      } else if (pattern === "random") {
        for (let i = 0; i < count; i++) {
          pts.push({
            x: Math.round(minX + Math.random() * (maxX - minX)),
            y: Math.round(minY + Math.random() * (maxY - minY))
          });
        }
      } else {
        const sweepTemplate = [
          { x: minX, y: minY },
          { x: maxX, y: minY },
          { x: minX, y: maxY },
          { x: maxX, y: maxY },
          { x: cx, y: minY },
          { x: cx, y: maxY },
          { x: cx, y: cy }
        ];
        for (let i = 0; i < count; i++) {
          pts.push(sweepTemplate[i % sweepTemplate.length]);
        }
      }
      return pts;
    };

    if (continuous) {
      const startedAt = Date.now();
      void (async () => {
        let stepNum = 0;
        while (myToken === activeSweepToken && Date.now() - startedAt < 45_000) {
          const pts = buildPoints(6);
          for (const pt of pts) {
            if (myToken !== activeSweepToken || Date.now() - startedAt >= 45_000) break;
            stepNum++;
            const res = await this.moveMouse(pt.x, pt.y, {
              label: `Continuous (${pattern}) — say 'bas karo' or Esc×2`,
              step: String((stepNum % 99) + 1).padStart(2, "0"),
              state: "moving",
              lingerMs: 900,
              _fromSweep: true
            });
            if (!res.ok && res.aborted) {
              if (myToken === activeSweepToken) activeSweepToken++;
              break;
            }
          }
        }
      })();
      return {
        ok: true,
        started: true,
        moves_completed: 0,
        result: `Started continuous ${pattern} cursor movement across screen with Violet+Rose HUD. Say 'bas karo' (move_mouse pattern='stop') or press Esc twice to stop.`
      };
    }

    const count = Math.max(3, Math.min(10, Math.round(moves)));
    const points = buildPoints(count);
    let completed = 0;
    for (let i = 0; i < points.length; i++) {
      if (myToken !== activeSweepToken) break;
      const pt = points[i];
      const res = await this.moveMouse(pt.x, pt.y, {
        label: `Sweep (${pattern}) ${i + 1}/${points.length}`,
        step: String((i % 99) + 1).padStart(2, "0"),
        state: "moving",
        lingerMs: 1100,
        _fromSweep: true
      });
      if (!res.ok && res.aborted) {
        return {
          ok: false,
          aborted: true,
          moves_completed: completed,
          result: `${res.result} Completed ${completed}/${points.length} moves.`
        };
      }
      completed++;
    }
    return {
      ok: true,
      moves_completed: completed,
      result: `Swept cursor smoothly across ${completed} points (${pattern} pattern) with live HUD.`
    };
  }

  public async smoothMoveMouse(x: number, y: number, steps: number = 18, visualMeta?: ClickVisualMeta): Promise<{ ok: boolean; aborted?: boolean; abortReason?: string; x: number; y: number; result: string }> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const fastRes = await this.glideClickFast(rx, ry, "left", 0, true, {
      label: visualMeta?.label || `Move to (${rx}, ${ry})`,
      state: visualMeta?.state || "moving",
      ...visualMeta
    });
    if (fastRes) {
      return {
        ok: fastRes.ok,
        aborted: fastRes.aborted,
        abortReason: fastRes.aborted ? (fastRes.result.includes("Esc") ? "esc_twice" : "mouse_moved") : undefined,
        x: rx,
        y: ry,
        result: fastRes.result
      };
    }

    const safeSteps = Math.max(12, Math.min(28, steps));
    const ps = `
      Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class WinDpiMouse {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }
      }
"@ -ErrorAction SilentlyContinue

      [WinDpiMouse]::SetProcessDPIAware() | Out-Null
      # Clear any stale Esc key state before starting the glide
      [WinDpiMouse]::GetAsyncKeyState(0x1B) | Out-Null

      $pt = New-Object WinDpiMouse+POINT
      [WinDpiMouse]::GetCursorPos([ref]$pt) | Out-Null
      $startX = [double]$pt.X
      $startY = [double]$pt.Y
      $targetX = [double]${rx}
      $targetY = [double]${ry}
      $dx = $targetX - $startX
      $dy = $targetY - $startY
      $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)

      # Gentle perpendicular quadratic Bezier arc (OpenUltron-style visual flight)
      $arcAmp = [Math]::Min(65.0, [Math]::Max(12.0, $dist * 0.14))
      $nx = if ($dist -gt 1) { -$dy / $dist } else { 0.0 }
      $ny = if ($dist -gt 1) { $dx / $dist } else { 0.0 }
      $ctrlX = ($startX + $targetX) / 2.0 + ($nx * $arcAmp)
      $ctrlY = ($startY + $targetY) / 2.0 + ($ny * $arcAmp)

      $steps = ${safeSteps}
      $sleepMs = [int][Math]::Max(12, [Math]::Min(24, (260.0 + [Math]::Min(160.0, $dist * 0.12)) / $steps))
      $escTimes = New-Object System.Collections.Generic.List[double]
      $wasEsc = $false
      $lastX = [int]$startX
      $lastY = [int]$startY

      for ($i = 1; $i -le $steps; $i++) {
        # Physical abort check 1: Esc pressed twice within 1.0s
        $escNow = (([WinDpiMouse]::GetAsyncKeyState(0x1B) -band 0x8001) -ne 0)
        if ($escNow -and -not $wasEsc) {
          $now = [Environment]::TickCount / 1000.0
          $escTimes.Add($now)
          $escTimes = [System.Collections.Generic.List[double]]($escTimes | Where-Object { ($now - $_) -lt 1.0 })
          if ($escTimes.Count -ge 2) {
            Write-Output "ABORT:ESC"
            exit 0
          }
        }
        $wasEsc = $escNow

        # Physical abort check 2: user physically moved the mouse >40px
        $cur = New-Object WinDpiMouse+POINT
        [WinDpiMouse]::GetCursorPos([ref]$cur) | Out-Null
        if (([Math]::Abs($cur.X - $lastX) + [Math]::Abs($cur.Y - $lastY)) -gt 40 -and $i -gt 1) {
          Write-Output "ABORT:MOUSE"
          exit 0
        }

        $t = [double]$i / [double]$steps
        $ease = $t * $t * (3.0 - (2.0 * $t))
        $inv = 1.0 - $ease
        $cx = [int](($inv * $inv * $startX) + (2.0 * $inv * $ease * $ctrlX) + ($ease * $ease * $targetX))
        $cy = [int](($inv * $inv * $startY) + (2.0 * $inv * $ease * $ctrlY) + ($ease * $ease * $targetY))
        [WinDpiMouse]::SetCursorPos($cx, $cy) | Out-Null
        $lastX = $cx
        $lastY = $cy
        Start-Sleep -Milliseconds $sleepMs
      }
      [WinDpiMouse]::SetCursorPos(${rx}, ${ry}) | Out-Null
      Write-Output "OK"
    `;
    const res = await this.runPowerShell(ps, 5000);
    if (res.stdout.includes("ABORT:ESC")) {
      return { ok: false, aborted: true, abortReason: "esc_twice", x: rx, y: ry, result: "Stopped: you pressed Esc twice before clicking." };
    }
    if (res.stdout.includes("ABORT:MOUSE")) {
      return { ok: false, aborted: true, abortReason: "mouse_moved", x: rx, y: ry, result: "Stopped: you moved the mouse before clicking." };
    }
    return { ok: true, x: rx, y: ry, result: `Cursor smoothly glided in an arc to (${rx}, ${ry}).` };
  }

  private async glideClickFast(
    x: number,
    y: number,
    button: string,
    clicks: number,
    smooth: boolean,
    visualMeta?: ClickVisualMeta
  ): Promise<{ ok: boolean; aborted?: boolean; result: string; x: number; y: number } | null> {
    const ready = await ensurePointerHudDaemon();
    if (!ready || !sharedHudProc || sharedHudProc.killed || !sharedHudProc.stdin?.writable) {
      return null;
    }
    sharedHudActionSeq = (sharedHudActionSeq % 99) + 1;
    const step = visualMeta?.step || String(sharedHudActionSeq).padStart(2, "0");
    const reqId = `${Date.now()}_${++sharedHudReqSeq}`;
    const rx = Math.round(x);
    const ry = Math.round(y);
    const payload = JSON.stringify({
      cmd: "glide_click",
      reqId,
      cx: rx,
      cy: ry,
      bx: Math.round(visualMeta?.bounds?.x || 0),
      by: Math.round(visualMeta?.bounds?.y || 0),
      bw: Math.round(visualMeta?.bounds?.width || 0),
      bh: Math.round(visualMeta?.bounds?.height || 0),
      label: (visualMeta?.label || (clicks === 0 ? `Move to (${rx}, ${ry})` : `Click (${rx}, ${ry})`)).slice(0, 56),
      step,
      state: visualMeta?.state || (clicks === 0 ? "moving" : "gliding"),
      dur: "...",
      linger: visualMeta?.lingerMs || 3500,
      smooth,
      button,
      clicks
    });

    const status = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        pendingHudClicks.delete(reqId);
        resolve("ERROR:TIMEOUT");
      }, 4500);
      pendingHudClicks.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      try {
        sharedHudProc!.stdin!.write(payload + "\n");
      } catch {
        clearTimeout(timer);
        pendingHudClicks.delete(reqId);
        resolve("ERROR:WRITE");
      }
    });

    const verb = clicks === 0 ? "moving" : "clicking";
    if (status === "ABORT:ESC") {
      return { ok: false, aborted: true, result: `Stopped: you pressed Esc twice before ${verb}.`, x, y };
    }
    if (status === "ABORT:MOUSE") {
      return { ok: false, aborted: true, result: `Stopped: you moved the mouse before ${verb}.`, x, y };
    }
    if (status === "OK") {
      if (clicks === 0) {
        return { ok: true, result: `Cursor smoothly glided in an arc to (${rx}, ${ry}).`, x, y };
      }
      const actDesc = clicks === 2 ? "Double-clicked" : "Clicked";
      const btnDesc = button === "right" ? "right" : (button === "middle" ? "middle" : "left");
      return { ok: true, result: `${actDesc} with ${btnDesc} mouse button at (${rx}, ${ry}).`, x, y };
    }
    return null;
  }

  public async click(x?: number, y?: number, button: string = "left", clicks: number = 1, smooth: boolean = true, visualMeta?: ClickVisualMeta): Promise<{ ok: boolean; aborted?: boolean; result: string; x?: number; y?: number }> {
    activeSweepToken++;
    const t0 = Date.now();
    let activeStep: string | undefined = visualMeta?.step;
    if (x !== undefined && y !== undefined) {
      const fastRes = await this.glideClickFast(x, y, button, clicks, smooth, visualMeta);
      if (fastRes) return fastRes;

      // Fallback path only if HUD daemon failed to start/respond
      await ensurePointerHudDaemon();
      activeStep = this.showPointerHud(x, y, { ...visualMeta, step: activeStep, state: "gliding", lingerMs: 3500 });
      if (smooth) {
        const glideRes = await this.smoothMoveMouse(x, y, 18);
        if (!glideRes.ok && glideRes.aborted) {
          this.showPointerHud(x, y, {
            ...visualMeta,
            step: activeStep,
            state: "aborted",
            durationLabel: `${((Date.now() - t0) / 1000).toFixed(1)}s`,
            lingerMs: 1400
          });
          return { ok: false, aborted: true, result: glideRes.result, x, y };
        }
      } else {
        const rx = Math.round(x);
        const ry = Math.round(y);
        const psPos = `
          Add-Type @"
          using System.Runtime.InteropServices;
          public class WinDpiSet {
            [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
            [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
          }
"@ -ErrorAction SilentlyContinue
          [WinDpiSet]::SetProcessDPIAware()
          [WinDpiSet]::SetCursorPos(${rx}, ${ry})
        `;
        await this.runPowerShell(psPos);
      }
    }

    let clickFlags = "0x0002, 0, 0, 0, 0); [Mouse]::mouse_event(0x0004";
    if (button === "right") clickFlags = "0x0008, 0, 0, 0, 0); [Mouse]::mouse_event(0x0010";
    else if (button === "middle") clickFlags = "0x0020, 0, 0, 0, 0); [Mouse]::mouse_event(0x0040";

    const ps = `
      Add-Type @"
      using System.Runtime.InteropServices;
      public class Mouse {
        [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, int e);
      }
"@ -ErrorAction SilentlyContinue
      for ($i=0; $i -lt ${clicks}; $i++) {
        [Mouse]::mouse_event(${clickFlags}, 0, 0, 0, 0)
        Start-Sleep -Milliseconds 25
      }
    `;
    await this.runPowerShell(ps);
    if (x !== undefined && y !== undefined) {
      this.showPointerHud(x, y, {
        ...visualMeta,
        step: activeStep,
        state: "done",
        durationLabel: visualMeta?.durationLabel || `${((Date.now() - t0) / 1000).toFixed(1)}s`,
        lingerMs: 1600
      });
    }
    const actDesc = clicks === 2 ? `Double-clicked` : `Clicked`;
    const btnDesc = button === "right" ? "right" : (button === "middle" ? "middle" : "left");
    return { ok: true, result: `${actDesc} with ${btnDesc} mouse button${x !== undefined ? ` at (${Math.round(x)}, ${Math.round(y)})` : ""}.`, x, y };
  }

  public async scrollCalibrated(options?: {
    direction?: "down" | "up" | "reverse";
    speed_percent?: number;
    modifier?: "slower" | "faster" | "default";
    ticks?: number;
  }): Promise<{ ok: boolean; direction: string; speed_percent: number; result: string }> {
    if (options?.direction === "reverse") {
      this.currentScrollDirection = this.currentScrollDirection === "down" ? "up" : "down";
    } else if (options?.direction === "down" || options?.direction === "up") {
      this.currentScrollDirection = options.direction;
    }

    if (typeof options?.speed_percent === "number") {
      this.currentScrollSpeedPercent = Math.max(5, Math.min(500, Math.round(options.speed_percent)));
    }

    if (options?.modifier === "slower") {
      // Decrease by ~48-50%
      this.currentScrollSpeedPercent = Math.max(10, Math.round(this.currentScrollSpeedPercent * 0.52));
    } else if (options?.modifier === "faster") {
      this.currentScrollSpeedPercent = Math.min(500, Math.round(this.currentScrollSpeedPercent * 1.5));
    } else if (options?.modifier === "default") {
      this.currentScrollSpeedPercent = 100;
    }

    // Baseline: 3 standard ticks = 360 units at 100% speed
    const baseUnits = (options?.ticks && options.ticks > 0) ? options.ticks * 120 : 360;
    const effectiveUnits = Math.max(20, Math.round(baseUnits * (this.currentScrollSpeedPercent / 100)));
    const dirSign = this.currentScrollDirection === "down" ? -1 : 1;

    // Send micro-bursts of smooth wheel events
    const bursts = Math.max(1, Math.min(8, Math.round(effectiveUnits / 60)));
    const amountPerBurst = Math.round(effectiveUnits / bursts) * dirSign;

    const fastScroll = await this.sendHudCmd({ cmd: "scroll", bursts, amount: amountPerBurst }, 1800);
    if (fastScroll === "OK") {
      return {
        ok: true,
        direction: this.currentScrollDirection,
        speed_percent: this.currentScrollSpeedPercent,
        result: `Scrolled ${this.currentScrollDirection} at ${this.currentScrollSpeedPercent}% speed (total delta: ${effectiveUnits} units).`
      };
    }

    const ps = `
      Add-Type @"
      using System.Runtime.InteropServices;
      public class WheelCal {
        [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, int d, int e);
      }
"@ -ErrorAction SilentlyContinue
      for ($i = 0; $i -lt ${bursts}; $i++) {
        [WheelCal]::mouse_event(0x0800, 0, 0, ${amountPerBurst}, 0)
        Start-Sleep -Milliseconds 12
      }
    `;

    await this.runPowerShell(ps);
    return {
      ok: true,
      direction: this.currentScrollDirection,
      speed_percent: this.currentScrollSpeedPercent,
      result: `Scrolled ${this.currentScrollDirection} at ${this.currentScrollSpeedPercent}% speed (total delta: ${effectiveUnits} units).`
    };
  }

  public async scroll(clicks: number = 3): Promise<{ ok: boolean; result: string }> {
    const res = await this.scrollCalibrated({ ticks: Math.abs(clicks), direction: clicks < 0 ? "down" : "up" });
    return { ok: res.ok, result: res.result };
  }

  public async getMousePosition(): Promise<{ ok: boolean; x: number; y: number; screen_width: number; screen_height: number }> {
    const ps = `
      Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class WinDpiCursor {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
      }
"@ -ErrorAction SilentlyContinue
      [WinDpiCursor]::SetProcessDPIAware() | Out-Null
      Add-Type -AssemblyName System.Windows.Forms
      $p = [System.Windows.Forms.Cursor]::Position
      $w = [WinDpiCursor]::GetSystemMetrics(0)
      $h = [WinDpiCursor]::GetSystemMetrics(1)
      "$($p.X)|$($p.Y)|$w|$h"
    `;
    const res = await this.runPowerShell(ps);
    const [x, y, w, h] = (res.stdout || "0|0|1920|1080").split("|").map(Number);
    return { ok: true, x, y, screen_width: w, screen_height: h };
  }
}

