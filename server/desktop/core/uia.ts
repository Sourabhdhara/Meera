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

const UIA_FOREGROUND_PS = `
$ProgressPreference = 'SilentlyContinue';

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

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
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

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
}
"@ -ErrorAction SilentlyContinue

$title = ""
$cls = ""
[uint32]$pidVal = 0
$hwnd = [WinUiaCore]::DetectForegroundWindow([ref]$title, [ref]$cls, [ref]$pidVal)

if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output '{"hwnd":0,"title":"","elements":[]}'
    exit 0
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction SilentlyContinue

$root = $null
try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
} catch {
    Write-Output '{"hwnd":0,"title":"","elements":[]}'
    exit 0
}

if (-not $root) {
    Write-Output '{"hwnd":0,"title":"","elements":[]}'
    exit 0
}

if (-not $title) {
    try { $title = $root.Current.Name } catch {}
}

$cond = [System.Windows.Automation.Condition]::TrueCondition
$scope = [System.Windows.Automation.TreeScope]::Descendants

$rawElements = $null
try {
    $rawElements = $root.FindAll($scope, $cond)
} catch {
    [PSCustomObject]@{ hwnd = $hwnd.ToInt64(); title = [string]$title; elements = @() } | ConvertTo-Json -Compress
    exit 0
}

$interactiveTypes = @(
    "Button", "Edit", "ComboBox", "CheckBox", "RadioButton", 
    "MenuItem", "Menu", "Hyperlink", "TabItem", "ListItem", 
    "SplitButton", "ToolBar", "Slider", "TreeItem"
)

$outItems = @()
$outTexts = @()
$isBrowser = ($cls -eq "Chrome_WidgetWin_1")
$idx = 1

foreach ($el in $rawElements) {
    try {
        $c = $el.Current
        if ($c.IsOffscreen) { continue }
        
        $w = [int]$c.BoundingRectangle.Width
        $h = [int]$c.BoundingRectangle.Height
        if ($w -le 0 -or $h -le 0) { continue }

        $type = $c.ControlType.ProgrammaticName -replace "ControlType.", ""
        $name = [string]($c.Name -replace '[\\x00-\\x1F]', ' ')
        $name = $name.Trim()
        $autoId = [string]($c.AutomationId -replace '[\\x00-\\x1F]', ' ')
        $autoId = $autoId.Trim()
        $clsName = [string]($c.ClassName -replace '[\\x00-\\x1F]', ' ')
        $clsName = $clsName.Trim()

        if (-not $isBrowser -and $type -eq "Text" -and $name -and $name.Length -le 120 -and ($name -match '[A-Za-z0-9]') -and ($outTexts -notcontains $name) -and $outTexts.Count -lt 15) {
            $outTexts += $name
        }

        if ($type -eq "Document" -and $isBrowser) { continue }

        if ($name -or $autoId -or ($type -in $interactiveTypes)) {
            $x = [int]$c.BoundingRectangle.X
            $y = [int]$c.BoundingRectangle.Y
            $cx = [int]($x + ($w / 2.0))
            $cy = [int]($y + ($h / 2.0))

            $outItems += [PSCustomObject]@{
                id = $idx
                name = $name
                type = $type
                auto_id = $autoId
                class_name = $clsName
                is_enabled = [bool]$c.IsEnabled
                is_password = [bool]$c.IsPassword
                is_taskbar = $false
                x = $x
                y = $y
                w = $w
                h = $h
                cx = $cx
                cy = $cy
            }
            $idx++
        }
    } catch {}
}

# Also scan Windows Taskbar + System Tray (Shell_TrayWnd via MSAA Accessibility)
# so taskbar apps and tiny tray icons (Volume/Speaker, Wi-Fi/Network, Action Center, Clock)
# always have exact pixel coordinates even when another app is in foreground!
try {
    Add-Type -ReferencedAssemblies "Accessibility" @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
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
"@ -ErrorAction SilentlyContinue

    $trayEntries = [MsaaTrayReader]::Scan()
    foreach ($te in $trayEntries) {
        $cleanTeName = $te.name.Trim()
        if (-not $cleanTeName) { continue }
        # Skip pure container summaries if already broken down into smaller icons
        if ($cleanTeName -match '^User Promoted Notification Area$|^Running applications$') { continue }
        $outItems += [PSCustomObject]@{
            id = $idx
            name = $cleanTeName
            type = $te.kind
            auto_id = ("tray_" + $idx)
            class_name = "Shell_TrayWnd"
            is_enabled = $true
            is_password = $false
            is_taskbar = $true
            x = [int]$te.x
            y = [int]$te.y
            w = [int]$te.w
            h = [int]$te.h
            cx = [int]$te.cx
            cy = [int]$te.cy
        }
        $idx++
    }
} catch {}

$cleanTitle = ($title -replace '[\\x00-\\x1F"]', ' ').Trim()
$payload = [PSCustomObject]@{
    hwnd = $hwnd.ToInt64()
    title = $cleanTitle
    class_name = $cls
    texts = $outTexts
    elements = $outItems
}

$payload | ConvertTo-Json -Compress -Depth 4
`;

let cachedUiaPsFile: string | null = null;
function getUiaScriptPath(): string {
  if (cachedUiaPsFile && fs.existsSync(cachedUiaPsFile)) return cachedUiaPsFile;
  const trimmed = UIA_FOREGROUND_PS.trim();
  const hash = crypto.createHash("sha1").update(trimmed).digest("hex").slice(0, 10);
  const filePath = path.join(os.tmpdir(), `meera_uia_fg_${hash}.ps1`);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, trimmed, "utf8");
  }
  cachedUiaPsFile = filePath;
  return filePath;
}

export class UIAutomationEngine {
  public async getForegroundElements(): Promise<ForegroundUIAData> {
    return new Promise((resolve) => {
      const psFile = getUiaScriptPath();
      const child = spawn("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy", "Bypass",
        "-File", psFile
      ], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      const timeout = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ ok: false, hwnd: 0, title: "", class_name: "", elements: [], error: "UI Automation timeout" });
      }, 5000);

      child.stdout.on("data", (d) => { stdout += d.toString(); });

      child.on("close", (code) => {
        clearTimeout(timeout);
        try {
          const sanitized = stdout.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").trim();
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
          resolve({
            ok: true,
            hwnd: Number(parsed.hwnd || 0),
            title: String(parsed.title || ""),
            class_name: String(parsed.class_name || ""),
            elements,
            texts,
            result: `Discovered ${elements.length} interactive UI elements in foreground window '${parsed.title || "Window"}'.`
          });
        } catch (err: any) {
          resolve({
            ok: false,
            hwnd: 0,
            title: "",
            class_name: "",
            elements: [],
            error: `Failed to parse UI elements: ${err?.message || err}`
          });
        }
      });

      child.on("error", (err) => {
        clearTimeout(timeout);
        resolve({ ok: false, hwnd: 0, title: "", class_name: "", elements: [], error: err.message });
      });
    });
  }

  public async isFocusedElementPassword(): Promise<boolean> {
    const ps = `
      $ProgressPreference = 'SilentlyContinue';
      Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction SilentlyContinue
      try {
        $f = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($f -and $f.Current.IsPassword) { Write-Output "TRUE" } else { Write-Output "FALSE" }
      } catch { Write-Output "FALSE" }
    `;
    return new Promise((resolve) => {
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "";
      const t = setTimeout(() => { try { child.kill(); } catch {} resolve(false); }, 2000);
      child.stdout.on("data", (d) => { out += d.toString(); });
      child.on("close", () => { clearTimeout(t); resolve(out.trim().toUpperCase() === "TRUE"); });
      child.on("error", () => { clearTimeout(t); resolve(false); });
    });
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
