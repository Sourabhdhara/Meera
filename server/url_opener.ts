import { spawn } from "child_process";

const IGNORED_AUTH_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "www.googleapis.com",
  "support.google.com",
  "developers.google.com",
  "docs.github.com",
  "npmjs.com",
  "avatars.githubusercontent.com"
]);

/**
 * Extracts a single actionable OAuth/login URL from MCP output, error text, or stderr.
 * Ignores OAuth scope identifier URIs, post-auth success summaries, and docs/help links.
 */
export function extractOAuthUrl(rawText: string, options?: { isError?: boolean; requireAuthContext?: boolean }): string | null {
  const text = String(rawText || "");
  const textWithoutUrls = text.replace(/https?:\/\/[^\s"'<>()`\]]+/gi, " ");
  if (
    !text ||
    /granted\s+scopes?\s*[:=]/i.test(textWithoutUrls) ||
    /authorization (?:complete|successful)|authenticated successfully|using saved credentials/i.test(text)
  ) {
    return null;
  }

  const hasAuthIntent = /(?:auth(?:entication|orize|orization)?\s+required|awaiting_authentication|visiting\s+this\s+url|please\s+(?:sign[\s-]+in|log[\s-]+in|authorize)|visit\s+.*to\s+(?:authorize|connect)|token\s+expired|auth_?url|open\s+(?:this\s+)?url\s+(?:in\s+.*)?to\s+(?:auth|authorize|sign|log|connect)|sign[\s-]+in|log[\s-]+in|oauth)/i.test(text);
  if (options?.requireAuthContext !== false && !hasAuthIntent && !options?.isError) {
    return null;
  }

  const urls = text.match(/https?:\/\/[^\s"'<>()`\]]+/gi) || [];
  for (const raw of urls) {
    const cleanUrl = raw.replace(/[.,;:!?`\]]+$/, "");
    let host = "";
    try {
      host = new URL(cleanUrl).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (!host || IGNORED_AUTH_HOSTS.has(host) || /github\.com\/.*\/issues/i.test(cleanUrl)) {
      continue;
    }
    if (hasAuthIntent || /(?:oauth|authorize|signin|login|consent|device)/i.test(cleanUrl) || options?.requireAuthContext === false) {
      return cleanUrl;
    }
  }
  return null;
}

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
    const child = spawn("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${psUrl}'`], {
      detached: true,
      windowsHide: true,
      stdio: "ignore"
    });
    child.on("error", () => {});
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } else {
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  }
}
