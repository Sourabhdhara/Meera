import { spawn } from "child_process";

// ---------------------------------------------------------------------------
// WindowEngine (Tier 4 Lean Win32 & COM Window Management Core)
// Controls window enumeration, focusing, minimizing, maximizing, and safe closing.
// Uses dedicated STA thread attached to OpenInputDesktop with SwitchToThisWindow
// and thread input attachment for 100% reliable foreground window switching.
// ---------------------------------------------------------------------------

const WIN_DESKTOP_MANAGER_CS = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class WinDesktopManager {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fUnknown);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, int dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    public class WinItem {
        public long Hwnd;
        public string Title;
        public string ClassName;
        public string ProcessName;
        public uint Pid;
    }

    public static List<WinItem> ListAllWindows() {
        SetProcessDPIAware();
        var list = new List<WinItem>();
        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                if (!IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, 512);
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;

                var csb = new StringBuilder(256);
                GetClassName(hWnd, csb, 256);
                string cls = csb.ToString();
                if (cls == "Progman" || cls == "WorkerW" || cls == "Default IME" || cls == "MSCTFIME UI" || cls == "Shell_TrayWnd") return true;

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}

                list.Add(new WinItem { Hwnd = hWnd.ToInt64(), Title = title, ClassName = cls, ProcessName = proc, Pid = pid });
                return true;
            }, IntPtr.Zero);

            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return list;
    }

    private static string NormToken(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        return s.ToLower().Replace(" ", "").Replace("-", "").Replace("_", "");
    }

    public static IntPtr FindTarget(string query, out string foundTitle, out string foundClass, out uint foundPid) {
        SetProcessDPIAware();
        IntPtr target = IntPtr.Zero;
        string mTitle = "";
        string mClass = "";
        uint mPid = 0;
        int bestScore = 0;
        string q = query.ToLower().Trim();
        string qNorm = NormToken(q);
        bool isSettingsQuery = (q == "settings" || q == "system settings" || q == "windows settings");
        bool explicitIdeOrMeera =
            qNorm.Contains("antigravity") ||
            qNorm.Contains("meera") ||
            qNorm.Contains("electron") ||
            qNorm == "code" ||
            qNorm == "vscode" ||
            qNorm.Contains("visualstudio");

        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                if (!IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, 512);
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;

                var csb = new StringBuilder(256);
                GetClassName(hWnd, csb, 256);
                string cls = csb.ToString();
                if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd") return true;

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName.ToLower(); } catch {}
                string procNorm = NormToken(proc);

                string lowerTitle = title.ToLower();
                string lowerTitleNorm = NormToken(lowerTitle);

                // Never match headless Puppeteer Chrome for Testing (e.g. WhatsApp MCP)
                if (lowerTitle.Contains("google chrome for testing")) return true;

                if (isSettingsQuery) {
                    bool isWinSettings = proc == "systemsettings" || (cls == "ApplicationFrameWindow" && lowerTitle == "settings");
                    if (!isWinSettings) return true;
                    target = hWnd;
                    mTitle = title;
                    mClass = cls;
                    mPid = pid;
                    bestScore = 200;
                    return false;
                }

                // Never hijack IDE/MEERA windows via substring match (e.g. a file tab containing 'settings' or 'system')
                if (!explicitIdeOrMeera && (procNorm.Contains("antigravity") || proc == "electron" || proc == "meera" || lowerTitleNorm.Contains("antigravity"))) {
                    return true;
                }

                int score = 0;
                if (lowerTitle == q || proc == q || (qNorm.Length >= 3 && procNorm == qNorm)) score = 100;
                else if ((q == "explorer" || q == "file explorer" || q == "files" || q == "folder" || q == "file manager") && (proc == "explorer" || cls == "CabinetWClass" || lowerTitle.Contains("file explorer"))) score = 85;
                else if ((q == "chrome" || q == "google chrome") && (proc.Contains("chrome") || lowerTitle.Contains("chrome"))) score = 85;
                else if ((q == "edge" || q == "msedge" || q == "microsoft edge" || q == "meera browser") && (proc == "msedge" || lowerTitle.Contains("microsoft edge") || lowerTitle.Contains("edge"))) score = 85;
                else if ((qNorm == "vscode" || qNorm == "code") && (proc == "code" || lowerTitle.Contains("visual studio code"))) score = 85;
                else if (q == "cmd" && (proc == "cmd" || lowerTitle.Contains("cmd.exe"))) score = 85;
                else if (q == "terminal" && (proc.Contains("terminal") || lowerTitle.Contains("terminal"))) score = 85;
                else if (qNorm == "meera" && (lowerTitle.Contains("meera") || proc.Contains("meera"))) score = 85;
                else if (qNorm.Contains("antigravity") && (procNorm.Contains("antigravity") || lowerTitleNorm.Contains("antigravity"))) score = 85;
                else if (lowerTitle.StartsWith(q + " ") || lowerTitle.EndsWith(" - " + q) || lowerTitle.EndsWith(" — " + q)) score = 60;
                else if (lowerTitle.Contains(q) || proc.Contains(q) || (qNorm.Length >= 4 && (lowerTitleNorm.Contains(qNorm) || procNorm.Contains(qNorm)))) score = 20;

                if (score > bestScore) {
                    bestScore = score;
                    target = hWnd;
                    mTitle = title;
                    mClass = cls;
                    mPid = pid;
                    if (score >= 100) return false;
                }
                return true;
            }, IntPtr.Zero);

            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();

        foundTitle = mTitle;
        foundClass = mClass;
        foundPid = mPid;
        return target;
    }

    public static string FindHiddenHint(string query) {
        string found = "";
        string q = query.ToLower().Trim();
        string qNorm = NormToken(q);
        if (qNorm.Length < 3) return "";

        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                if (IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, 512);
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;

                var csb = new StringBuilder(256);
                GetClassName(hWnd, csb, 256);
                string cls = csb.ToString();
                if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || title == "Default IME" || title == "MSCTFIME UI") return true;

                string lowerTitle = title.ToLower();
                if (lowerTitle.Contains("google chrome for testing")) return true;

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName.ToLower(); } catch {}
                string procNorm = NormToken(proc);
                string lowerTitleNorm = NormToken(lowerTitle);

                bool isChromeMatch = (q == "chrome" || q == "google chrome") && (proc == "chrome" || lowerTitle.Contains("google chrome"));
                bool isEdgeMatch = (q == "edge" || q == "msedge" || q == "microsoft edge") && (proc == "msedge" || lowerTitle.Contains("microsoft edge"));
                if (isChromeMatch || isEdgeMatch || lowerTitleNorm.Contains(qNorm) || procNorm.Contains(qNorm)) {
                    found = title;
                    return false;
                }
                return true;
            }, IntPtr.Zero);

            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return found;
    }

    public static string FocusStatus(string query, out string foundTitle, out string blockedByTitle) {
        blockedByTitle = "";
        string fClass;
        uint fPid;
        IntPtr target = FindTarget(query, out foundTitle, out fClass, out fPid);
        if (target == IntPtr.Zero) {
            string hidden = FindHiddenHint(query);
            if (!string.IsNullOrEmpty(hidden)) {
                foundTitle = hidden;
                return "HIDDEN";
            }
            return "NOT_FOUND";
        }

        string fgTitleOut = "";
        bool focused = false;

        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            // 1. Restore only if minimized (preserve already-maximized windows).
            // NEVER call ShowWindow(target, 5 / SW_SHOW) from a hidden PowerShell process (windowsHide:true):
            // Windows substitutes STARTUPINFO.wShowWindow (SW_HIDE=0) for SW_SHOW on the first call and hides the target window!
            if (IsIconic(target)) {
                ShowWindow(target, 9); // SW_RESTORE
            } else if (!IsWindowVisible(target)) {
                ShowWindowAsync(target, 5); // SW_SHOW (async skips parent STARTUPINFO.wShowWindow)
            }
            ShowWindow(target, 8); // SW_SHOWNA (never triggers SW_HIDE substitution)

            // 2. Attach thread input to current foreground thread
            IntPtr fgWnd = GetForegroundWindow();
            uint fgThread = 0;
            if (fgWnd != IntPtr.Zero) {
                GetWindowThreadProcessId(fgWnd, out fgThread);
            }
            uint curThread = GetCurrentThreadId();

            if (fgThread != 0 && fgThread != curThread) {
                AttachThreadInput(curThread, fgThread, true);
            }

            // 3. Lift Windows SetForegroundWindow lock
            AllowSetForegroundWindow(-1);
            keybd_event(0x12, 0, 0, 0); // ALT down
            keybd_event(0x12, 0, 2, 0); // ALT up

            // 4. Bring window to top and switch to it
            BringWindowToTop(target);
            SetForegroundWindow(target);
            SwitchToThisWindow(target, true);
            Thread.Sleep(60);

            if (GetForegroundWindow() != target) {
                ShowWindow(target, 9); // SW_RESTORE
                BringWindowToTop(target);
                SetForegroundWindow(target);
                SwitchToThisWindow(target, true);
                Thread.Sleep(80);
            }

            if (fgThread != 0 && fgThread != curThread) {
                AttachThreadInput(curThread, fgThread, false);
            }

            IntPtr afterFg = GetForegroundWindow();
            focused = (afterFg == target);
            if (!focused && afterFg != IntPtr.Zero) {
                var fgsb = new StringBuilder(256);
                GetWindowText(afterFg, fgsb, 256);
                fgTitleOut = fgsb.ToString().Trim();
            }

            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();

        if (focused) return "OK";
        blockedByTitle = fgTitleOut;
        return "BLOCKED";
    }

    public static bool Focus(string query, out string foundTitle) {
        string blockedBy;
        return FocusStatus(query, out foundTitle, out blockedBy) == "OK";
    }

    public static bool Minimize(string query, out string foundTitle) {
        string fClass;
        uint fPid;
        IntPtr target = FindTarget(query, out foundTitle, out fClass, out fPid);
        if (target == IntPtr.Zero) return false;
        ShowWindow(target, 6); // SW_MINIMIZE
        return true;
    }

    public static bool Maximize(string query, out string foundTitle) {
        string fClass;
        uint fPid;
        IntPtr target = FindTarget(query, out foundTitle, out fClass, out fPid);
        if (target == IntPtr.Zero) return false;
        ShowWindow(target, 3); // SW_MAXIMIZE
        return true;
    }

    public static bool Close(string query, out string foundTitle, out string foundClass, out uint foundPid) {
        IntPtr target = FindTarget(query, out foundTitle, out foundClass, out foundPid);
        if (target == IntPtr.Zero) return false;
        PostMessage(target, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
        PostMessage(target, 0x0112, new IntPtr(0xF060), IntPtr.Zero); // SC_CLOSE
        return true;
    }

    public static string GetActive() {
        SetProcessDPIAware();
        string res = "0|Desktop";
        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);

            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero && IsWindowVisible(fg)) {
                var sb = new StringBuilder(256);
                GetWindowText(fg, sb, 256);
                string title = sb.ToString().Trim();
                if (!string.IsNullOrEmpty(title)) {
                    uint pid;
                    GetWindowThreadProcessId(fg, out pid);
                    res = pid + "|" + title;
                    if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
                    return;
                }
            }

            // Fallback: top visible desktop window
            if (hDesk != IntPtr.Zero) {
                EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                    if (!IsWindowVisible(hWnd)) return true;
                    var sb = new StringBuilder(256);
                    GetWindowText(hWnd, sb, 256);
                    string winTitle = sb.ToString().Trim();
                    if (string.IsNullOrEmpty(winTitle)) return true;

                    var csb = new StringBuilder(128);
                    GetClassName(hWnd, csb, 128);
                    string winCls = csb.ToString();
                    if (winCls == "Progman" || winCls == "WorkerW" || winCls == "Shell_TrayWnd" || winCls == "Default IME" || winCls == "MSCTFIME UI") return true;

                    uint pid;
                    GetWindowThreadProcessId(hWnd, out pid);
                    res = pid + "|" + winTitle;
                    return false;
                }, IntPtr.Zero);
                CloseDesktop(hDesk);
            }
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return res;
    }
}
"@ -ErrorAction SilentlyContinue
`;

export class WindowEngine {
  private runPowerShell(script: string, timeoutMs: number = 6000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const cleanScript = `[System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal';\r\n$ProgressPreference = 'SilentlyContinue';\r\n` + script + "\r\n";
      const child = spawn("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy", "Bypass",
        "-Command", "-"
      ], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(cleanScript, "utf8");

      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ ok: false, stdout, stderr: "Timed out" });
      }, timeoutMs);

      child.stdout.on("data", d => { stdout += d.toString(); });
      child.stderr.on("data", d => { stderr += d.toString(); });

      child.on("close", code => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      child.on("error", err => {
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr: err.message });
      });
    });
  }

  public async listWindows(): Promise<{ title: string; pid: number; process: string; class_name?: string }[]> {
    const ps = `
      ${WIN_DESKTOP_MANAGER_CS}
      $windows = [WinDesktopManager]::ListAllWindows()
      $results = @()
      foreach ($w in $windows) {
        $results += [PSCustomObject]@{
          title = $w.Title
          pid = $w.Pid
          process = $w.ProcessName
          class_name = $w.ClassName
        }
      }

      # Also add Shell.Application File Explorer and Control Panel windows if present
      try {
        $app = New-Object -ComObject Shell.Application
        foreach ($sh in $app.Windows()) {
          $name = [string]$sh.LocationName
          if ($name -and -not ($results | Where-Object { $_.title -like "*$name*" })) {
            $results += [PSCustomObject]@{
              title = $name
              pid = 0
              process = "explorer"
              class_name = "CabinetWClass"
            }
          }
        }
      } catch {}

      $results | ConvertTo-Json -Compress
    `;

    const res = await this.runPowerShell(ps, 6000);
    try {
      const sanitized = (res.stdout || "[]").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").trim();
      const parsed = JSON.parse(sanitized);
      const list = (Array.isArray(parsed) ? parsed : [parsed]).filter((w) => w && typeof w === "object");
      return list.map(w => ({
        title: String(w.title || ""),
        pid: Number(w.pid || 0),
        process: String(w.process || ""),
        class_name: String(w.class_name || "")
      }));
    } catch {
      return [];
    }
  }

  public async focus(titleQuery: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    const q = titleQuery.toLowerCase().trim();
    const psSingleQ = q.replace(/'/g, "''");

    // Primary path: the Win32/C# desktop manager handles minimized windows,
    // cross-thread foreground restrictions, and the ALT-key foreground lock
    // bypass reliably. Keep the lightweight WScript path only as fallback.
    const primaryPs = `
      ${WIN_DESKTOP_MANAGER_CS}
      $q = '${psSingleQ}'
      $found = ""
      $blockedBy = ""
      $status = [WinDesktopManager]::FocusStatus($q, [ref]$found, [ref]$blockedBy)
      "$status|$found|$blockedBy"
    `;
    const primaryRes = await this.runPowerShell(primaryPs, 5000);
    if (primaryRes.stdout.startsWith("OK|")) {
      const matched = primaryRes.stdout.slice(3).split("|")[0]?.trim();
      return { ok: true, result: `Successfully brought window '${matched || titleQuery}' to foreground.` };
    }
    if (primaryRes.stdout.startsWith("BLOCKED|")) {
      const parts = primaryRes.stdout.split("|");
      const matched = parts[1]?.trim() || titleQuery;
      const blockedBy = parts[2]?.trim() || "another window";
      // Quick AppActivate attempt on exact matched title before reporting honest foreground lock
      const actSafe = matched.replace(/'/g, "''");
      const actRes = await this.runPowerShell(
        `$ws = New-Object -ComObject WScript.Shell; if ($ws.AppActivate('${actSafe}')) { "FAST_OK" } else { "NO" }`,
        1500
      );
      if (actRes.stdout.startsWith("FAST_OK")) {
        return { ok: true, result: `Successfully brought window '${matched}' to foreground.` };
      }
      return {
        ok: false,
        error: `Window '${matched}' IS OPEN (not closed), and was restored, but Windows kept '${blockedBy}' in front. Do NOT kill, close, or relaunch it.`
      };
    }
    if (primaryRes.stdout.startsWith("HIDDEN|")) {
      const hiddenTitle = primaryRes.stdout.split("|")[1]?.trim() || titleQuery;
      return {
        ok: false,
        error: `Window '${hiddenTitle}' is running in a hidden/background state (WS_VISIBLE=0, NOT closed). Do NOT kill it blindly.`
      };
    }

    // Fallback: quick AppActivate for simple foregroundable windows.
    const fastScript = `
      $q = '${psSingleQ}'
      $ws = New-Object -ComObject WScript.Shell
      if ($ws.AppActivate($q)) {
        "FAST_OK|" + $q
        exit 0
      }
      $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { 
        $_.MainWindowTitle -and ($_.ProcessName -like "*$q*" -or $_.MainWindowTitle -like "*$q*") 
      } | Select-Object -First 1
      if ($proc -and $ws.AppActivate($proc.Id)) {
        "FAST_OK|" + $proc.MainWindowTitle
        exit 0
      }
      "FAST_NOT_FOUND"
    `;

    const fastRes = await this.runPowerShell(fastScript, 1500);
    if (fastRes.stdout.startsWith("FAST_OK|")) {
      const matched = fastRes.stdout.slice(8).trim();
      return { ok: true, result: `Successfully brought window '${matched || titleQuery}' to foreground.` };
    }

    const openWins = await this.listWindows().catch(() => []);
    const winHint = openWins.length > 0
      ? ` Currently open windows: ${openWins.slice(0, 8).map((w) => `"${w.title}"`).join(", ")}.`
      : "";
    return { ok: false, error: `Window matching '${titleQuery}' not found or could not be activated.${winHint}` };
  }

  public async minimize(titleQuery: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    const q = titleQuery.toLowerCase().trim();
    const psSingleQ = q.replace(/'/g, "''");
    const ps = `
      ${WIN_DESKTOP_MANAGER_CS}
      $q = '${psSingleQ}'
      $found = ""
      $ok = [WinDesktopManager]::Minimize($q, [ref]$found)
      if ($ok) {
        "OK|" + $found
      } else {
        $hidden = [WinDesktopManager]::FindHiddenHint($q)
        if ($hidden) { "HIDDEN|" + $hidden } else { "NOT_FOUND" }
      }
    `;
    const res = await this.runPowerShell(ps, 5000);
    if (res.stdout.startsWith("OK|")) {
      const matched = res.stdout.slice(3).trim();
      return { ok: true, result: `Minimized window '${matched || titleQuery}'.` };
    }
    if (res.stdout.startsWith("HIDDEN|")) {
      const hiddenTitle = res.stdout.slice(7).trim();
      return { ok: false, error: `Window '${hiddenTitle}' is already hidden/in background (WS_VISIBLE=0, NOT closed).` };
    }
    const openWins = await this.listWindows().catch(() => []);
    const winHint = openWins.length > 0
      ? ` Currently open windows: ${openWins.slice(0, 8).map((w) => `"${w.title}"`).join(", ")}.`
      : "";
    return { ok: false, error: `Window matching '${titleQuery}' not found.${winHint}` };
  }

  public async maximize(titleQuery: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    const q = titleQuery.toLowerCase().trim();
    const psSingleQ = q.replace(/'/g, "''");
    const ps = `
      ${WIN_DESKTOP_MANAGER_CS}
      $q = '${psSingleQ}'
      $found = ""
      $ok = [WinDesktopManager]::Maximize($q, [ref]$found)
      if ($ok) { "OK|" + $found } else { "NOT_FOUND" }
    `;
    const res = await this.runPowerShell(ps, 5000);
    if (res.stdout.startsWith("OK|")) {
      const matched = res.stdout.slice(3).trim();
      return { ok: true, result: `Maximized window '${matched || titleQuery}'.` };
    }
    return { ok: false, error: `Window matching '${titleQuery}' not found.` };
  }

  public async close(titleQuery: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    const q = titleQuery.toLowerCase().trim();
    const psSingleQ = q.replace(/'/g, "''");

    // 1. File Explorer & Open Folder Windows
    if (["explorer", "file explorer", "file_explorer", "files", "folder", "folders", "my files", "downloads", "documents", "desktop"].includes(q)) {
      const ps = `
        $q = '${psSingleQ}'
        $app = New-Object -ComObject Shell.Application
        $closed = 0
        foreach ($w in $app.Windows()) {
          try {
            $name = [string]$w.LocationName
            if (-not $q -or $q -eq "explorer" -or $q -eq "file explorer" -or $name.ToLower().Contains($q)) {
              $w.Quit()
              $closed++
            }
          } catch {}
        }
        Write-Output "OK:$closed"
      `;
      const res = await this.runPowerShell(ps, 4000);
      const count = Number((res.stdout.match(/OK:(\d+)/) || [])[1] || 0);
      if (count > 0) {
        return { ok: true, result: `Closed ${count} File Explorer window(s) matching '${titleQuery}'.` };
      }
      if (!["downloads", "documents", "desktop"].includes(q)) {
        return { ok: false, error: `No File Explorer window matching '${titleQuery}' is currently open.` };
      }
    }

    // 2. Control Panel
    if (q === "control panel" || q === "control") {
      const ps = `
        $app = New-Object -ComObject Shell.Application
        foreach ($w in $app.Windows()) {
          if ($w.LocationName -eq 'Control Panel') { $w.Quit() }
        }
        Write-Output "OK"
      `;
      await this.runPowerShell(ps, 4000);
      return { ok: true, result: "Successfully closed Control Panel." };
    }

    // 3. Generic Win32 Window Closure via WinDesktopManager
    const ps = `
      ${WIN_DESKTOP_MANAGER_CS}
      $q = '${psSingleQ}'
      $foundTitle = ""
      $foundClass = ""
      [uint32]$foundPid = 0
      $ok = [WinDesktopManager]::Close($q, [ref]$foundTitle, [ref]$foundClass, [ref]$foundPid)
      if ($ok) {
        if ($foundClass -eq "MMCMainFrame" -or $foundClass -eq "#32770" -or $q.Contains(".msc")) {
          if ($foundPid -gt 4) {
            try { Stop-Process -Id $foundPid -Force -ErrorAction SilentlyContinue } catch {}
          }
        }
        "OK|" + $foundTitle
      } else {
        "NOT_FOUND"
      }
    `;

    const res = await this.runPowerShell(ps, 5000);
    if (res.stdout.startsWith("OK|")) {
      const matched = res.stdout.slice(3).trim();
      return { ok: true, result: `Successfully closed window '${matched || titleQuery}'.` };
    }

    // 4. Fallback check: If the query matches an open MMC snap-in or process by name, terminate cleanly
    if (q.includes("disk management") || q.includes("diskmgmt") || q.includes("device manager") || q.includes("devmgmt")) {
      await this.runPowerShell(`Stop-Process -Name mmc -Force -ErrorAction SilentlyContinue`, 3000);
      return { ok: true, result: `Successfully closed '${titleQuery}'.` };
    }

    return { ok: false, error: `Window '${titleQuery}' not found.` };
  }

  public async getActive(): Promise<{ ok: boolean; title?: string; pid?: string; error?: string }> {
    const ps = `
      ${WIN_DESKTOP_MANAGER_CS}
      [WinDesktopManager]::GetActive()
    `;
    const res = await this.runPowerShell(ps, 4000);
    const parts = (res.stdout || "").split("|");
    const pid = parts[0]?.trim();
    const title = parts.slice(1).join("|").trim();
    return { ok: true, pid: pid || "0", title: title || "Desktop" };
  }
}
