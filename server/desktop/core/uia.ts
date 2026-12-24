import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { normalizeText as normalize, phoneticKey, bilingualSimilarityScore } from "./text_match";

// ---------------------------------------------------------------------------
// UIAutomationEngine (Tier 4 Windows UI Automation Perception Core)
// Directly queries the active foreground window's accessibility tree using
// UIAutomationClient. Detects clickable buttons, edit boxes, dropdowns,
// checkboxes, tabs, menus, and hyperlinks with pixel-perfect coordinates.
// ---------------------------------------------------------------------------

export interface UIElement {
  id: number;
  name: string;
  type: string;
  auto_id?: string;
  class_name?: string;
  is_enabled: boolean;
  is_password?: boolean;
  value?: string;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  cx: number;
  cy: number;
  is_taskbar?: boolean;
}

export interface ForegroundUIAData {
  ok: boolean;
  hwnd: number;
  title: string;
  class_name: string;
  screen_width?: number;
  screen_height?: number;
  elements: UIElement[];
  texts?: string[];
  result?: string;
  error?: string;
}

export interface UIAMatchResult {
  found: boolean;
  element?: UIElement;
  cx?: number;
  cy?: number;
  strategy?: string;
  score?: number;
}

const UIA_DAEMON_PS = `
$ProgressPreference = 'SilentlyContinue';
$ErrorActionPreference = 'SilentlyContinue';
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase -ErrorAction SilentlyContinue

$refAsm = @(
    "Accessibility",
    ([System.Windows.Automation.AutomationElement].Assembly.Location),
    ([System.Windows.Automation.ControlType].Assembly.Location),
    ([System.Windows.Rect].Assembly.Location)
) | Where-Object { $_ } | Select-Object -Unique

Add-Type -ReferencedAssemblies $refAsm @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using Accessibility;

public class MsaaTrayReader {
    [DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string n);
    [DllImport("user32.dll")] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string c, string n);
    [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    [DllImport("oleacc.dll")] public static extern int AccessibleChildren(IAccessible paccContainer, int iChildStart, int cChildren, [Out] object[] rgvarChildren, out int pcObtained);

    public struct TrayEntry {
        public string name;
        public string kind;
        public int x, y, w, h, cx, cy;
    }

    private static void ReadAccessible(IntPtr hwnd, string kind, List<TrayEntry> list) {
        if (hwnd == IntPtr.Zero) return;
        Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
        object obj;
        if (AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC, ref iid, out obj) != 0 || obj == null) return;
        IAccessible acc = (IAccessible)obj;
        int count = acc.accChildCount;
        if (count <= 0) return;
        object[] children = new object[count];
        int got = 0;
        AccessibleChildren(acc, 0, count, children, out got);
        for (int i = 0; i < got; i++) {
            try {
                string nm = "";
                int l = 0, t = 0, w = 0, h = 0;
                if (children[i] is int) {
                    int cid = (int)children[i];
                    nm = acc.get_accName(cid) ?? "";
                    acc.accLocation(out l, out t, out w, out h, cid);
                } else if (children[i] is IAccessible) {
                    IAccessible ca = (IAccessible)children[i];
                    nm = ca.get_accName(0) ?? "";
                    ca.accLocation(out l, out t, out w, out h, 0);
                }
                nm = (nm ?? "").Replace((char)13, ' ').Replace((char)10, ' ').Trim();
                if (!string.IsNullOrEmpty(nm) && w > 2 && h > 2 && w < 500) {
                    list.Add(new TrayEntry {
                        name = nm,
                        kind = kind,
                        x = l, y = t, w = w, h = h,
                        cx = l + (w / 2),
                        cy = t + (h / 2)
                    });
                }
            } catch {}
        }
    }

    public static List<TrayEntry> Scan() {
        var list = new List<TrayEntry>();
        IntPtr tray = FindWindow("Shell_TrayWnd", null);
        if (tray == IntPtr.Zero) return list;
        IntPtr startBtn = FindWindowEx(tray, IntPtr.Zero, "Start", null);
        if (startBtn != IntPtr.Zero) ReadAccessible(startBtn, "TaskbarButton", list);
        IntPtr rebar = FindWindowEx(tray, IntPtr.Zero, "ReBarWindow32", null);
        IntPtr taskSw = FindWindowEx(rebar, IntPtr.Zero, "MSTaskSwWClass", null);
        IntPtr taskList = FindWindowEx(taskSw, IntPtr.Zero, "MSTaskListWClass", null);
        ReadAccessible(taskList, "TaskbarButton", list);

        IntPtr notify = FindWindowEx(tray, IntPtr.Zero, "TrayNotifyWnd", null);
        IntPtr pager = FindWindowEx(notify, IntPtr.Zero, "SysPager", null);
        IntPtr tb = FindWindowEx(pager, IntPtr.Zero, "ToolbarWindow32", null);
        ReadAccessible(tb, "TrayButton", list);
        ReadAccessible(notify, "TrayButton", list);
        return list;
    }
}

public class WinUiaCore {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    private static readonly HashSet<string> InteractiveTypes = new HashSet<string> {
        "Button", "Edit", "ComboBox", "CheckBox", "RadioButton",
        "MenuItem", "Menu", "Hyperlink", "TabItem", "ListItem",
        "SplitButton", "ToolBar", "Slider", "TreeItem"
    };

    private static bool IsSelfOrShellWindow(IntPtr hWnd, string winTitle, string winCls) {
        if (string.IsNullOrWhiteSpace(winTitle)) return true;
        if (winCls == "Progman" || winCls == "WorkerW" || winCls == "Shell_TrayWnd" || winCls == "Default IME" || winCls == "MSCTFIME UI") return true;
        if ((GetWindowLong(hWnd, -20) & 0x80) != 0) return true; // WS_EX_TOOLWINDOW (overlays / HUD)
        string tl = winTitle.Trim().ToLowerInvariant();
        if (tl == "meera" || tl.StartsWith("meera companion") || tl.StartsWith("meera -")) return true;
        return false;
    }

    public static IntPtr DetectForegroundWindow(out string title, out string className, out uint pid) {
        SetProcessDPIAware();
        IntPtr result = IntPtr.Zero;
        string t = "";
        string c = "";
        uint p = 0;

        Thread th = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero && IsWindowVisible(fg) && !IsIconic(fg)) {
                var sb = new StringBuilder(256);
                GetWindowText(fg, sb, 256);
                string fgTitle = sb.ToString().Trim();
                var csb = new StringBuilder(128);
                GetClassName(fg, csb, 128);
                string fgCls = csb.ToString();
                if (!IsSelfOrShellWindow(fg, fgTitle, fgCls)) {
                    result = fg;
                    t = fgTitle;
                    c = fgCls;
                    GetWindowThreadProcessId(fg, out p);
                    if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
                    return;
                }
            }

            if (hDesk != IntPtr.Zero) {
                EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                    if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
                    var sb = new StringBuilder(256);
                    GetWindowText(hWnd, sb, 256);
                    string winTitle = sb.ToString().Trim();
                    var csb = new StringBuilder(128);
                    GetClassName(hWnd, csb, 128);
                    string winCls = csb.ToString();
                    if (IsSelfOrShellWindow(hWnd, winTitle, winCls)) return true;

                    result = hWnd;
                    t = winTitle;
                    c = winCls;
                    GetWindowThreadProcessId(hWnd, out p);
                    return false;
                }, IntPtr.Zero);
                CloseDesktop(hDesk);
            }
        });

        th.SetApartmentState(ApartmentState.STA);
        th.Start();
        th.Join();

        title = t;
        className = c;
        pid = p;
        return result;
    }

    private static string CleanCtrl(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        StringBuilder sb = new StringBuilder(s.Length);
        for (int i = 0; i < s.Length; i++) {
            char ch = s[i];
            sb.Append(ch < 32 ? ' ' : ch);
        }
        return sb.ToString().Trim();
    }

    private static bool HasAlphaNum(string s) {
        for (int i = 0; i < s.Length; i++) {
            char c = s[i];
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) return true;
        }
        return false;
    }

    private static void AppendJsonStr(StringBuilder sb, string s) {
        sb.Append((char)34);
        if (!string.IsNullOrEmpty(s)) {
            for (int i = 0; i < s.Length; i++) {
                char ch = s[i];
                if (ch == (char)92 || ch == (char)34) {
                    sb.Append((char)92);
                    sb.Append(ch);
                } else if (ch >= 32) {
                    sb.Append(ch);
                } else {
                    sb.Append(' ');
                }
            }
        }
        sb.Append((char)34);
    }

    public static string ScanJson() {
        SetProcessDPIAware();
        int sw = Math.Max(400, GetSystemMetrics(0));
        int sh = Math.Max(300, GetSystemMetrics(1));
        string title = "";
        string cls = "";
        uint pidVal = 0;
        IntPtr hwnd = DetectForegroundWindow(out title, out cls, out pidVal);

        var texts = new List<string>(16);
        var sb = new StringBuilder(16384);
        var elemsSb = new StringBuilder(12288);
        elemsSb.Append('[');
        bool firstEl = true;
        int idx = 1;

        if (hwnd != IntPtr.Zero) {
            try {
                AutomationElement root = AutomationElement.FromHandle(hwnd);
                if (root != null) {
                    if (string.IsNullOrEmpty(title)) {
                        try { title = root.Current.Name ?? ""; } catch {}
                    }
                    AutomationElementCollection rawElements = null;
                    try {
                        rawElements = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                    } catch {}

                    if (rawElements != null) {
                        bool isBrowser = (cls == "Chrome_WidgetWin_1");
                        for (int i = 0; i < rawElements.Count; i++) {
                            try {
                                AutomationElement el = rawElements[i];
                                var c = el.Current;
                                if (c.IsOffscreen) continue;
                                Rect br = c.BoundingRectangle;
                                if (double.IsInfinity(br.Width) || double.IsInfinity(br.Height) || double.IsNaN(br.Width) || double.IsNaN(br.Height)) continue;
                                int w = (int)br.Width;
                                int h = (int)br.Height;
                                if (w <= 0 || h <= 0) continue;

                                string prog = c.ControlType != null ? (c.ControlType.ProgrammaticName ?? "") : "";
                                string type = prog.StartsWith("ControlType.") ? prog.Substring(12) : prog;
                                string name = CleanCtrl(c.Name);
                                string autoId = CleanCtrl(c.AutomationId);
                                string clsName = CleanCtrl(c.ClassName);

                                if (!isBrowser && type == "Text" && !string.IsNullOrEmpty(name) && name.Length <= 120 && texts.Count < 15 && HasAlphaNum(name) && !texts.Contains(name)) {
                                    texts.Add(name);
                                }
                                if (type == "Document" && isBrowser) continue;

                                if (!string.IsNullOrEmpty(name) || !string.IsNullOrEmpty(autoId) || InteractiveTypes.Contains(type)) {
                                    int x = (int)br.X;
                                    int y = (int)br.Y;
                                    int cx = (int)(x + (w / 2.0));
                                    int cy = (int)(y + (h / 2.0));
                                    string val = "";
                                    if (!c.IsPassword && (type == "Edit" || type == "ComboBox")) {
                                        try {
                                            object pat;
                                            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat) && pat is ValuePattern) {
                                                val = CleanCtrl(((ValuePattern)pat).Current.Value);
                                                if (val.Length > 80) val = val.Substring(0, 80);
                                            }
                                        } catch {}
                                    }
                                    if (!firstEl) elemsSb.Append(',');
                                    firstEl = false;
                                    elemsSb.Append("{\\"id\\":"); elemsSb.Append(idx);
                                    elemsSb.Append(",\\"name\\":"); AppendJsonStr(elemsSb, name);
                                    elemsSb.Append(",\\"type\\":"); AppendJsonStr(elemsSb, type);
                                    elemsSb.Append(",\\"auto_id\\":"); AppendJsonStr(elemsSb, autoId);
                                    elemsSb.Append(",\\"class_name\\":"); AppendJsonStr(elemsSb, clsName);
                                    elemsSb.Append(",\\"is_enabled\\":"); elemsSb.Append(c.IsEnabled ? "true" : "false");
                                    elemsSb.Append(",\\"is_password\\":"); elemsSb.Append(c.IsPassword ? "true" : "false");
                                    if (!string.IsNullOrEmpty(val)) {
                                        elemsSb.Append(",\\"value\\":"); AppendJsonStr(elemsSb, val);
                                    }
                                    elemsSb.Append(",\\"is_taskbar\\":false");
                                    elemsSb.Append(",\\"x\\":"); elemsSb.Append(x);
                                    elemsSb.Append(",\\"y\\":"); elemsSb.Append(y);
                                    elemsSb.Append(",\\"w\\":"); elemsSb.Append(w);
                                    elemsSb.Append(",\\"h\\":"); elemsSb.Append(h);
                                    elemsSb.Append(",\\"cx\\":"); elemsSb.Append(cx);
                                    elemsSb.Append(",\\"cy\\":"); elemsSb.Append(cy);
                                    elemsSb.Append('}');
                                    idx++;
                                }
                            } catch {}
                        }
                    }
                }
            } catch {}
        }

        try {
            List<MsaaTrayReader.TrayEntry> trayEntries = MsaaTrayReader.Scan();
            for (int i = 0; i < trayEntries.Count; i++) {
                var te = trayEntries[i];
                string cleanTe = CleanCtrl(te.name);
                if (string.IsNullOrEmpty(cleanTe)) continue;
                if (cleanTe == "User Promoted Notification Area" || cleanTe == "Running applications") continue;
                if (!firstEl) elemsSb.Append(',');
                firstEl = false;
                elemsSb.Append("{\\"id\\":"); elemsSb.Append(idx);
                elemsSb.Append(",\\"name\\":"); AppendJsonStr(elemsSb, cleanTe);
                elemsSb.Append(",\\"type\\":"); AppendJsonStr(elemsSb, te.kind);
                elemsSb.Append(",\\"auto_id\\":"); AppendJsonStr(elemsSb, "tray_" + idx);
                elemsSb.Append(",\\"class_name\\":\\"Shell_TrayWnd\\"");
                elemsSb.Append(",\\"is_enabled\\":true,\\"is_password\\":false,\\"is_taskbar\\":true");
                elemsSb.Append(",\\"x\\":"); elemsSb.Append(te.x);
                elemsSb.Append(",\\"y\\":"); elemsSb.Append(te.y);
                elemsSb.Append(",\\"w\\":"); elemsSb.Append(te.w);
                elemsSb.Append(",\\"h\\":"); elemsSb.Append(te.h);
                elemsSb.Append(",\\"cx\\":"); elemsSb.Append(te.cx);
                elemsSb.Append(",\\"cy\\":"); elemsSb.Append(te.cy);
                elemsSb.Append('}');
                idx++;
            }
        } catch {}

        elemsSb.Append(']');
        string cleanTitle = CleanCtrl(title);
        long hwndVal = hwnd != IntPtr.Zero ? hwnd.ToInt64() : 0;

        sb.Append("{\\"hwnd\\":"); sb.Append(hwndVal);
        sb.Append(",\\"title\\":"); AppendJsonStr(sb, cleanTitle);
        sb.Append(",\\"class_name\\":"); AppendJsonStr(sb, cls);
        sb.Append(",\\"screen_width\\":"); sb.Append(sw);
        sb.Append(",\\"screen_height\\":"); sb.Append(sh);
        sb.Append(",\\"texts\\":[");
        for (int i = 0; i < texts.Count; i++) {
            if (i > 0) sb.Append(',');
            AppendJsonStr(sb, texts[i]);
        }
        sb.Append("],\\"elements\\":");
        sb.Append(elemsSb.ToString());
        sb.Append('}');
        return sb.ToString();
    }
}
"@ -ErrorAction SilentlyContinue

[WinUiaCore]::SetProcessDPIAware() | Out-Null

function Invoke-ForegroundScan {
    return [WinUiaCore]::ScanJson()
}

[Console]::Out.WriteLine("UIA_READY")
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $cmdObj = $null
    try { $cmdObj = $trimmed | ConvertFrom-Json } catch { continue }
    if (-not $cmdObj) { continue }

    $cmd = [string]$cmdObj.cmd
    $reqId = [string]$cmdObj.reqId

    if ($cmd -eq "quit") { break }

    if ($cmd -eq "focused_is_password") {
        $isPw = $false
        try {
            $f = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($f -and $f.Current.IsPassword) { $isPw = $true }
        } catch {}
        $out = if ($isPw) { '{"is_password":true}' } else { '{"is_password":false}' }
        [Console]::Out.WriteLine("UIA_RES:" + $reqId + ":" + $out)
        [Console]::Out.Flush()
        continue
    }

    if ($cmd -eq "scan") {
        $json = '{"hwnd":0,"title":"","class_name":"","screen_width":1920,"screen_height":1080,"texts":[],"elements":[]}'
        try { $json = Invoke-ForegroundScan } catch {}
        [Console]::Out.WriteLine("UIA_RES:" + $reqId + ":" + $json)
        [Console]::Out.Flush()
    }
}
`;

let cachedUiaPsFile: string | null = null;
function getUiaDaemonPath(): string {
  if (cachedUiaPsFile && fs.existsSync(cachedUiaPsFile)) return cachedUiaPsFile;
  const trimmed = UIA_DAEMON_PS.trim();
  const hash = crypto.createHash("sha1").update(trimmed).digest("hex").slice(0, 10);
  const filePath = path.join(os.tmpdir(), `meera_uia_daemon_${hash}.ps1`);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, trimmed, "utf8");
  }
  cachedUiaPsFile = filePath;
  return filePath;
}

let sharedUiaProc: ReturnType<typeof spawn> | null = null;
let sharedUiaReady = false;
let sharedUiaStartPromise: Promise<boolean> | null = null;
let sharedUiaReqSeq = 0;
const pendingUiaReqs = new Map<string, (jsonPayload: string) => void>();

function flushPendingUiaReqs(fallbackPayload: string) {
  for (const [, cb] of pendingUiaReqs) {
    try { cb(fallbackPayload); } catch {}
  }
  pendingUiaReqs.clear();
}

export function ensureUiaDaemon(): Promise<boolean> {
  if (sharedUiaProc && !sharedUiaProc.killed && sharedUiaReady) {
    return Promise.resolve(true);
  }
  if (sharedUiaStartPromise) return sharedUiaStartPromise;

  const psFile = getUiaDaemonPath();
  sharedUiaStartPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sharedUiaStartPromise = null;
      resolve(ok);
    };

    try {
      registerUiaExitHook();
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Sta", "-ExecutionPolicy", "Bypass", "-File", psFile],
        { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }
      );
      sharedUiaProc = child;
      sharedUiaReady = false;

      const timer = setTimeout(() => {
        if (!settled) {
          if (sharedUiaProc === child) {
            sharedUiaProc = null;
            sharedUiaReady = false;
          }
          try { if (!child.killed) child.kill(); } catch {}
          finish(false);
        }
      }, 8000);

      let stdoutBuf = "";
      child.stdout?.on("data", (d) => {
        stdoutBuf += d.toString("utf8");
        let nlIdx = stdoutBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (line === "UIA_READY") {
            if (!sharedUiaReady) {
              clearTimeout(timer);
              sharedUiaReady = true;
              finish(true);
            }
          } else if (line.startsWith("UIA_RES:")) {
            const rest = line.slice("UIA_RES:".length);
            const sep = rest.indexOf(":");
            if (sep > 0) {
              const reqId = rest.slice(0, sep);
              const payload = rest.slice(sep + 1);
              const cb = pendingUiaReqs.get(reqId);
              if (cb) {
                pendingUiaReqs.delete(reqId);
                try { cb(payload); } catch {}
              }
            }
          }
          nlIdx = stdoutBuf.indexOf("\n");
        }
      });

      child.on("close", () => {
        clearTimeout(timer);
        if (sharedUiaProc === child) {
          sharedUiaProc = null;
          sharedUiaReady = false;
          flushPendingUiaReqs("");
        }
        finish(false);
      });

      child.on("error", () => {
        clearTimeout(timer);
        if (sharedUiaProc === child) {
          sharedUiaProc = null;
          sharedUiaReady = false;
          flushPendingUiaReqs("");
        }
        finish(false);
      });

      child.unref();
    } catch {
      finish(false);
    }
  });

  return sharedUiaStartPromise;
}

export function shutdownUiaDaemon(): void {
  flushPendingUiaReqs("");
  const proc = sharedUiaProc;
  sharedUiaProc = null;
  sharedUiaReady = false;
  sharedUiaStartPromise = null;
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

let uiaExitHookRegistered = false;
function registerUiaExitHook(): void {
  if (uiaExitHookRegistered) return;
  uiaExitHookRegistered = true;
  process.once("exit", () => shutdownUiaDaemon());
}

async function sendUiaDaemonRequest(cmd: "scan" | "focused_is_password", timeoutMs: number): Promise<string | null> {
  const ready = await ensureUiaDaemon();
  if (!ready || !sharedUiaProc || sharedUiaProc.killed || !sharedUiaProc.stdin?.writable) {
    return null;
  }
  const reqId = `${Date.now()}_${++sharedUiaReqSeq}`;
  const line = JSON.stringify({ cmd, reqId }) + "\n";

  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingUiaReqs.delete(reqId);
      // Force-recycle stalled UIA daemon so next call doesn't get stuck behind it
      shutdownUiaDaemon();
      resolve(null);
    }, timeoutMs);

    pendingUiaReqs.set(reqId, (payload) => {
      clearTimeout(timer);
      resolve(payload || null);
    });

    try {
      sharedUiaProc!.stdin!.write(line);
    } catch {
      clearTimeout(timer);
      pendingUiaReqs.delete(reqId);
      resolve(null);
    }
  });
}

export class UIAutomationEngine {
  public async warmup(): Promise<boolean> {
    return ensureUiaDaemon();
  }

  public async getForegroundElements(): Promise<ForegroundUIAData> {
    const rawJson = await sendUiaDaemonRequest("scan", 5500);
    if (!rawJson) {
      return { ok: false, hwnd: 0, title: "", class_name: "", elements: [], error: "UI Automation daemon unavailable or timed out" };
    }
    try {
      const sanitized = rawJson.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").trim();
      const parsed = JSON.parse(sanitized);
      const rawElements = Array.isArray(parsed.elements) ? parsed.elements : (parsed.elements ? [parsed.elements] : []);

      const elements: UIElement[] = rawElements.map((el: any, idx: number) => ({
        id: Number(el.id || idx + 1),
        name: String(el.name || ""),
        type: String(el.type || "Element"),
        auto_id: el.auto_id ? String(el.auto_id) : undefined,
        class_name: el.class_name ? String(el.class_name) : undefined,
        is_enabled: el.is_enabled !== false,
        is_password: Boolean(el.is_password),
        is_taskbar: Boolean(el.is_taskbar),
        value: typeof el.value === "string" && el.value ? el.value : undefined,
        bounds: {
          x: Math.round(Number(el.x || 0)),
          y: Math.round(Number(el.y || 0)),
          width: Math.round(Number(el.w || 0)),
          height: Math.round(Number(el.h || 0))
        },
        cx: Math.round(Number(el.cx || 0)),
        cy: Math.round(Number(el.cy || 0))
      }));

      const texts = Array.isArray(parsed.texts) ? parsed.texts.map((t: any) => String(t)) : [];
      return {
        ok: true,
        hwnd: Number(parsed.hwnd || 0),
        title: String(parsed.title || ""),
        class_name: String(parsed.class_name || ""),
        screen_width: Number(parsed.screen_width || 0) || undefined,
        screen_height: Number(parsed.screen_height || 0) || undefined,
        elements,
        texts,
        result: `Discovered ${elements.length} interactive UI elements in foreground window '${parsed.title || "Window"}'.`
      };
    } catch (err: any) {
      return {
        ok: false,
        hwnd: 0,
        title: "",
        class_name: "",
        elements: [],
        error: `Failed to parse UI elements: ${err?.message || err}`
      };
    }
  }

  public async isFocusedElementPassword(): Promise<boolean> {
    const rawJson = await sendUiaDaemonRequest("focused_is_password", 1800);
    if (!rawJson) return false;
    try {
      const parsed = JSON.parse(rawJson);
      return Boolean(parsed.is_password);
    } catch {
      return false;
    }
  }

  public async hasVisiblePasswordField(): Promise<boolean> {
    try {
      const scan = await this.getForegroundElements();
      return Boolean(scan.ok && scan.elements.some((e) => e.is_password));
    } catch {
      return false;
    }
  }

  public resolveTarget(
    elements: UIElement[],
    target: string,
    ordinal?: string
  ): UIAMatchResult {
    const rawOrd = (ordinal || "").toLowerCase().trim();
    const rawTgt = (target || "").toLowerCase().trim();

    // 1. Ordinal handling
    if (rawOrd) {
      const ordMap: Record<string, number> = {
        "1st": 0, "first": 0, "1": 0,
        "2nd": 1, "second": 1, "2": 1,
        "3rd": 2, "third": 2, "3": 2,
        "4th": 3, "fourth": 3, "4": 3,
        "5th": 4, "fifth": 4, "5": 4
      };
      if (rawOrd === "last" && elements.length > 0) {
        const lastEl = elements[elements.length - 1];
        return { found: true, element: lastEl, cx: lastEl.cx, cy: lastEl.cy, strategy: "uia_ordinal_last" };
      }
      const idx = ordMap[rawOrd];
      if (idx !== undefined && elements[idx]) {
        return { found: true, element: elements[idx], cx: elements[idx].cx, cy: elements[idx].cy, strategy: "uia_ordinal" };
      }
    }

    if (!rawTgt) return { found: false };

    const normTgt = normalize(rawTgt);
    const phonTgt = phoneticKey(rawTgt);
    if (!normTgt) return { found: false };
    const tgtTokens = normTgt.split(" ").filter(w => w.length > 1);
    const phonTokens = tgtTokens.map(phoneticKey).filter(Boolean);

    // Semantic Windows 10/11 Taskbar & System Tray alias expansion
    const taskbarAliases: Array<{ queryRx: RegExp; matchRx: RegExp }> = [
      { queryRx: /\b(?:quick\s*settings?|action\s*center|control\s*center|notification\s*center)\b/i, matchRx: /action\s*center|quick\s*settings/i },
      { queryRx: /\b(?:volume|sound|speaker|audio|headphone|headset)\b/i, matchRx: /speakers|headset|headphones|volume|audio|sound/i },
      { queryRx: /\b(?:wi-?fi|wifi|internet|network)\b/i, matchRx: /internet\s*access|wi-?fi|wifi|network|ethernet/i },
      { queryRx: /\b(?:hidden\s*icons?|tray\s*arrow|overflow|chevron)\b/i, matchRx: /notification\s*chevron|show\s*hidden\s*icons/i },
      { queryRx: /\b(?:clock|time\s*and\s*date|date\s*and\s*time|calendar\s*tray)\b/i, matchRx: /system\s*clock/i }
    ];
    const taskbarEls = elements.filter((el) => el.is_taskbar || el.class_name === "Shell_TrayWnd");
    if (taskbarEls.length > 0) {
      for (const alias of taskbarAliases) {
        if (alias.queryRx.test(rawTgt)) {
          const hit = taskbarEls.find((el) => alias.matchRx.test(el.name));
          if (hit) {
            return { found: true, element: hit, cx: hit.cx, cy: hit.cy, strategy: "uia_taskbar_msaa_alias", score: 0.94 };
          }
        }
      }
    }

    // Identify requested control type hint (e.g. "search input", "save button", "view menu")
    let typeHint: string | undefined;
    if (rawTgt.includes("button") || rawTgt.includes("btn")) typeHint = "Button";
    else if (rawTgt.includes("input") || rawTgt.includes("text box") || rawTgt.includes("textbox") || rawTgt.includes("edit")) typeHint = "Edit";
    else if (rawTgt.includes("drop down") || rawTgt.includes("dropdown") || rawTgt.includes("combo")) typeHint = "ComboBox";
    else if (rawTgt.includes("check") || rawTgt.includes("checkbox")) typeHint = "CheckBox";
    else if (rawTgt.includes("radio")) typeHint = "RadioButton";
    else if (rawTgt.includes("menu")) typeHint = "MenuItem";
    else if (rawTgt.includes("tab")) typeHint = "TabItem";
    else if (rawTgt.includes("link")) typeHint = "Hyperlink";

    // Clean target of type hint words for cleaner name matching
    const cleanTgt = normTgt
      .replace(/\b(button|btn|input|text box|textbox|edit|dropdown|drop down|combobox|checkbox|check box|radio|menu|menuitem|tab|link)\b/g, "")
      .trim();
    const cleanPhon = phoneticKey(cleanTgt);

    // Strategy 1: Exact Name Match
    for (const el of elements) {
      const elNorm = normalize(el.name);
      if (!elNorm) continue;
      if (elNorm === normTgt || (cleanTgt && elNorm === cleanTgt)) {
        if (!typeHint || el.type === typeHint || (typeHint === "Edit" && (el.type === "Edit" || el.type === "ComboBox" || el.type === "Document"))) {
          return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "uia_exact_name", score: 1.0 };
        }
      }
    }

    // Strategy 2: Phonetic / Transliterated Name Match
    for (const el of elements) {
      const elPhon = phoneticKey(el.name);
      if (!elPhon) continue;
      if ((phonTgt && elPhon === phonTgt) || (cleanPhon && elPhon === cleanPhon)) {
        return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "uia_phonetic_name", score: 0.96 };
      }
    }

    // Strategy 3: Automation ID Match
    for (const el of elements) {
      if (el.auto_id) {
        const idNorm = normalize(el.auto_id);
        if (idNorm === normTgt || (cleanTgt && idNorm === cleanTgt) || idNorm.includes(cleanTgt || normTgt)) {
          return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "uia_automation_id", score: 0.95 };
        }
      }
    }

    // Strategy 4: Multi-Token Match (all words in target exist in element name)
    if (phonTokens.length > 0) {
      for (const el of elements) {
        const elPhon = phoneticKey(el.name);
        if (!elPhon) continue;
        const allPresent = phonTokens.every(pt => pt.length > 2 && elPhon.includes(pt));
        if (allPresent) {
          return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "uia_multi_token", score: 0.92 };
        }
      }
    }

    // Strategy 5: Substring Match
    const effectiveTarget = cleanTgt && cleanTgt.length >= 3 ? cleanTgt : normTgt;
    const effectivePhon = phoneticKey(effectiveTarget);

    if (effectiveTarget.length >= 2) {
      for (const el of elements) {
        const elNorm = normalize(el.name);
        const elPhon = phoneticKey(el.name);
        if (!elNorm) continue;
        if (elNorm.includes(effectiveTarget) || (effectivePhon && elPhon.includes(effectivePhon))) {
          if (!typeHint || el.type === typeHint || (typeHint === "Edit" && (el.type === "Edit" || el.type === "ComboBox" || el.type === "Document"))) {
            return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "uia_substring", score: 0.88 };
          }
        }
      }
    }

    // Strategy 5.5: Bilingual (Hindi <-> Roman) Fuzzy Similarity Match
    let bestSimEl: UIElement | undefined;
    let bestSimScore = 0;
    for (const el of elements) {
      if (!el.name) continue;
      if (typeHint && !(el.type === typeHint || (typeHint === "Edit" && (el.type === "Edit" || el.type === "ComboBox" || el.type === "Document")))) {
        continue;
      }
      const sc = bilingualSimilarityScore(effectiveTarget, el.name);
      if (sc > bestSimScore) {
        bestSimScore = sc;
        bestSimEl = el;
      }
    }
    if (bestSimEl && bestSimScore >= 0.72) {
      return { found: true, element: bestSimEl, cx: bestSimEl.cx, cy: bestSimEl.cy, strategy: "uia_bilingual_similarity", score: bestSimScore };
    }

    // Strategy 6: ControlType alone (e.g. "click input box", "click message input", "click button")
    if (typeHint) {
      const matchingTypes = elements.filter(el => {
        if (typeHint === "Edit") return el.type === "Edit" || el.type === "ComboBox" || el.type === "Document";
        return el.type === typeHint;
      });
      if (matchingTypes.length === 1) {
        return { found: true, element: matchingTypes[0], cx: matchingTypes[0].cx, cy: matchingTypes[0].cy, strategy: "uia_sole_control_type", score: 0.65 };
      }
      if (matchingTypes.length > 1 && cleanTgt) {
        const matched = matchingTypes.find(el => normalize(el.name).includes(cleanTgt));
        if (matched) {
          return { found: true, element: matched, cx: matched.cx, cy: matched.cy, strategy: "uia_type_and_substring", score: 0.80 };
        }
      }
    }

    return { found: false };
  }
}
