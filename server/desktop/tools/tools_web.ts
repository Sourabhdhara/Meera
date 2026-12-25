import { BaseTool } from "../base";

export class OpenUrlTool extends BaseTool {
  name = "open_web_url";
  description = "DEFAULT tool for opening any website URL or named site (e.g. 'youtube', 'openai', 'netflix', 'github') in the USER's default browser (Chrome/Edge). Always use this for normal 'open X' requests.";

  async run(args: { url: string }) {
    const res = await this.network.openUrl(args.url);
    return { result: res.result, url: res.url };
  }
}

export class SearchWebHeadlessTool extends BaseTool {
  name = "search_web_headless";
  description = "Silently searches the live web and Google News/tech knowledge bases for real-time news, current events, Windows scripts, fixes, or information WITHOUT opening any browser windows on the user's screen. Returns parsed headlines, snippets, and answers directly into Meera's brain to speak to the user.";

  async run(args: { query: string }) {
    if (!args?.query || !args.query.trim()) this.fail("Search query is required.");
    const res = await this.network.searchWebHeadless(args.query);
    if (!res.ok || res.results.length === 0) {
      return { result: "No specific web snippet found. Synthesize the solution or answer using your deep internal knowledge." };
    }
    return {
      query: res.query,
      results: res.results,
      result: `Found ${res.results.length} live search result(s) for '${res.query}':\n` + res.results.map(r => `- ${r.title} (${r.snippet})`).join("\n")
    };
  }
}

export class SearchGoogleTool extends BaseTool {
  name = "search_google";
  description = "Performs a Google web search and opens the browser ONLY when the user explicitly asks to 'search Google' or search the public web.";

  async run(args: { query: string }) {
    const res = this.network.searchGoogle(args.query);
    return { result: res.result };
  }
}

export class SearchYouTubeTool extends BaseTool {
  name = "search_youtube";
  description = "Finds and plays the top matching song or video on YouTube directly in the user's browser (set results_only=true only if the user explicitly asks to see search results without playing).";

  async run(args: { query: string; results_only?: boolean }) {
    if (!args?.query || !args.query.trim()) this.fail("Search query is required.");
    const res = await this.network.searchYouTube(args.query, Boolean(args?.results_only));
    return { result: res.result, url: res.url };
  }
}

export class PlayYouTubeTool extends BaseTool {
  name = "play_youtube_video";
  description = "Finds and directly plays the top matching song, bhajan, or video on YouTube inside the user's browser. Always prefer this tool whenever the user asks to play a song or video.";

  async run(args: { query: string }) {
    if (!args?.query || !args.query.trim()) this.fail("Song or video query is required.");
    return this.network.playYouTubeVideo(args.query);
  }
}

export class BrowserOpenTool extends BaseTool {
  name = "browser_open";
  description = "MEERA's OWN isolated automation browser (Edge/Chromium profile). ONLY use when the user EXPLICITLY asks to open in 'apne browser me' / 'MEERA browser' / 'own browser' or explicitly needs DOM automation. For normal 'YouTube kholo' / 'open site' requests, ALWAYS use 'open_web_url' instead!";

  async run(args: { url: string; new_tab?: boolean }) {
    if (!args?.url || !String(args.url).trim()) this.fail("url is required.");
    return this.browser.open(String(args.url), Boolean(args.new_tab));
  }
}

export class BrowserReadTool extends BaseTool {
  name = "browser_read";
  description = "Reads the active MEERA Browser page DOM + Accessibility Tree: returns page title, URL, open tabs, readable text, and exact numbered interactive elements ([#1], [#2]...) for deterministic browser_click and browser_type.";

  async run(args?: { include_ax_tree?: boolean; max_text_chars?: number; max_elements?: number }) {
    return this.browser.read({
      includeAxTree: args?.include_ax_tree !== false,
      maxTextChars: args?.max_text_chars,
      maxElements: args?.max_elements
    });
  }
}

export class BrowserClickTool extends BaseTool {
  name = "browser_click";
  description = "Clicks any button, link, tab, menu item, or checkbox on the active MEERA Browser page by exact element_id (from browser_read) or visible text/aria-label. Blocks high-risk checkout/delete/sign-out actions unless confirmed.";

  async run(args: { element_id?: number; target?: string; double_click?: boolean; confirm_risky?: boolean }) {
    if (args?.element_id === undefined && (!args?.target || !String(args.target).trim())) {
      this.fail("Provide element_id (from browser_read) or target text.");
    }
    return this.browser.click({
      element_id: args.element_id !== undefined ? Number(args.element_id) : undefined,
      target: args.target ? String(args.target) : undefined,
      double_click: Boolean(args.double_click),
      confirm_risky: Boolean(args.confirm_risky)
    });
  }
}

export class BrowserTypeTool extends BaseTool {
  name = "browser_type";
  description = "Types into a search box, input field, or selects a dropdown option in MEERA Browser by element_id or field label/placeholder (refuses password fields for safety).";

  async run(args: { element_id?: number; field?: string; text: string; clear?: boolean; press_enter?: boolean }) {
    if (args?.element_id === undefined && (!args?.field || !String(args.field).trim())) {
      this.fail("Provide element_id or field name/placeholder.");
    }
    if (args?.text === undefined) this.fail("text is required.");
    return this.browser.type({
      element_id: args.element_id !== undefined ? Number(args.element_id) : undefined,
      field: args.field ? String(args.field) : undefined,
      text: String(args.text),
      clear: args.clear !== false,
      press_enter: Boolean(args.press_enter)
    });
  }
}

export class BrowserActionTool extends BaseTool {
  name = "browser_action";
  description = "Performs browser navigation & keyboard actions: scroll (down/up/top/bottom), key (Enter/Tab/Escape/PageDown), tabs (list/switch/new/close), back/forward/reload, wait (for text), or extract (full page text & links).";

  async run(args: {
    kind: "scroll" | "key" | "tabs" | "wait" | "back" | "forward" | "reload" | "extract";
    direction?: "down" | "up" | "top" | "bottom";
    amount?: number;
    key?: string;
    tab_action?: "list" | "switch" | "new" | "close";
    tab_query?: string;
    text?: string;
  }) {
    if (!args?.kind) this.fail("kind is required.");
    return this.browser.action(args);
  }
}

export class BrowserSwitchTabTool extends BaseTool {
  name = "browser_switch_tab";
  description = "Instantly switches to an already-open Chrome, Microsoft Edge, Brave, or MEERA Browser tab matching a site/title (e.g. 'github', 'youtube', 'gmail') without taking a screenshot.";

  async run(args: { query: string }) {
    if (!args?.query || !String(args.query).trim()) this.fail("query is required.");
    return this.browser.switchUserTab(String(args.query));
  }
}

