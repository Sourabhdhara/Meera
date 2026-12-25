import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { bilingualSimilarityScore, normalizeText } from "./text_match";

// ---------------------------------------------------------------------------
// BrowserEngine (OpenUltron-Inspired Persistent Interactive Browser Control)
// Controls a visible, login-persistent Chromium/Edge browser via puppeteer-core
// CDP/DOM + supports switching tabs in the user's already-open Chrome/Edge.
// ---------------------------------------------------------------------------

export interface BrowserInteractiveElement {
  id: number;
  tag: string;
  role: string;
  name: string;
  type?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  cx: number;
  cy: number;
  inViewport: boolean;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

const RISKY_BROWSER_ACTION_RX =
  /\b(?:buy\s+now|pay\s+now|place\s+order|complete\s+purchase|checkout|confirm\s+payment|transfer\s+money|send\s+money|delete\s+forever|permanently\s+delete|remove\s+account|delete\s+account|sign\s+out|log\s*out|unsubscribe)\b/i;

const PASSWORD_FIELD_RX = /\b(?:password|passcode|passwd|pin|cvv|cvc)\b/i;

function findBrowserExecutable(): string | null {
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function getProfileDir(): string {
  const base = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const dir = path.join(base, "MEERA", "browser-profile");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function normalizeBrowserUrl(raw: string): string {
  const clean = String(raw || "").trim();
  if (!clean) return "https://www.google.com";
  if (/^https?:\/\//i.test(clean)) return clean;
  if (/^(?:file|javascript|data|vbscript|chrome|edge|about):/i.test(clean)) {
    throw new Error(`Unsafe or unsupported URL scheme in '${clean}'. Use http:// or https://.`);
  }
  const shortcuts: Record<string, string> = {
    google: "https://www.google.com",
    youtube: "https://www.youtube.com",
    github: "https://github.com",
    gmail: "https://mail.google.com",
    whatsapp: "https://web.whatsapp.com",
    chatgpt: "https://chatgpt.com",
    gemini: "https://gemini.google.com",
    amazon: "https://www.amazon.in",
    flipkart: "https://www.flipkart.com",
    instagram: "https://www.instagram.com",
    linkedin: "https://www.linkedin.com",
    reddit: "https://www.reddit.com",
    x: "https://x.com",
    twitter: "https://x.com"
  };
  const low = clean.toLowerCase();
  if (shortcuts[low]) return shortcuts[low];
  if (!clean.includes(".") && /\s/.test(clean)) {
    return `https://www.google.com/search?q=${encodeURIComponent(clean)}`;
  }
  if (!clean.includes(".")) {
    return `https://www.${clean}.com`;
  }
  return `https://${clean}`;
}

export class BrowserEngine {
  private browser: Browser | null = null;
  private activePage: Page | null = null;
  private isAttachedExternal = false;
  private launchingPromise: Promise<Page> | null = null;

  private async tryAttachDebugChrome(): Promise<Browser | null> {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 380);
      const res = await fetch("http://127.0.0.1:9222/json/version", { signal: controller.signal }).finally(() => clearTimeout(t));
      if (!res.ok) return null;
      return await puppeteer.connect({ browserURL: "http://127.0.0.1:9222", defaultViewport: null });
    } catch {
      return null;
    }
  }

  private async pickValidPage(br: Browser): Promise<Page> {
    if (this.activePage && !this.activePage.isClosed()) {
      return this.activePage;
    }
    const pages = (await br.pages()).filter((p) => !p.isClosed());
    if (pages.length > 0) {
      const nonBlank = pages.find((p) => {
        const u = p.url();
        return u && u !== "about:blank" && !u.startsWith("chrome://");
      });
      this.activePage = nonBlank || pages[0];
      return this.activePage;
    }
    this.activePage = await br.newPage();
    return this.activePage;
  }

  public async ensurePage(): Promise<Page> {
    if (this.browser && this.browser.connected) {
      return this.pickValidPage(this.browser);
    }
    if (this.launchingPromise) return this.launchingPromise;

    this.launchingPromise = (async () => {
      try {
        const attached = await this.tryAttachDebugChrome();
        if (attached) {
          this.browser = attached;
          this.isAttachedExternal = true;
          return this.pickValidPage(attached);
        }

        const exe = findBrowserExecutable();
        if (!exe) {
          throw new Error("Could not locate Microsoft Edge, Google Chrome, or Brave on this PC.");
        }

        this.browser = await puppeteer.launch({
          executablePath: exe,
          userDataDir: getProfileDir(),
          headless: false,
          defaultViewport: null,
          args: [
            "--start-maximized",
            "--disable-blink-features=AutomationControlled",
            "--no-first-run",
            "--no-default-browser-check"
          ]
        });
        this.isAttachedExternal = false;
        this.browser.on("disconnected", () => {
          this.browser = null;
          this.activePage = null;
        });
        return this.pickValidPage(this.browser);
      } finally {
        this.launchingPromise = null;
      }
    })();

    return this.launchingPromise;
  }

  public async listTabs(): Promise<BrowserTabInfo[]> {
    if (!this.browser || !this.browser.connected) return [];
    const pages = (await this.browser.pages()).filter((p) => !p.isClosed());
    const out: BrowserTabInfo[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      let title = "";
      try { title = (await p.title()).trim(); } catch {}
      out.push({
        index: i + 1,
        title: title || p.url(),
        url: p.url(),
        active: p === this.activePage
      });
    }
    return out;
  }

  public async open(rawUrl: string, newTab = false): Promise<{ ok: boolean; title: string; url: string; result: string }> {
    const targetUrl = normalizeBrowserUrl(rawUrl);
    const page = await this.ensurePage();
    const targetPage = newTab && this.browser ? await this.browser.newPage() : page;
    this.activePage = targetPage;

    try {
      await targetPage.bringToFront();
    } catch {}

    let navError = "";
    await targetPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 }).catch((err: any) => {
      navError = err?.message || String(err || "");
    });
    await new Promise((r) => setTimeout(r, 450));
    const title = await targetPage.title().catch(() => targetUrl);
    const finalUrl = targetPage.url();
    if (navError && (finalUrl === "about:blank" || /^chrome-error:/i.test(finalUrl))) {
      return {
        ok: false,
        title,
        url: finalUrl,
        result: `Failed to load "${targetUrl}": ${navError}`
      };
    }
    return {
      ok: true,
      title,
      url: finalUrl,
      result: `Opened "${title}" (${finalUrl}) in MEERA Browser. Call browser_read to inspect interactive buttons, inputs, and page text.`
    };
  }

  public async read(opts?: { includeAxTree?: boolean; maxTextChars?: number; maxElements?: number }): Promise<{
    ok: boolean;
    title: string;
    url: string;
    tabs: BrowserTabInfo[];
    elements: BrowserInteractiveElement[];
    axTree?: string;
    text: string;
    result: string;
  }> {
    const page = await this.ensurePage();
    try { await page.bringToFront(); } catch {}
    const maxElements = Math.max(20, Math.min(180, Number(opts?.maxElements) || 110));
    const maxTextChars = Math.max(500, Math.min(5000, Number(opts?.maxTextChars) || 2600));

    const snap = await page.evaluate(`((limit, textLimit) => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      document.querySelectorAll("[data-meera-bid]").forEach((el) => el.removeAttribute("data-meera-bid"));
      const selector = [
        "a[href]", "button", "input", "textarea", "select",
        "[role='button']", "[role='link']", "[role='tab']", "[role='menuitem']",
        "[role='checkbox']", "[role='radio']", "[role='switch']",
        "[contenteditable='true']", "summary"
      ].join(",");
      const candidates = Array.from(document.querySelectorAll(selector));
      const items = [];
      let nextId = 1;
      for (const el of candidates) {
        if (items.length >= limit) break;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        if (rect.bottom < -300 || rect.top > vh + 1200) continue;
        const tag = el.tagName.toLowerCase();
        const inputType = tag === "input" ? (el.type || "text").toLowerCase() : undefined;
        if (inputType === "hidden") continue;
        let lblText = el.getAttribute("aria-label") || "";
        if (!lblText.trim() && el.getAttribute("aria-labelledby")) {
          const ids = String(el.getAttribute("aria-labelledby")).trim().split(/\\s+/);
          lblText = ids.map((id) => document.getElementById(id)?.textContent || "").join(" ").trim();
        }
        if (!lblText.trim() && el.getAttribute("id")) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.getAttribute("id")) + '"]');
          if (lbl && lbl.textContent) lblText = lbl.textContent;
        }
        if (!lblText.trim()) lblText = el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.innerText || el.textContent || el.getAttribute("name") || "";
        if (!lblText.trim()) {
          const innerLabeled = el.querySelector("[aria-label], img[alt], [title]");
          if (innerLabeled) lblText = innerLabeled.getAttribute("aria-label") || innerLabeled.getAttribute("alt") || innerLabeled.getAttribute("title") || "";
        }
        const name = String(lblText).replace(/\\s+/g, " ").trim().slice(0, 80);
        if (!name && tag !== "input" && tag !== "textarea" && tag !== "select") continue;
        const bid = nextId++;
        el.setAttribute("data-meera-bid", String(bid));
        let val;
        if (tag === "input" || tag === "textarea" || tag === "select") {
          const rawVal = String(el.value || "");
          val = inputType === "password" ? (rawVal ? "***" : "") : rawVal.slice(0, 60);
        }
        const chk = el.checked;
        const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
        items.push({
          id: bid,
          tag,
          role: (el.getAttribute("role") || tag).toLowerCase(),
          name: name || ("[" + (inputType || tag) + "]"),
          type: inputType,
          value: val,
          checked: (typeof chk === "boolean" && (inputType === "checkbox" || inputType === "radio" || el.getAttribute("role") === "checkbox" || el.getAttribute("role") === "switch")) ? chk : undefined,
          disabled,
          href: tag === "a" ? String(el.href || "").slice(0, 120) : undefined,
          cx: Math.round(rect.left + rect.width / 2),
          cy: Math.round(rect.top + rect.height / 2),
          inViewport: rect.top >= 0 && rect.bottom <= vh && rect.left >= 0 && rect.right <= vw
        });
      }
      const bodyText = String(document.body && document.body.innerText ? document.body.innerText : "")
        .replace(/[ \\t]+/g, " ")
        .replace(/\\n{3,}/g, "\\n\\n")
        .trim()
        .slice(0, textLimit);
      return { title: document.title || "", url: location.href, elements: items, bodyText };
    })(${JSON.stringify(maxElements)}, ${JSON.stringify(maxTextChars)})`) as any;

    let axTreeText = "";
    if (opts?.includeAxTree !== false) {
      try {
        const axSnap = await page.accessibility.snapshot({ interestingOnly: true });
        if (axSnap) {
          const lines: string[] = [];
          const walk = (node: any, depth: number) => {
            if (!node || lines.length >= 45 || depth > 6) return;
            const nm = String(node.name || "").replace(/\s+/g, " ").trim();
            const role = String(node.role || "");
            if (nm && role && role !== "RootWebArea" && role !== "generic") {
              lines.push(`${"  ".repeat(Math.min(depth, 4))}${role}: "${nm.slice(0, 60)}"${node.value ? ` val="${String(node.value).slice(0, 30)}"` : ""}`);
            }
            if (Array.isArray(node.children)) {
              for (const ch of node.children) walk(ch, depth + 1);
            }
          };
          walk(axSnap, 0);
          axTreeText = lines.join("\n");
        }
      } catch {}
    }

    const tabs = await this.listTabs();
    const elemLines = snap.elements.map((e: BrowserInteractiveElement) => {
      const tagNote = e.type ? `${e.role}:${e.type}` : e.role;
      const valNote = e.value ? ` value="${e.value}"` : "";
      const chkNote = e.checked !== undefined ? ` checked=${e.checked}` : "";
      const vpNote = e.inViewport ? "" : " (offscreen-scroll)";
      return `[#${e.id}] <${tagNote}> "${e.name}"${valNote}${chkNote}${vpNote}`;
    });

    const summary = [
      `PAGE: "${snap.title}" | URL: ${snap.url}`,
      tabs.length > 1 ? `TABS (${tabs.length}): ${tabs.map((t) => `${t.active ? "*" : ""}[${t.index}] ${t.title.slice(0, 35)}`).join(" | ")}` : "",
      `INTERACTIVE ELEMENTS (${snap.elements.length}):\n${elemLines.join("\n") || "(none visible)"}`,
      axTreeText ? `AXTREE:\n${axTreeText}` : "",
      `VISIBLE TEXT:\n${snap.bodyText || "(empty)"}`
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      ok: true,
      title: snap.title,
      url: snap.url,
      tabs,
      elements: snap.elements,
      ...(axTreeText ? { axTree: axTreeText } : {}),
      text: snap.bodyText,
      result: summary
    };
  }

  private async resolveDomTarget(
    page: Page,
    elementId?: number,
    query?: string,
    inputOnly = false
  ): Promise<{ bid: number; label: string; tag: string; inputType: string } | null> {
    let resolvedId = typeof elementId === "number" && Number.isFinite(elementId) && elementId > 0 ? elementId : undefined;
    if (resolvedId === undefined && query) {
      const m = String(query).trim().match(/^\[?#(\d+)\]?$/);
      if (m) resolvedId = Number(m[1]);
    }
    if (typeof resolvedId === "number" && Number.isFinite(resolvedId) && resolvedId > 0) {
      const info = await page.evaluate(`((id, onlyInputs) => {
        const el = document.querySelector('[data-meera-bid="' + id + '"]');
        if (!el) return null;
        const tag = el.tagName.toLowerCase();
        const inputType = tag === "input" ? (el.type || "text").toLowerCase() : "";
        if (onlyInputs && tag !== "input" && tag !== "textarea" && tag !== "select" && el.getAttribute("contenteditable") !== "true") {
          return null;
        }
        let label = el.getAttribute("aria-label") || "";
        if (!label.trim() && el.getAttribute("aria-labelledby")) {
          const ids = String(el.getAttribute("aria-labelledby")).trim().split(/\\s+/);
          label = ids.map((lid) => document.getElementById(lid)?.textContent || "").join(" ").trim();
        }
        if (!label.trim()) {
          label = el.getAttribute("placeholder") || el.innerText || el.getAttribute("name") || el.getAttribute("title") || "";
        }
        if (!label.trim()) {
          const innerLabeled = el.querySelector("[aria-label], img[alt], [title]");
          if (innerLabeled) label = innerLabeled.getAttribute("aria-label") || innerLabeled.getAttribute("alt") || innerLabeled.getAttribute("title") || "";
        }
        if (!label.trim()) label = "#" + id;
        return { bid: id, label: String(label).replace(/\\s+/g, " ").trim().slice(0, 80), tag, inputType };
      })(${JSON.stringify(resolvedId)}, ${JSON.stringify(inputOnly)})`) as any;
      if (info) return info;
    }

    const q = String(query || "").trim();
    if (!q) return null;

    // Auto-refresh interactive IDs if needed and pick highest bilingual similarity
    const readRes = await this.read({ includeAxTree: false, maxTextChars: 300, maxElements: 140 });
    let best: { el: BrowserInteractiveElement; score: number } | null = null;
    const normQ = normalizeText(q);

    for (const el of readRes.elements) {
      if (inputOnly && el.tag !== "input" && el.tag !== "textarea" && el.tag !== "select" && el.role !== "textbox" && el.role !== "searchbox" && el.role !== "combobox") {
        continue;
      }
      const normName = normalizeText(el.name);
      let score = bilingualSimilarityScore(q, el.name);
      if (normName && normQ && normName === normQ) score = 1.0;
      else if (normName && normQ && normName.includes(normQ)) score = Math.max(score, 0.89);
      if (!best || score > best.score) {
        best = { el, score };
      }
    }

    if (best && best.score >= 0.55) {
      return {
        bid: best.el.id,
        label: best.el.name,
        tag: best.el.tag,
        inputType: best.el.type || ""
      };
    }
    return null;
  }

  public async click(args: {
    element_id?: number;
    target?: string;
    double_click?: boolean;
    confirm_risky?: boolean;
  }): Promise<{ ok: boolean; blocked?: boolean; requires_confirmation?: boolean; title?: string; url?: string; clicked?: string; result: string }> {
    const page = await this.ensurePage();
    try { await page.bringToFront(); } catch {}

    const resolved = await this.resolveDomTarget(page, args.element_id, args.target, false);
    if (!resolved) {
      return {
        ok: false,
        result: `Element '${args.element_id ? `#${args.element_id}` : (args.target || "")}' not found on the current page. Call browser_read first to refresh element IDs.`
      };
    }

    if (RISKY_BROWSER_ACTION_RX.test(resolved.label) && !args.confirm_risky) {
      return {
        ok: false,
        blocked: true,
        requires_confirmation: true,
        result: `Blocked high-risk browser click on "${resolved.label}". Ask Sourabh to confirm before retrying with confirm_risky=true.`
      };
    }

    const pos = await page.evaluate(`((bid) => {
      const el = document.querySelector('[data-meera-bid="' + bid + '"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      return { cx: Math.round(rect.left + rect.width / 2), cy: Math.round(rect.top + rect.height / 2) };
    })(${JSON.stringify(resolved.bid)})`) as { cx: number; cy: number } | null;

    if (!pos) {
      return { ok: false, result: `Element #${resolved.bid} detached before click. Call browser_read and retry.` };
    }

    try {
      await page.mouse.move(pos.cx, pos.cy, { steps: 6 });
      await page.mouse.click(pos.cx, pos.cy, { clickCount: args.double_click ? 2 : 1 });
    } catch {
      await page.evaluate(`((bid) => { const el = document.querySelector('[data-meera-bid="' + bid + '"]'); if (el) el.click(); })(${JSON.stringify(resolved.bid)})`);
    }

    await new Promise((r) => setTimeout(r, 450));
    const title = await page.title().catch(() => "");
    const url = page.url();
    return {
      ok: true,
      title,
      url,
      clicked: resolved.label,
      result: `Clicked "${resolved.label}" (#${resolved.bid}). Current page: "${title}" (${url}).`
    };
  }

  public async type(args: {
    element_id?: number;
    field?: string;
    text: string;
    clear?: boolean;
    press_enter?: boolean;
  }): Promise<{ ok: boolean; blocked?: boolean; title?: string; url?: string; result: string }> {
    const page = await this.ensurePage();
    try { await page.bringToFront(); } catch {}

    const resolved = await this.resolveDomTarget(page, args.element_id, args.field, true);
    if (!resolved) {
      return {
        ok: false,
        result: `Input field '${args.element_id ? `#${args.element_id}` : (args.field || "")}' not found. Call browser_read to see available input IDs.`
      };
    }

    // Hard safety guard: never type into password / credential fields automatically
    if (resolved.inputType === "password" || PASSWORD_FIELD_RX.test(`${resolved.label} ${args.field || ""}`)) {
      return {
        ok: false,
        blocked: true,
        result: `Blocked for safety: "${resolved.label}" is a password/credential field. Ask Sourabh to type it directly in the browser window.`
      };
    }

    const payload = String(args.text ?? "");
    if (resolved.tag === "select") {
      const selectedVal = await page.evaluate(`((bid, want) => {
        const sel = document.querySelector('[data-meera-bid="' + bid + '"]');
        if (!sel || !sel.options) return null;
        const low = String(want).trim().toLowerCase();
        const opt = Array.from(sel.options).find(
          (o) => String(o.value).toLowerCase() === low || String(o.textContent || "").trim().toLowerCase().includes(low)
        );
        if (!opt) return null;
        sel.value = opt.value;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return (opt.textContent || "").trim() || opt.value;
      })(${JSON.stringify(resolved.bid)}, ${JSON.stringify(payload)})`) as string | null;
      if (!selectedVal) {
        return { ok: false, result: `Option "${payload}" not found inside dropdown "${resolved.label}".` };
      }
      return { ok: true, title: await page.title().catch(() => ""), url: page.url(), result: `Selected "${selectedVal}" in "${resolved.label}".` };
    }

    const pos = await page.evaluate(`((bid) => {
      const el = document.querySelector('[data-meera-bid="' + bid + '"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      el.focus();
      const r = el.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    })(${JSON.stringify(resolved.bid)})`) as { cx: number; cy: number } | null;

    if (!pos) {
      return { ok: false, result: `Input #${resolved.bid} vanished before typing.` };
    }

    await page.mouse.click(pos.cx, pos.cy);
    if (args.clear !== false) {
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
    }
    if (payload.includes("\n") || payload.length > 80) {
      await page.keyboard.sendCharacter(payload);
    } else {
      await page.keyboard.type(payload, { delay: 12 });
    }
    if (args.press_enter) {
      await page.keyboard.press("Enter");
      await new Promise((r) => setTimeout(r, 450));
    }

    return {
      ok: true,
      title: await page.title().catch(() => ""),
      url: page.url(),
      result: `Typed into "${resolved.label}"${args.press_enter ? " and pressed Enter" : ""}.`
    };
  }

  public async action(args: {
    kind: "scroll" | "key" | "tabs" | "wait" | "back" | "forward" | "reload" | "extract";
    direction?: "down" | "up" | "top" | "bottom";
    amount?: number;
    key?: string;
    tab_action?: "list" | "switch" | "new" | "close";
    tab_query?: string;
    text?: string;
  }): Promise<{ ok: boolean; result: string; [key: string]: unknown }> {
    const page = await this.ensurePage();
    try { await page.bringToFront(); } catch {}

    const kind = String(args.kind || "").toLowerCase();
    if (kind === "scroll") {
      const dir = String(args.direction || "down").toLowerCase();
      const px = Number.isFinite(args.amount) ? Math.abs(Number(args.amount)) : 560;
      await page.evaluate(`((d, amount) => {
        if (d === "top") window.scrollTo({ top: 0, behavior: "smooth" });
        else if (d === "bottom") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        else if (d === "up") window.scrollBy({ top: -amount, behavior: "smooth" });
        else window.scrollBy({ top: amount, behavior: "smooth" });
      })(${JSON.stringify(dir)}, ${JSON.stringify(px)})`);
      await new Promise((r) => setTimeout(r, 320));
      return { ok: true, result: `Scrolled browser ${dir} (${px}px).` };
    }

    if (kind === "key") {
      const keyMap: Record<string, any> = {
        enter: "Enter",
        tab: "Tab",
        escape: "Escape",
        esc: "Escape",
        backspace: "Backspace",
        pagedown: "PageDown",
        pageup: "PageUp",
        arrowdown: "ArrowDown",
        down: "ArrowDown",
        arrowup: "ArrowUp",
        up: "ArrowUp",
        arrowleft: "ArrowLeft",
        arrowright: "ArrowRight",
        home: "Home",
        end: "End",
        space: "Space"
      };
      const k = keyMap[String(args.key || "enter").toLowerCase().trim()] || String(args.key || "Enter");
      await page.keyboard.press(k);
      await new Promise((r) => setTimeout(r, 320));
      return { ok: true, result: `Pressed key '${k}' in browser.` };
    }

    if (kind === "back") {
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => {});
      return { ok: true, title: await page.title().catch(() => ""), url: page.url(), result: `Navigated Back to ${page.url()}` };
    }

    if (kind === "forward") {
      await page.goForward({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => {});
      return { ok: true, title: await page.title().catch(() => ""), url: page.url(), result: `Navigated Forward to ${page.url()}` };
    }

    if (kind === "reload") {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
      return { ok: true, title: await page.title().catch(() => ""), url: page.url(), result: `Reloaded ${page.url()}` };
    }

    if (kind === "wait") {
      const targetTxt = String(args.text || "").trim();
      if (!targetTxt) {
        await new Promise((r) => setTimeout(r, 1200));
        return { ok: true, result: "Waited 1.2s for page render." };
      }
      await page
        .waitForFunction(
          (q: string) => (document.body?.innerText || "").toLowerCase().includes(q.toLowerCase()),
          { timeout: 6000 },
          targetTxt
        )
        .catch(() => {});
      return { ok: true, title: await page.title().catch(() => ""), url: page.url(), result: `Finished waiting for "${targetTxt}".` };
    }

    if (kind === "extract") {
      const data = await page.evaluate(`(() => {
        const headings = Array.from(document.querySelectorAll("h1,h2,h3"))
          .map((h) => String(h.textContent || "").replace(/\\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 15);
        const links = Array.from(document.querySelectorAll("a[href]"))
          .map((a) => ({ text: String(a.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60), href: a.href }))
          .filter((l) => l.text && /^https?:/i.test(l.href))
          .slice(0, 20);
        const text = String(document.body && document.body.innerText ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 4800);
        return { title: document.title || "", url: location.href, headings, links, text };
      })()`) as { title: string; url: string; headings: string[]; links: Array<{ text: string; href: string }>; text: string };
      return {
        ok: true,
        ...data,
        result: `PAGE "${data.title}" (${data.url})\nHEADINGS: ${data.headings.join(" | ")}\n\nTEXT:\n${data.text}\n\nTOP LINKS:\n${data.links.map((l) => `- ${l.text}: ${l.href}`).join("\n")}`
      };
    }

    if (kind === "tabs") {
      const tabAct = String(args.tab_action || "list").toLowerCase();
      if (tabAct === "new" && this.browser) {
        const np = await this.browser.newPage();
        this.activePage = np;
        await np.bringToFront().catch(() => {});
        if (args.tab_query) await this.open(args.tab_query, false);
        return { ok: true, tabs: await this.listTabs(), result: "Opened a new browser tab." };
      }
      const tabs = await this.listTabs();
      if (tabAct === "list") {
        return { ok: true, tabs, result: `Open tabs (${tabs.length}): ${tabs.map((t) => `${t.active ? "*" : ""}[${t.index}] ${t.title} (${t.url})`).join("\n")}` };
      }
      if (tabAct === "switch" && this.browser) {
        const q = String(args.tab_query || "").trim().toLowerCase();
        const pages = (await this.browser.pages()).filter((p) => !p.isClosed());
        const num = Number(q);
        let idx = Number.isInteger(num) && num >= 1 && num <= pages.length ? num - 1 : -1;
        if (idx < 0) {
          idx = tabs.findIndex((t) => t.title.toLowerCase().includes(q) || t.url.toLowerCase().includes(q));
        }
        if (idx >= 0 && pages[idx]) {
          this.activePage = pages[idx];
          await pages[idx].bringToFront().catch(() => {});
          return { ok: true, result: `Switched to tab [${idx + 1}] "${tabs[idx]?.title || ""}".` };
        }
        return { ok: false, result: `No open tab in MEERA Browser matches '${args.tab_query || ""}'. Try browser_switch_tab to search your Chrome/Edge tabs.` };
      }
      if (tabAct === "close" && this.browser) {
        const target = this.activePage;
        if (target && !target.isClosed()) {
          await target.close();
          this.activePage = null;
          const remaining = this.browser ? (await this.browser.pages().catch(() => [])).filter((p) => !p.isClosed()) : [];
          if (remaining.length === 0 && !this.isAttachedExternal) {
            this.shutdownSync();
            return { ok: true, result: "Closed the last tab and shut down MEERA's browser window." };
          }
          await this.pickValidPage(this.browser).catch(() => null);
        }
        return { ok: true, result: "Closed the active browser tab." };
      }
    }

    return { ok: false, result: `Unsupported browser_action kind '${kind}'.` };
  }

  /**
   * OpenUltron switch_to_tab: Scans already-open Chrome/Edge/Brave windows via Windows UIA TabItems
   * (plus MEERA Browser tabs) to bring any existing tab forward cleanly without taking a screenshot!
   */
  public async switchUserTab(siteOrQuery: string): Promise<{ ok: boolean; result: string; matched_tab?: string; browser?: string }> {
    const rawQ = String(siteOrQuery || "").trim();
    if (!rawQ) return { ok: false, result: "Tab site or title query is required." };

    // 1. Check MEERA's own Puppeteer browser tabs first
    if (this.browser && this.browser.connected) {
      const tabs = await this.listTabs();
      const qLow = rawQ.toLowerCase().replace(/^www\./, "");
      const qStem = qLow.split(".")[0];
      const match = tabs.find((t) => t.title.toLowerCase().includes(qLow) || t.url.toLowerCase().includes(qLow) || (qStem.length >= 3 && t.title.toLowerCase().includes(qStem)));
      if (match) {
        const pages = (await this.browser.pages()).filter((p) => !p.isClosed());
        const targetPage = pages[match.index - 1];
        if (targetPage) {
          this.activePage = targetPage;
          await targetPage.bringToFront().catch(() => {});
          return { ok: true, matched_tab: match.title, browser: "MEERA Browser", result: `Switched MEERA Browser to tab "${match.title}".` };
        }
      }
    }

    // 2. Scan running user Chrome / Edge / Brave TabItems via Windows UIA & bring window + click tab
    const cleanStem = rawQ.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    const searchTokens = Array.from(new Set([cleanStem, cleanStem.split(".")[0], rawQ.toLowerCase()].filter((s) => s.length >= 2)));
    const tokensB64 = Buffer.from(JSON.stringify(searchTokens), "utf8").toString("base64");

    const ps = `
      Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
      Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class TabWin32 {
          [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
          [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
          [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
          [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
          [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
          [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
          [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, int e);
      }
"@ -ErrorAction SilentlyContinue
      [TabWin32]::SetProcessDPIAware() | Out-Null
      $tokensJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("${tokensB64}"))
      $tokens = $tokensJson | ConvertFrom-Json
      $procs = Get-Process chrome, msedge, brave -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
      $tabCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
      foreach ($p in $procs) {
          try {
              $hwnd = $p.MainWindowHandle
              $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
              if (-not $root) { continue }
              $tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
              foreach ($t in $tabs) {
                  $nm = [string]$t.Current.Name
                  if (-not $nm) { continue }
                  $low = $nm.ToLower()
                  $hit = $false
                  foreach ($tok in $tokens) {
                      if ($low.Contains([string]$tok)) { $hit = $true; break }
                  }
                  if ($hit) {
                      $r = $t.Current.BoundingRectangle
                      if ($r.Width -gt 4 -and $r.Height -gt 4) {
                          [TabWin32]::ShowWindow($hwnd, 9) | Out-Null
                          $fg = [TabWin32]::GetForegroundWindow()
                          [uint32]$fgPid = 0
                          $fgTid = if ($fg -ne [IntPtr]::Zero) { [TabWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid) } else { 0 }
                          $curTid = [TabWin32]::GetCurrentThreadId()
                          if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [TabWin32]::AttachThreadInput($curTid, $fgTid, $true) | Out-Null }
                          [TabWin32]::SetForegroundWindow($hwnd) | Out-Null
                          if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [TabWin32]::AttachThreadInput($curTid, $fgTid, $false) | Out-Null }
                          Start-Sleep -Milliseconds 140
                          $cx = [int]($r.X + $r.Width / 2.0)
                          $cy = [int]($r.Y + $r.Height / 2.0)
                          [TabWin32]::SetCursorPos($cx, $cy) | Out-Null
                          [TabWin32]::mouse_event(0x0002, 0, 0, 0, 0)
                          [TabWin32]::mouse_event(0x0004, 0, 0, 0, 0)
                          [PSCustomObject]@{ ok = $true; tab = $nm; browser = $p.ProcessName } | ConvertTo-Json -Compress
                          exit 0
                      }
                  }
              }
          } catch {}
      }
      [PSCustomObject]@{ ok = $false } | ConvertTo-Json -Compress
    `;
    const psFile = path.join(os.tmpdir(), "meera_switch_tab.ps1");
    fs.writeFileSync(psFile, ps.trim(), "utf8");

    return new Promise((resolve) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ ok: false, result: `Timed out scanning open browser tabs for '${rawQ}'.` });
      }, 5000);
      child.stdout.on("data", (d) => { stdout += d.toString(); });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed?.ok) {
            resolve({
              ok: true,
              matched_tab: parsed.tab,
              browser: parsed.browser,
              result: `Switched ${parsed.browser} to tab "${parsed.tab}".`
            });
            return;
          }
        } catch {}
        resolve({ ok: false, result: `No open Chrome/Edge/Brave tab matched '${rawQ}'. Use browser_open(url="${rawQ}") to open it directly.` });
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve({ ok: false, result: `Failed scanning browser tabs for '${rawQ}'.` });
      });
    });
  }

  public shutdownSync(): void {
    try {
      if (this.browser && !this.isAttachedExternal) {
        this.browser.process()?.kill();
      }
    } catch {}
    this.browser = null;
    this.activePage = null;
  }
}

let sharedBrowserEngine: BrowserEngine | null = null;
export function getSharedBrowserEngine(): BrowserEngine {
  if (!sharedBrowserEngine) sharedBrowserEngine = new BrowserEngine();
  return sharedBrowserEngine;
}
export function shutdownBrowserEngine(): void {
  if (sharedBrowserEngine) sharedBrowserEngine.shutdownSync();
}
