import { spawn } from "child_process";

/**
 * Opens an external http(s) URL in the user's default browser cleanly.
 * When running under Electron, delegates to Electron's main process `shell.openExternal`
 * via a stdout control line so long OAuth URLs and `&` query params work reliably
 * even from hidden background processes before any renderer WebSocket connects.
 */
export function openExternalUrl(rawUrl: string): void {
  const url = String(rawUrl || "").trim();
  if (!/^https?:\/\//i.test(url)) return;

  if (process.env.MEERA_LAUNCHED_BY === "electron") {
    try {
      process.stdout.write(`__MEERA_OPEN_URL__:${url}\n`);
      return;
    } catch {
      // Fallback to OS launcher below if stdout pipe is unavailable
    }
  }

  if (process.platform === "win32") {
    const psUrl = url.replace(/'/g, "''");
    spawn("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${psUrl}'`], {
      detached: true,
      windowsHide: true,
      stdio: "ignore"
    }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}
