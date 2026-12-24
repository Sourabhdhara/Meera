import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BaseTool } from "../base";

export class LaunchAppTool extends BaseTool {
  name = "launch_application";
  description = "Launches an application by name, executable, or protocol (e.g. 'notepad', 'calc', 'chrome', 'spotify', 'zcode', 'vscode', 'settings', 'terminal').";

  async run(args: { app_name: string }) {
    const res = this.system.launch(args.app_name);
    if (!res.ok) this.fail(res.error || "Launch failed");
    return { result: res.result || `Launched ${args.app_name}` };
  }
}

export class CloseAppTool extends BaseTool {
  name = "close_application";
  description = "Closes or terminates a running application, program, File Explorer, or desktop window by name (e.g. 'file explorer', 'explorer', 'control panel', 'chrome', 'notepad', 'edge', 'settings', 'zcode').";

  async run(args: { app_name: string }) {
    const res = await this.system.killProcess(args.app_name);
    if (!res.ok) this.fail(res.error || `Could not find or close '${args.app_name}'`);
    return { result: res.result };
  }
}

export class FindInstalledAppTool extends BaseTool {
  name = "find_installed_application";
  description = "Live-checks whether an application, game, or program is currently installed on the computer. Always performs a fresh query of Windows Start Menu (Get-StartApps) and Uninstall Registry.";

  async run(args: { app_name: string }) {
    const res = await this.system.findInstalledAppAsync(args.app_name);
    return {
      result: res.summary,
      installed: res.found,
      count: res.count,
      matches: res.matches
    };
  }
}

export class UninstallAppTool extends BaseTool {
  name = "uninstall_application";
  description = "Uninstalls an installed Windows Store/UWP app by resolving its display name to the exact PackageFamilyName (never wildcard-guessing) and live-verifies removal, or launches the official Win32 uninstaller.";

  async run(args: { app_name: string }) {
    const res = await this.system.uninstallApplication(args.app_name);
    if (!res.ok) this.fail(res.error || `Could not uninstall '${args.app_name}'.`);
    return {
      result: res.result,
      app: res.app,
      method: res.method,
      verified_removed: res.verified_removed,
      ...(res.package_family_name ? { package_family_name: res.package_family_name } : {})
    };
  }
}

export class ListRunningAppsTool extends BaseTool {
  name = "list_running_applications";
  description = "Lists currently running user-facing desktop applications with process names, PIDs, window titles, and RAM usage.";

  async run(args: { filter?: string }) {
    const res = await this.system.listRunningApplications(args.filter);
    return { result: res.applications, count: res.count };
  }
}

export class GetProcessDetailsTool extends BaseTool {
  name = "get_process_details";
  description = "Retrieves deep diagnostic details for a running process: PID, executable path, memory (MB), CPU %, creation time, status, and open window titles.";

  async run(args: { name_or_pid: string }) {
    const res = await this.system.getProcessDetails(args.name_or_pid);
    if (!res.ok) this.fail(res.error || "Process inspection failed");
    return { result: res.result };
  }
}

export class ControlMediaTool extends BaseTool {
  name = "control_media_playback";
  description = "Controls playback only: play/resume, pause, next video/track, previous video/track, or stop. Never use this tool for volume changes.";

  async run(args: { action: string }) {
    const res = await this.system.controlMedia(args.action);
    if (!res.ok) this.fail(res.result || "Media playback action failed");
    return { result: res.result };
  }
}

export class EmptyRecycleBinTool extends BaseTool {
  name = "empty_recycle_bin";
  description = "Empties the Windows Recycle Bin to permanently free up disk space.";

  async run() {
    const res = await this.system.emptyRecycleBin();
    if (!res.ok) this.fail(res.result || "Failed to empty Recycle Bin");
    return { result: res.result };
  }
}

export class LockWorkstationTool extends BaseTool {
  name = "lock_workstation";
  description = "Locks the Windows computer workstation immediately, returning to the lock screen.";

  async run() {
    const res = this.system.lockWorkstation();
    return { result: res.result };
  }
}

export class OpenPathOrFileTool extends BaseTool {
  name = "open_path_or_file";
  description = "Opens a file, document, or directory in its default Windows associated program, or inside Notepad safely without executing scripts when open_in_notepad=true (always set open_in_notepad=true when viewing .bat, .cmd, .ps1, or code files in Notepad).";

  async run(args: { path: string; open_in_notepad?: boolean }) {
    if (!args?.path) this.fail("Path is required.");
    // Safety guard: open_path_or_file is strictly for local files/directories.
    // If model attempts to pass an HTTP/HTTPS URL, route safely to web browser opener or reject
    if (/^https?:\/\//i.test(args.path)) {
      console.warn(`[Security Guard] Blocked attempt by model to open web URL '${args.path}' via open_path_or_file without explicit user command.`);
      throw new Error(`'${args.path}' is a web URL, not a local file or directory. To open web links, user confirmation is required.`);
    }
    const res = this.system.openPathOrFile(args.path, Boolean(args?.open_in_notepad));
    if (!res.ok) {
      throw new Error(res.error || `Failed to open '${args.path}'`);
    }
    return { result: res.result, path: res.path };
  }
}

export class GetVolumeTool extends BaseTool {
  name = "get_system_volume";
  description = "Gets the current Windows master audio volume level (0-100) and mute status.";

  async run() {
    const res = await this.system.getVolume();
    if (!res.ok) this.fail(res.result || "Failed reading system volume");
    return { result: res.result, volume: res.volume, is_muted: res.is_muted };
  }
}

export class AdjustVolumeTool extends BaseTool {
  name = "adjust_system_volume";
  description = "ONLY changes Windows master volume. Use only for explicit volume/loudness requests; direction must be exactly up or down. Never use for play, pause, resume, next, or previous media commands.";

  async run(args: { delta?: number; direction?: string; amount?: number }) {
    let delta = typeof args?.delta === "number" ? args.delta : 0;
    if (!delta) {
      const dir = (args?.direction || "").toLowerCase().trim();
      const amt = Math.abs(typeof args?.amount === "number" ? args.amount : 10);
      if (dir === "down" || dir === "decrease" || dir === "lower" || dir === "softer") {
        delta = -amt;
      } else if (dir === "up" || dir === "increase" || dir === "higher" || dir === "louder") {
        delta = amt;
      } else {
        // Never turn an unrelated intent such as "pause" or "next" into a
        // volume decrease. The old fallback made media misclassification
        // silently change the system volume.
        this.fail(`Unknown volume direction '${args?.direction}'. Use up or down.`);
      }
    }
    const res = await this.system.adjustVolume(delta);
    if (!res.ok) this.fail(res.result || "Failed adjusting system volume");
    return { result: res.result, previous_volume: res.previous_volume, new_volume: res.new_volume };
  }
}

export class SetVolumeTool extends BaseTool {
  name = "set_system_volume";
  description = "Sets the master Windows audio volume level between 0 and 100 percent.";

  async run(args: { level?: number; volume?: number }) {
    const lvl = typeof args?.level === "number" ? args.level : (typeof args?.volume === "number" ? args.volume : 50);
    const res = await this.system.setVolume(lvl);
    if (!res.ok) this.fail(res.result || "Failed setting system volume");
    return { result: res.result, volume: res.volume };
  }
}

export class ToggleMuteTool extends BaseTool {
  name = "toggle_audio_mute";
  description = "Mutes or unmutes the master Windows audio.";

  async run(args: { mute?: boolean }) {
    const res = await this.system.toggleMute(args.mute !== undefined ? Boolean(args.mute) : true);
    if (!res.ok) this.fail(res.result || "Failed toggling mute");
    return { result: res.result };
  }
}

export class SystemStatusTool extends BaseTool {
  name = "get_system_status";
  description = "Checks the system hardware health metrics including real-time CPU current clock speed vs base clock speed (in GHz), CPU load %, RAM usage, battery percent, and OS.";

  async run() {
    return { result: await this.system.getMetrics() };
  }
}

export class EnableAutoStartTool extends BaseTool {
  name = "enableAutoStart";
  description = "Enables Meera to launch automatically on Windows boot.";

  async run() {
    const appRoot = process.env.MEERA_APP_ROOT || process.cwd();
    const vbsLauncher = path.join(appRoot, "Launch_MEERA.vbs");
    const electronMain = path.join(appRoot, "electron", "main.cjs");

    let launchCommand: string;
    if (fs.existsSync(vbsLauncher)) {
      launchCommand = `wscript.exe "${vbsLauncher}" --startup`;
    } else if (fs.existsSync(electronMain) && process.execPath.toLowerCase().endsWith("electron.exe")) {
      launchCommand = `"${process.execPath}" "${electronMain}"`;
    } else {
      launchCommand = `"${process.execPath}"`;
    }

    const escaped = launchCommand.replace(/'/g, "''");
    const ps = [
      `$ErrorActionPreference = 'Stop'`,
      `$runPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'`,
      `if (-not (Test-Path $runPath)) { New-Item -Path $runPath -Force | Out-Null }`,
      `Set-ItemProperty -Path $runPath -Name 'MEERA' -Value '${escaped}'`,
      // Clear any prior Task Manager disabled override if present (checking first avoids exit code 1 when absent).
      `$approvedPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'`,
      `if ((Test-Path $approvedPath) -and ($null -ne (Get-ItemProperty -Path $approvedPath -Name 'MEERA' -ErrorAction SilentlyContinue))) { Remove-ItemProperty -Path $approvedPath -Name 'MEERA' }`,
      `exit 0`
    ].join("; ");

    const res = await this.system.runPowerShell(ps);
    if (!res.ok) this.fail(res.stderr || "Failed to write Windows startup registry entry.");
    return { ok: true, result: "Auto-start enabled in Windows registry.", command: launchCommand };
  }
}

export class DisableAutoStartTool extends BaseTool {
  name = "disableAutoStart";
  description = "Disables Meera automatic startup on Windows boot.";

  async run() {
    const ps = [
      `$ErrorActionPreference = 'Stop'`,
      `foreach ($regPath in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run')) {`,
      `  if ((Test-Path $regPath) -and ($null -ne (Get-ItemProperty -Path $regPath -Name 'MEERA' -ErrorAction SilentlyContinue))) { Remove-ItemProperty -Path $regPath -Name 'MEERA' }`,
      `}`,
      `exit 0`
    ].join("; ");
    const res = await this.system.runPowerShell(ps);
    if (!res.ok) this.fail(res.stderr || "Failed to remove Windows startup registry entry.");
    return { ok: true, result: "Auto-start disabled in Windows registry." };
  }
}

export class InspectRuntimeLogsTool extends BaseTool {
  name = "inspect_runtime_logs";
  description = "Reads recent runtime error logs (errors.log) and recent tool execution history (commands.log) from MEERA's logs directory to diagnose failures.";

  async run(args: { lines?: number }) {
    const count = Math.max(5, Math.min(80, Number(args?.lines) || 25));
    const dataDir = process.env.MEERA_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "MEERA");
    const logsDir = path.join(dataDir, "logs");
    const tail = (fileName: string): string[] => {
      const p = path.join(logsDir, fileName);
      if (!fs.existsSync(p)) return [];
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean);
      return lines.slice(-count);
    };
    return {
      logs_dir: logsDir,
      recent_errors: tail("errors.log"),
      recent_commands: tail("commands.log")
    };
  }
}

export class RestartMeeraTool extends BaseTool {
  name = "restart_meera";
  description = "Permanently built-in self-restart tool that cleanly restarts ONLY the MEERA application (never reboots Windows).";

  async run() {
    const launchedByElectron = process.env.MEERA_LAUNCHED_BY === "electron";
    const appRoot = process.env.MEERA_APP_ROOT || process.cwd();

    setTimeout(() => {
      try {
        if (launchedByElectron) {
          process.stdout.write("\n__MEERA_RESTART_APP__\n");
          setTimeout(() => process.exit(0), 2500).unref();
          return;
        }
        const electronExe = path.join(appRoot, "node_modules", "electron", "dist", "electron.exe");
        const electronMain = path.join(appRoot, "electron", "main.cjs");
        if (fs.existsSync(electronExe) && fs.existsSync(electronMain)) {
          const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
          delete cleanEnv.ELECTRON_RUN_AS_NODE;
          const child = spawn(electronExe, [electronMain], {
            cwd: appRoot,
            env: cleanEnv,
            detached: true,
            stdio: "ignore",
            windowsHide: false
          });
          child.unref();
        } else {
          const entry = process.argv[1] || path.join(appRoot, "dist", "server.cjs");
          const child = spawn(process.execPath, [entry], {
            cwd: appRoot,
            env: process.env,
            detached: true,
            stdio: "ignore",
            windowsHide: true
          });
          child.unref();
        }
      } catch (err: any) {
        console.error("[RestartMeeraTool] Failed spawning relaunch:", err?.message || err);
      }
      setTimeout(() => process.exit(0), 150).unref();
    }, 380).unref();

    return {
      ok: true,
      restarting: true,
      mode: launchedByElectron ? "electron_relaunch" : "standalone_respawn",
      message: "MEERA restart triggered cleanly. Tell the user in 1 short sentence that you are restarting now and will be back in a moment."
    };
  }
}

