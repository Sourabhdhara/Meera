import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { spawn } from "child_process";
import { normalizeText, phoneticKey, bilingualSimilarityScore } from "./text_match";
export { normalizeText, phoneticKey } from "./text_match";

// ---------------------------------------------------------------------------
// ScreenEngine (Tier 4 Screen Capture & Windows.Media.Ocr Perception Core)
// WinStation-attached capture & Native pixel-level WinRT OCR perception.
// ---------------------------------------------------------------------------

export interface ScreenWord {
  text: string;
  cx: number;
  cy: number;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface DetectedScreenElement {
  id: number;
  name: string;
  type: string;
  cx: number;
  cy: number;
  bounds: { x: number; y: number; width: number; height: number };
  row?: number;
  ordinal?: string;
  is_bullet_target?: boolean;
  words?: ScreenWord[];
}

export interface TargetResolution {
  found: boolean;
  element?: DetectedScreenElement;
  cx?: number;
  cy?: number;
  strategy?: string;
  word?: string;
  score?: number;
}

const WIN_STATION_CAPTURE_CS = `
Add-Type -ReferencedAssemblies "System.Drawing" @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

public class WinStationCapture {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int nWidth, int nHeight);
    [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
    [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);
    [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int smIndex);

    public static bool Capture(string path) {
        SetProcessDPIAware();
        bool ok = false;
        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) {
                SetThreadDesktop(hDesk);
            }

            int w = GetSystemMetrics(0);
            int h = GetSystemMetrics(1);
            IntPtr hSrcDC = GetDC(IntPtr.Zero);
            IntPtr hDestDC = CreateCompatibleDC(hSrcDC);
            IntPtr hBmp = CreateCompatibleBitmap(hSrcDC, w, h);
            IntPtr hOld = SelectObject(hDestDC, hBmp);

            bool blt = BitBlt(hDestDC, 0, 0, w, h, hSrcDC, 0, 0, 0x00CC0020 | 0x40000000);
            if (!blt) {
                blt = BitBlt(hDestDC, 0, 0, w, h, hSrcDC, 0, 0, 0x00CC0020);
            }

            SelectObject(hDestDC, hOld);
            DeleteDC(hDestDC);
            ReleaseDC(IntPtr.Zero, hSrcDC);

            if (blt) {
                using (Bitmap bmp = Image.FromHbitmap(hBmp)) {
                    bmp.Save(path, ImageFormat.Png);
                    ok = true;
                }
            }

            DeleteObject(hBmp);
            if (hDesk != IntPtr.Zero) {
                CloseDesktop(hDesk);
            }
        });

        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return ok;
    }
}
"@ -ErrorAction SilentlyContinue
`;

function writeCachedPsScript(filePath: string, body: string): void {
  const normalized = body.trim();
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === normalized) return;
  } catch {}
  fs.writeFileSync(filePath, normalized, "utf8");
}

export class ScreenEngine {
  /** Converts an existing PNG capture into a compact JPEG Buffer without re-capturing the screen. */
  public pngToJpgBuffer(pngPath: string): Promise<Buffer | null> {
    if (!pngPath || !fs.existsSync(pngPath)) return Promise.resolve(null);
    const tmpJpg = path.join(os.tmpdir(), `meera_vis_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`);
    const safePng = pngPath.replace(/'/g, "''");
    const safeJpg = tmpJpg.replace(/'/g, "''");
    const ps = `
      $ProgressPreference = 'SilentlyContinue';
      Add-Type -AssemblyName System.Drawing
      $bmp = [System.Drawing.Bitmap]::FromFile('${safePng}')
      try {
        $bmp.Save('${safeJpg}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
      } finally {
        $bmp.Dispose()
      }
    `;
    return new Promise((resolve) => {
      const encoded = Buffer.from(ps.trim(), "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"]
      });
      const cleanup = () => { try { fs.unlinkSync(tmpJpg); } catch {} };
      const timer = setTimeout(() => { try { child.kill(); } catch {} cleanup(); resolve(null); }, 4000);
      child.on("close", (code) => {
        clearTimeout(timer);
        let buf: Buffer | null = null;
        if (code === 0 && fs.existsSync(tmpJpg)) {
          try { buf = fs.readFileSync(tmpJpg); } catch {}
        }
        cleanup();
        resolve(buf);
      });
      child.on("error", () => { clearTimeout(timer); cleanup(); resolve(null); });
    });
  }

  public capture(targetPath?: string): Promise<{ ok: boolean; path: string; width: number; height: number; result?: string; error?: string }> {
    const rawTarget = (targetPath || "").trim();
    const dest = rawTarget
      ? (rawTarget === "~" || rawTarget.startsWith("~/") || rawTarget.startsWith("~\\")
          ? path.resolve(path.join(os.homedir(), rawTarget.slice(1)))
          : (!/[\\/]/.test(rawTarget)
              ? path.join(os.homedir(), "Desktop", rawTarget)
              : path.resolve(rawTarget)))
      : path.join(os.homedir(), "Desktop", `Screenshot_${Date.now()}.png`);

    const dir = path.dirname(dest);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    return new Promise((resolve) => {
      const ps = `
        $ProgressPreference = 'SilentlyContinue';
        ${WIN_STATION_CAPTURE_CS}
        $dest = '${dest.replace(/'/g, "''")}'
        $ok = [WinStationCapture]::Capture($dest)
        if ($ok -and (Test-Path $dest)) {
          $w = [WinStationCapture]::GetSystemMetrics(0)
          $h = [WinStationCapture]::GetSystemMetrics(1)
          "$w|$h"
        } else {
          "FAIL"
        }
      `;

      const encoded = Buffer.from(ps.trim(), "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        resolve({ ok: false, path: dest, width: 0, height: 0, error: "Screenshot timed out." });
      }, 8000);
      child.stdout.on("data", d => { stdout += d.toString(); });
      child.stderr.on("data", () => {});
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 100) {
          const [w, h] = stdout.trim().split("|").map(Number);
          resolve({ ok: true, path: dest, width: w || 1920, height: h || 1080, result: `Screenshot saved to '${path.basename(dest)}'.` });
        } else {
          resolve({ ok: false, path: dest, width: 0, height: 0, error: "Failed capturing screenshot." });
        }
      });
      child.on("error", err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, path: dest, width: 0, height: 0, error: err.message });
      });
    });
  }

  public getDimensions(): Promise<{ width: number; height: number }> {
    return new Promise((resolve) => {
      const ps = `
        $ProgressPreference = 'SilentlyContinue';
        ${WIN_STATION_CAPTURE_CS}
        [WinStationCapture]::SetProcessDPIAware() | Out-Null
        $w = [WinStationCapture]::GetSystemMetrics(0)
        $h = [WinStationCapture]::GetSystemMetrics(1)
        "$w|$h"
      `;
      const encoded = Buffer.from(ps.trim(), "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      child.stdout.on("data", d => { stdout += d.toString(); });
      child.on("close", () => {
        const [w, h] = stdout.trim().split("|").map(Number);
        resolve({ width: w || 1920, height: h || 1080 });
      });
      child.on("error", () => resolve({ width: 1920, height: 1080 }));
    });
  }

  /**
   * Captures a tight high-res JPEG crop of screen rectangle (x, y, width, height) in logical/DPI-aware pixels
   * so coarse-to-fine Vision refinement and neighbor icon inspection see crisp icon details.
   */
  public captureRegionJpg(
    rx: number,
    ry: number,
    rw: number,
    rh: number
  ): Promise<{ ok: boolean; buffer?: Buffer; x: number; y: number; width: number; height: number }> {
    const x = Math.max(0, Math.round(rx));
    const y = Math.max(0, Math.round(ry));
    const w = Math.max(40, Math.round(rw));
    const h = Math.max(40, Math.round(rh));
    return new Promise((resolve) => {
      const ps = `
        $ProgressPreference = 'SilentlyContinue';
        Add-Type -ReferencedAssemblies "System.Drawing" @"
        using System;
        using System.Drawing;
        using System.Drawing.Imaging;
        using System.IO;
        using System.Runtime.InteropServices;
        using System.Threading;

        public class WinRegionCrop {
            [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
            [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
            [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop);
            [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
            [DllImport("user32.dll")] public static extern int GetSystemMetrics(int smIndex);

            public static string CaptureCrop(int rx, int ry, int rw, int rh) {
                SetProcessDPIAware();
                string b64 = "";
                Thread t = new Thread(() => {
                    IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
                    if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);
                    try {
                        int sw = GetSystemMetrics(0);
                        int sh = GetSystemMetrics(1);
                        int cx = Math.Max(0, Math.Min(rx, sw - 40));
                        int cy = Math.Max(0, Math.Min(ry, sh - 40));
                        int cw = Math.Min(rw, sw - cx);
                        int ch = Math.Min(rh, sh - cy);
                        using (Bitmap bmp = new Bitmap(cw, ch)) {
                            using (Graphics g = Graphics.FromImage(bmp)) {
                                g.CopyFromScreen(cx, cy, 0, 0, new Size(cw, ch));
                            }
                            using (MemoryStream ms = new MemoryStream()) {
                                bmp.Save(ms, ImageFormat.Jpeg);
                                b64 = cx + "|" + cy + "|" + cw + "|" + ch + "|" + Convert.ToBase64String(ms.ToArray());
                            }
                        }
                    } finally {
                        if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
                    }
                });
                t.SetApartmentState(ApartmentState.STA);
                t.Start();
                t.Join();
                return b64;
            }
        }
"@ -ErrorAction SilentlyContinue
        [WinRegionCrop]::CaptureCrop(${x}, ${y}, ${w}, ${h})
      `;
      const encoded = Buffer.from(ps.trim(), "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ ok: false, x, y, width: w, height: h }); }, 4500);
      child.stdout.on("data", (d) => { stdout += d.toString(); });
      child.on("close", () => {
        clearTimeout(timer);
        const raw = stdout.trim();
        const parts = raw.split("|");
        if (parts.length >= 5 && parts[4]) {
          resolve({
            ok: true,
            x: Number(parts[0]) || x,
            y: Number(parts[1]) || y,
            width: Number(parts[2]) || w,
            height: Number(parts[3]) || h,
            buffer: Buffer.from(parts.slice(4).join("|"), "base64")
          });
        } else {
          resolve({ ok: false, x, y, width: w, height: h });
        }
      });
      child.on("error", () => { clearTimeout(timer); resolve({ ok: false, x, y, width: w, height: h }); });
    });
  }

  /**
   * OpenUltron Set-of-Marks (_locate): Captures the live desktop and draws small crisp
   * red numbered badges [1], [2], [3]... at the top-left corner of every clickable UIA/MSAA
   * element (both named and unnamed!) so Vision only needs to read a badge number.
   */
  public renderSetOfMarksJpg(
    marks: Array<{ id: number; x: number; y: number; width: number; height: number }>
  ): Promise<{ ok: boolean; buffer?: Buffer; width: number; height: number }> {
    const cleanMarks = (marks || [])
      .filter((m) => Number.isFinite(m.id) && m.width > 0 && m.height > 0)
      .slice(0, 150)
      .map((m) => ({
        id: Math.round(m.id),
        x: Math.round(m.x),
        y: Math.round(m.y),
        w: Math.round(m.width),
        h: Math.round(m.height)
      }));
    if (cleanMarks.length === 0) {
      return Promise.resolve({ ok: false, width: 0, height: 0 });
    }
    const jsonStr = JSON.stringify(cleanMarks);
    const psBody = `param([string]$MarksFile)
$ProgressPreference = 'SilentlyContinue';
Add-Type -ReferencedAssemblies "System.Drawing" @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public class WinSomRenderer {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int smIndex);

    public static string Render(int[] ids, int[] xs, int[] ys, int[] ws, int[] hs) {
        SetProcessDPIAware();
        string res = "";
        Thread t = new Thread(() => {
            IntPtr hDesk = OpenInputDesktop(0, false, 0x01FF);
            if (hDesk != IntPtr.Zero) SetThreadDesktop(hDesk);
            try {
                int sw = Math.Max(400, GetSystemMetrics(0));
                int sh = Math.Max(300, GetSystemMetrics(1));
                using (Bitmap bmp = new Bitmap(sw, sh)) {
                    using (Graphics g = Graphics.FromImage(bmp)) {
                        g.CopyFromScreen(0, 0, 0, 0, new Size(sw, sh));
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        using (Font font = new Font("Segoe UI", 10f, FontStyle.Bold, GraphicsUnit.Pixel))
                        using (SolidBrush bgBrush = new SolidBrush(Color.FromArgb(228, 220, 0, 0)))
                        using (SolidBrush fgBrush = new SolidBrush(Color.White))
                        using (Pen borderPen = new Pen(Color.FromArgb(210, 220, 38, 38), 1.5f)) {
                            for (int i = 0; i < ids.Length; i++) {
                                int bx = Math.Max(0, Math.Min(sw - 26, xs[i]));
                                int by = Math.Max(0, Math.Min(sh - 16, ys[i]));
                                int bw = Math.Max(4, Math.Min(ws[i], sw - bx));
                                int bh = Math.Max(4, Math.Min(hs[i], sh - by));
                                if (bw <= 340 && bh <= 180) {
                                    g.DrawRectangle(borderPen, bx, by, bw, bh);
                                }
                                string txt = ids[i].ToString();
                                SizeF sz = g.MeasureString(txt, font);
                                int tagW = Math.Max(14, (int)Math.Ceiling(sz.Width) + 4);
                                int tagH = 14;
                                g.FillRectangle(bgBrush, bx, by, tagW, tagH);
                                g.DrawString(txt, font, fgBrush, bx + 2, by + 1);
                            }
                        }
                    }
                    using (MemoryStream ms = new MemoryStream()) {
                        bmp.Save(ms, ImageFormat.Jpeg);
                        res = sw + "|" + sh + "|" + Convert.ToBase64String(ms.ToArray());
                    }
                }
            } finally {
                if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
            }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return res;
    }
}
"@ -ErrorAction SilentlyContinue
$rawJson = [System.IO.File]::ReadAllText($MarksFile, [System.Text.Encoding]::UTF8)
$arr = $rawJson | ConvertFrom-Json
[int[]]$ids = @(); [int[]]$xs = @(); [int[]]$ys = @(); [int[]]$ws = @(); [int[]]$hs = @()
foreach ($m in $arr) {
  $ids += [int]$m.id; $xs += [int]$m.x; $ys += [int]$m.y; $ws += [int]$m.w; $hs += [int]$m.h
}
[WinSomRenderer]::Render($ids, $xs, $ys, $ws, $hs)
`;
    const psFile = path.join(os.tmpdir(), "meera_som_renderer_v2.ps1");
    writeCachedPsScript(psFile, psBody);
    const marksFile = path.join(os.tmpdir(), `meera_som_marks_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.json`);
    fs.writeFileSync(marksFile, jsonStr, "utf8");

    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile, "-MarksFile", marksFile], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch {
        try { fs.unlinkSync(marksFile); } catch {}
        resolve({ ok: false, width: 0, height: 0 });
        return;
      }
      let stdout = "";
      const cleanup = () => { try { fs.unlinkSync(marksFile); } catch {} };
      const timer = setTimeout(() => { try { child.kill(); } catch {} cleanup(); resolve({ ok: false, width: 0, height: 0 }); }, 5000);
      child.stdout?.on("data", (d) => { stdout += d.toString(); });
      child.on("close", () => {
        clearTimeout(timer);
        cleanup();
        const parts = stdout.trim().split("|");
        if (parts.length >= 3 && parts[2]) {
          resolve({
            ok: true,
            width: Number(parts[0]) || 1440,
            height: Number(parts[1]) || 900,
            buffer: Buffer.from(parts.slice(2).join("|"), "base64")
          });
        } else {
          resolve({ ok: false, width: 0, height: 0 });
        }
      });
      child.on("error", () => { clearTimeout(timer); cleanup(); resolve({ ok: false, width: 0, height: 0 }); });
    });
  }

  public groupElementsIntoRows(elements: DetectedScreenElement[], rowTolerance: number = 14): DetectedScreenElement[] {
    const sorted = [...elements].sort((a, b) => a.cy - b.cy);
    const rows: DetectedScreenElement[][] = [];

    for (const el of sorted) {
      let placed = false;
      for (const row of rows) {
        if (Math.abs(row[0].cy - el.cy) <= rowTolerance) {
          row.push(el);
          placed = true;
          break;
        }
      }
      if (!placed) {
        rows.push([el]);
      }
    }

    const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
    const out: DetectedScreenElement[] = [];

    rows.forEach((row, rowIdx) => {
      row.sort((a, b) => a.cx - b.cx);
      row.forEach((item, itemIdx) => {
        item.row = rowIdx;
        item.ordinal = ordinals[rowIdx] || `row_${rowIdx + 1}`;
        item.is_bullet_target = itemIdx === 0;
        out.push(item);
      });
    });

    return out;
  }

  public async getScreenElements(sourceImagePath?: string): Promise<{
    ok: boolean;
    elements: DetectedScreenElement[];
    width: number;
    height: number;
    result: string;
  }> {
    const isCustom = !!sourceImagePath;
    const tempCapture = isCustom
      ? path.resolve(sourceImagePath)
      : path.join(os.tmpdir(), `meera_unified_scan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`);

    const psBody = `
      param([string]$ImgFile, [int]$CustomFlag = 0)
      $ProgressPreference = 'SilentlyContinue';
      ${WIN_STATION_CAPTURE_CS}

      $imgFile = [System.IO.Path]::GetFullPath($ImgFile)
      if ($CustomFlag -eq 1) {
        if (-not (Test-Path $imgFile)) {
          Write-Output '{"width":1920,"height":1080,"items":[]}'
          exit 0
        }
      } else {
        $captured = [WinStationCapture]::Capture($imgFile)
        if (-not $captured -or -not (Test-Path $imgFile)) {
          Write-Output '{"width":1920,"height":1080,"items":[]}'
          exit 0
        }
      }

      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
      [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
      [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { 
          $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod 
      })[0]

      function Await($winRtTask, $resultType) {
          $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
          $netTask = $asTask.Invoke($null, @($winRtTask))
          $netTask.Wait(-1) | Out-Null
          return $netTask.Result
      }

      $ocrTargetFile = $imgFile
      $ocrScale = 2
      $tempUpscaled = ""
      try {
        Add-Type -AssemblyName System.Drawing
        $srcBmp = [System.Drawing.Bitmap]::FromFile($imgFile)
        try {
          $origW = [int]$srcBmp.Width
          $origH = [int]$srcBmp.Height
          if (($origW * 2) -gt 10000 -or ($origH * 2) -gt 10000) {
            $ocrScale = 1
          } else {
            $tempUpscaled = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("meera_ocr2x_" + [System.Guid]::NewGuid().ToString("N") + ".png"))
            $upBmp = New-Object System.Drawing.Bitmap(($origW * 2), ($origH * 2))
            try {
              $gUp = [System.Drawing.Graphics]::FromImage($upBmp)
              $gUp.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
              $gUp.DrawImage($srcBmp, 0, 0, ($origW * 2), ($origH * 2))
              $gUp.Dispose()
              $upBmp.Save($tempUpscaled, [System.Drawing.Imaging.ImageFormat]::Png)
              $ocrTargetFile = $tempUpscaled
            } finally {
              $upBmp.Dispose()
            }
          }
        } finally {
          $srcBmp.Dispose()
        }
      } catch {
        $ocrScale = 1
        $ocrTargetFile = $imgFile
      }

      $storageFile = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ocrTargetFile)) ([Windows.Storage.StorageFile])
      $stream = Await ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $softwareBitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      try { $stream.Dispose() } catch {}
      if ($tempUpscaled -and (Test-Path $tempUpscaled)) { Remove-Item $tempUpscaled -Force -ErrorAction SilentlyContinue }

      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if (-not $engine) {
        $lang = [Windows.Globalization.Language]::new("en-US")
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      }

      $ocrResult = Await ($engine.RecognizeAsync($softwareBitmap)) ([Windows.Media.Ocr.OcrResult])

      $items = @()
      foreach ($line in $ocrResult.Lines) {
        [double]$minX = 999999.0
        [double]$minY = 999999.0
        [double]$maxX = 0.0
        [double]$maxY = 0.0
        $wordList = @()

        foreach ($w in $line.Words) {
          [double]$bx = $w.BoundingRect.X / $ocrScale
          [double]$by = $w.BoundingRect.Y / $ocrScale
          [double]$bw = $w.BoundingRect.Width / $ocrScale
          [double]$bh = $w.BoundingRect.Height / $ocrScale

          if ($bx -lt $minX) { $minX = $bx }
          if ($by -lt $minY) { $minY = $by }
          if (($bx + $bw) -gt $maxX) { $maxX = $bx + $bw }
          if (($by + $bh) -gt $maxY) { $maxY = $by + $bh }

          $cleanWord = ($w.Text -replace '[\x00-\x1F]', ' ').Trim()
          $wordList += [PSCustomObject]@{
            Text = [string]$cleanWord
            X = [int]$bx
            Y = [int]$by
            W = [int]$bw
            H = [int]$bh
            Cx = [int]($bx + ($bw / 2.0))
            Cy = [int]($by + ($bh / 2.0))
          }
        }

        $wTot = [int]($maxX - $minX)
        $hTot = [int]($maxY - $minY)
        $cx = [int]($minX + ($wTot / 2.0))
        $cy = [int]($minY + ($hTot / 2.0))
        $cleanLine = ($line.Text -replace '[\x00-\x1F]', ' ').Trim()

        $items += [PSCustomObject]@{
          Name = [string]$cleanLine
          ClassName = "Text"
          X = [int]$minX
          Y = [int]$minY
          W = $wTot
          H = $hTot
          Cx = $cx
          Cy = $cy
          Words = $wordList
        }
      }

      if ($CustomFlag -eq 0 -and $imgFile -and (Test-Path $imgFile)) { Remove-Item $imgFile -Force -ErrorAction SilentlyContinue }

      $payload = [PSCustomObject]@{
        width = [int]([math]::Round($decoder.PixelWidth / $ocrScale))
        height = [int]([math]::Round($decoder.PixelHeight / $ocrScale))
        items = $items
      }

      $payload | ConvertTo-Json -Compress -Depth 4
    `;

    const psFile = path.join(os.tmpdir(), "meera_ocr_scan_v2.ps1");
    writeCachedPsScript(psFile, psBody);

    return new Promise((resolve) => {
      const child = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", psFile,
        "-ImgFile", tempCapture,
        "-CustomFlag", isCustom ? "1" : "0"
      ], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let settled = false;
      const cleanupTemp = () => {
        if (!isCustom) {
          try { fs.unlinkSync(tempCapture); } catch {}
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        cleanupTemp();
        resolve({ ok: false, elements: [], width: 1920, height: 1080, result: "OCR scan timed out." });
      }, 12000);
      child.stdout.on("data", d => { stdout += d.toString(); });
      child.on("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupTemp();
        try {
          const sanitized = stdout.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
          const parsed = JSON.parse(sanitized.trim());
          const rawItems = Array.isArray(parsed.items) ? parsed.items : (parsed.items ? [parsed.items] : []);
          const imgWidth = Number(parsed.width || 1920);
          const imgHeight = Number(parsed.height || 1080);

          const formatted: DetectedScreenElement[] = rawItems.map((it: any, idx: number) => {
            const rawWords = Array.isArray(it.Words) ? it.Words : (it.Words ? [it.Words] : []);
            const words: ScreenWord[] = rawWords.map((w: any) => ({
              text: String(w.Text || ""),
              cx: Math.round(Number(w.Cx || 0)),
              cy: Math.round(Number(w.Cy || 0)),
              bounds: {
                x: Math.round(Number(w.X || 0)),
                y: Math.round(Number(w.Y || 0)),
                width: Math.round(Number(w.W || 0)),
                height: Math.round(Number(w.H || 0))
              }
            }));

            return {
              id: idx + 1,
              name: String(it.Name || ""),
              type: String(it.ClassName || "Text"),
              cx: Math.round(Number(it.Cx || 0)),
              cy: Math.round(Number(it.Cy || 0)),
              bounds: {
                x: Math.round(Number(it.X || 0)),
                y: Math.round(Number(it.Y || 0)),
                width: Math.round(Number(it.W || 0)),
                height: Math.round(Number(it.H || 0))
              },
              words
            };
          });

          const grouped = this.groupElementsIntoRows(formatted);
          resolve({
            ok: true,
            elements: grouped,
            width: imgWidth,
            height: imgHeight,
            result: `Discovered ${grouped.length} screen elements via Windows Native OCR.`
          });
        } catch {
          resolve({
            ok: true,
            elements: [],
            width: 1920,
            height: 1080,
            result: "No screen elements discovered."
          });
        }
      });
      child.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupTemp();
        resolve({ ok: false, elements: [], width: 1920, height: 1080, result: "Scanner failed." });
      });
    });
  }

  public resolveTarget(
    elements: DetectedScreenElement[],
    target: string,
    ordinal?: string
  ): TargetResolution {
    const rawOrd = (ordinal || "").toLowerCase().trim();
    const rawTgt = (target || "").toLowerCase().trim();

    // 1. Ordinal resolution
    if (rawOrd) {
      if (rawOrd === "last") {
        const lastEl = elements.filter(e => e.is_bullet_target).pop() || elements[elements.length - 1];
        if (lastEl) return { found: true, element: lastEl, cx: lastEl.cx, cy: lastEl.cy, strategy: "ordinal_last" };
      }

      const ordMap: Record<string, string> = {
        "1st": "first", "first": "first", "1": "first",
        "2nd": "second", "second": "second", "2": "second",
        "3rd": "third", "third": "third", "3": "third",
        "4th": "fourth", "fourth": "fourth", "4": "fourth",
        "5th": "fifth", "fifth": "fifth", "5": "fifth"
      };
      const normalizedOrd = ordMap[rawOrd] || rawOrd;
      const matched = elements.find(e => e.ordinal === normalizedOrd && e.is_bullet_target) || elements.find(e => e.ordinal === normalizedOrd);
      if (matched) return { found: true, element: matched, cx: matched.cx, cy: matched.cy, strategy: "ordinal" };
    }

    if (!rawTgt) return { found: false };

    // Match positional ordinal phrases only ("first", "1st result", "last item") — never labels like "First Name" or "Last Modified".
    if (/^(?:the\s+)?(?:first|1st)(?:\s+(?:one|item|link|result|tab|option|row|button))?$/i.test(rawTgt)) return this.resolveTarget(elements, "", "first");
    if (/^(?:the\s+)?(?:second|2nd)(?:\s+(?:one|item|link|result|tab|option|row|button))?$/i.test(rawTgt)) return this.resolveTarget(elements, "", "second");
    if (/^(?:the\s+)?(?:third|3rd)(?:\s+(?:one|item|link|result|tab|option|row|button))?$/i.test(rawTgt)) return this.resolveTarget(elements, "", "third");
    if (/^(?:the\s+)?last(?:\s+(?:one|item|link|result|tab|option|row|button))?$/i.test(rawTgt)) return this.resolveTarget(elements, "", "last");

    // OCR returns visible labels (for example "Save"), while the model often
    // describes the control as "Save button" or "Settings tab". Strip those
    // semantic hints before matching the pixels, otherwise valid OCR labels
    // are rejected even though the requested control is clearly visible.
    const matchTgt = rawTgt
      .replace(/\b(button|btn|link|tab|checkbox|check box|radio button|radio|menu item|menu|input|text box|textbox|edit field|dropdown|drop down|combo box|combobox)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    const normTgt = normalizeText(matchTgt || rawTgt);
    const phonTgt = phoneticKey(matchTgt || rawTgt);
    if (!normTgt) return { found: false };
    const tgtTokens = normTgt.split(" ").filter(w => w.length > 1);
    const phonTokens = tgtTokens.map(phoneticKey).filter(Boolean);

    // Strategy A: Exact or phonetic word match (highest precision - clicks exact word center)
    for (const el of elements) {
      if (el.words && el.words.length > 0) {
        for (const w of el.words) {
          const wNorm = normalizeText(w.text);
          const wPhon = phoneticKey(w.text);
          if (!wNorm) continue;
          if (wNorm === normTgt || (phonTgt && wPhon === phonTgt)) {
            return { found: true, element: el, cx: w.cx, cy: w.cy, strategy: "exact_word", word: w.text, score: 1.0 };
          }
        }
      }
    }

    // Strategy B: Exact line match
    for (const el of elements) {
      const elNorm = normalizeText(el.name);
      const elPhon = phoneticKey(el.name);
      if (!elNorm) continue;
      if (elNorm === normTgt || (phonTgt && elPhon === phonTgt)) {
        return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "exact_line", score: 0.98 };
      }
    }

    // Strategy C: Multi-token match (if target has multiple words like "Saurabh Dhara", find line containing all words)
    if (phonTokens.length > 1) {
      for (const el of elements) {
        const elPhon = phoneticKey(el.name);
        if (!elPhon) continue;
        if (phonTokens.every(pw => elPhon.includes(pw))) {
          if (el.words && el.words.length > 0) {
            const firstWord = el.words.find(w => phonTokens.some(pw => phoneticKey(w.text).includes(pw)));
            if (firstWord) {
              return { found: true, element: el, cx: firstWord.cx, cy: firstWord.cy, strategy: "multi_token_word", word: firstWord.text, score: 0.94 };
            }
          }
          return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "multi_token_line", score: 0.92 };
        }
      }
    }

    // Strategy D: Substring match on element name or words
    for (const el of elements) {
      const elNorm = normalizeText(el.name);
      const elPhon = phoneticKey(el.name);
      if (!elNorm) continue;
      if (elNorm.includes(normTgt) || (phonTgt && elPhon.includes(phonTgt))) {
        if (rawTgt.includes("bullet") || rawTgt.includes("check") || rawTgt.includes("point") || rawTgt.includes("tick") || rawTgt.includes("radio")) {
          const rowItems = elements.filter(e => e.row === el.row);
          const leftmost = rowItems.find(e => e.is_bullet_target);
          if (leftmost) return { found: true, element: leftmost, cx: leftmost.cx, cy: leftmost.cy, strategy: "bullet_target", score: 0.90 };
        }
        if (el.words && el.words.length > 0) {
          const matchedW = el.words.find(w => {
            const wN = normalizeText(w.text);
            const wP = phoneticKey(w.text);
            if (!wN) return false;
            return normTgt.includes(wN) || (phonTgt && phonTgt.includes(wP)) || wN.includes(normTgt) || (phonTgt && wP.includes(phonTgt));
          });
          if (matchedW) {
            return { found: true, element: el, cx: matchedW.cx, cy: matchedW.cy, strategy: "sub_word_center", word: matchedW.text, score: 0.89 };
          }
        }
        return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "sub_line", score: 0.88 };
      }
    }

    // Strategy D.5: Bilingual (Devanagari <-> Roman) Fuzzy Similarity Match
    let bestSimEl: DetectedScreenElement | undefined;
    let bestSimScore = 0;
    for (const el of elements) {
      if (!el.name) continue;
      const sc = bilingualSimilarityScore(matchTgt || rawTgt, el.name);
      if (sc > bestSimScore) {
        bestSimScore = sc;
        bestSimEl = el;
      }
    }
    if (bestSimEl && bestSimScore >= 0.72) {
      return { found: true, element: bestSimEl, cx: bestSimEl.cx, cy: bestSimEl.cy, strategy: "ocr_bilingual_similarity", score: bestSimScore };
    }

    // Strategy E: Any significant token match (length >= 4)
    if (tgtTokens.length > 1) {
      for (const pw of phonTokens) {
        if (pw.length >= 4) {
          for (const el of elements) {
            const elPhon = phoneticKey(el.name);
            if (elPhon.includes(pw)) {
              if (el.words && el.words.length > 0) {
                const matchedW = el.words.find(w => phoneticKey(w.text).includes(pw));
                if (matchedW) {
                  return { found: true, element: el, cx: matchedW.cx, cy: matchedW.cy, strategy: "token_word_center", word: matchedW.text, score: 0.65 };
                }
              }
              return { found: true, element: el, cx: el.cx, cy: el.cy, strategy: "token_line", score: 0.62 };
            }
          }
        }
      }
    }

    return { found: false };
  }

  public async findTextInImage(imagePath: string, targetText: string): Promise<{
    found: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    cx?: number;
    cy?: number;
    matchedText?: string;
    strategy?: string;
    word?: string;
  }> {
    const scan = await this.getScreenElements(imagePath);
    if (!scan.ok || scan.elements.length === 0) {
      return { found: false };
    }
    const match = this.resolveTarget(scan.elements, targetText);
    if (!match.found || match.cx === undefined || match.cy === undefined) {
      return { found: false };
    }
    return {
      found: true,
      x: match.element?.bounds.x,
      y: match.element?.bounds.y,
      width: match.element?.bounds.width,
      height: match.element?.bounds.height,
      cx: match.cx,
      cy: match.cy,
      matchedText: match.element?.name,
      strategy: match.strategy,
      word: match.word
    };
  }

  public async extractAllTextFromImage(imagePath: string): Promise<{ ok: boolean; text?: string; count?: number; error?: string }> {
    try {
      const scan = await this.getScreenElements(imagePath);
      if (!scan.ok) {
        return { ok: false, error: scan.result || "Failed to scan image." };
      }
      const lines = scan.elements.map(e => e.name).filter(Boolean);
      return { ok: true, text: lines.join("\n"), count: lines.length };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  }

  /** Runs a WinRT Windows.Media.Ocr PowerShell script using shared Await / Ocr-Stream helpers. */
  private runWinRtOcrScript(
    bodyScript: string,
    pagesProcessed: number,
    emptyError: string
  ): Promise<{ ok: boolean; text?: string; pagesProcessed?: number; error?: string }> {
    const psScript = `
      $ProgressPreference = 'SilentlyContinue'
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
      [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
      [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
      [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
      [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
      [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
      [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null

      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod
      })[0]
      $asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and -not $_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
      })[0]

      function Await($winRtTask, $resultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
        $netTask = $asTask.Invoke($null, @($winRtTask))
        $netTask.Wait(-1) | Out-Null
        return $netTask.Result
      }

      function AwaitAction($winRtAction) {
        $netTask = $asTaskAction.Invoke($null, @($winRtAction))
        $netTask.Wait(-1) | Out-Null
      }

      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if (-not $engine) {
        $lang = [Windows.Globalization.Language]::new("en-US")
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      }

      function Read-StreamOcr($stream) {
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocrResult = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
        return $ocrResult.Text
      }

      $allText = @()
      ${bodyScript}

      if ($allText.Count -gt 0) {
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        Write-Output ($allText -join [Environment]::NewLine)
      }
    `;

    const psFile = path.join(os.tmpdir(), `meera_winrt_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ps1`);
    try {
      fs.writeFileSync(psFile, psScript.trim(), "utf8");
    } catch (wErr: any) {
      return Promise.resolve({ ok: false, error: wErr?.message || String(wErr) });
    }

    return new Promise((resolve) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      const cleanupPs = () => { try { fs.unlinkSync(psFile); } catch {} };
      const timeoutMs = Math.max(15000, Math.min(120000, (Number(pagesProcessed) || 1) * 8000));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        cleanupPs();
        resolve({ ok: false, error: `WinRT OCR timed out after ${Math.round(timeoutMs / 1000)}s.` });
      }, timeoutMs);

      child.stdout.on("data", d => { stdout += d.toString(); });
      child.stderr.on("data", d => { stderr += d.toString(); });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupPs();
        if (code === 0 && stdout.trim().length > 0) {
          resolve({ ok: true, text: stdout.trim(), pagesProcessed });
        } else {
          resolve({ ok: false, error: stderr.trim() || emptyError });
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupPs();
        resolve({ ok: false, error: err.message });
      });
    });
  }

  public async ocrScannedPdf(pdfPath: string, maxPages: number = 10): Promise<{ ok: boolean; text?: string; pagesProcessed?: number; error?: string }> {
    const p = path.resolve(pdfPath);
    if (!fs.existsSync(p)) return { ok: false, error: `PDF file not found: '${p}'` };

    const safePdfPath = p.replace(/'/g, "''");
    const body = `
      [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
      $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${safePdfPath}')) ([Windows.Storage.StorageFile])
      $pdf = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
      $total = [Math]::Min($pdf.PageCount, ${maxPages})
      for ($i = 0; $i -lt $total; $i++) {
        $page = $pdf.GetPage($i)
        $renderOpts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
        $renderOpts.DestinationWidth = [uint32]([Math]::Max(1600, [int]($page.Size.Width * 2)))
        $memStream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        try {
          AwaitAction ($page.RenderToStreamAsync($memStream, $renderOpts))
          $memStream.Seek(0)
          $txt = Read-StreamOcr $memStream
          if ($txt) {
            $allText += "--- Page $($i+1) ---"
            $allText += $txt
          }
        } finally {
          if ($memStream) { $memStream.Dispose() }
        }
      }
    `;
    return this.runWinRtOcrScript(body, maxPages, "No text could be extracted via OCR from this PDF.");
  }

  /** Runs batch Windows.Media.Ocr over an ordered list of image files in one PowerShell process. */
  public async ocrImages(items: Array<{ label: string; imagePath: string }>): Promise<{ ok: boolean; text?: string; pagesProcessed?: number; error?: string }> {
    if (!items || items.length === 0) return { ok: false, error: "No images provided for OCR." };
    const entriesLiteral = items
      .map((it) => `@{ label = '${it.label.replace(/'/g, "''")}'; path = '${path.resolve(it.imagePath).replace(/'/g, "''")}' }`)
      .join(", ");

    const body = `
      $items = @(${entriesLiteral})
      foreach ($it in $items) {
        if (-not (Test-Path $it.path)) { continue }
        $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($it.path)) ([Windows.Storage.StorageFile])
        $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        try {
          $txt = Read-StreamOcr $stream
          if ($txt) {
            $allText += "--- $($it.label) ---"
            $allText += $txt
          }
        } finally {
          if ($stream) { $stream.Dispose() }
        }
      }
    `;
    return this.runWinRtOcrScript(body, items.length, "No text could be extracted via OCR from these slide images.");
  }
}
