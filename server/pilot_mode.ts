/**
 * Autonomous Desktop Pilot Mode (Multi-Step Observe -> Plan -> Act -> Verify Loop)
 * Combines OpenUltron's Set-of-Marks badge targeting + Multi-Action Batching + Visible Static Text
 * + Windows UIA / Taskbar MSAA + Violet+Rose Arc-Glide Cursor HUD + Esc x2 / mouse-move abort + safety guards.
 */

import screenshotDesktop from "screenshot-desktop";
import { BaseTool, InputEngine, ScreenEngine, UIAutomationEngine, WindowEngine, filterClickableSomElements, type UIElement } from "./desktop/index";
import {
  applyProcedureRunOutcome,
  routeGoalToProcedure,
  runProcedure,
  type StepTraceSnapshot
} from "./procedures";

export type PilotActionType =
  | "click_uia"
  | "click_mark"
  | "click_vision"
  | "double_click"
  | "right_click"
  | "type_text"
  | "paste_text"
  | "hotkey"
  | "scroll"
  | "launch_app"
  | "focus_window"
  | "wait"
  | "done"
  | "ask_user";

export interface PilotPlanDecision {
  thought: string;
  action: PilotActionType;
  uia_id?: number;
  mark_id?: number;
  over_uia_id?: number;
  over?: string;
  x_norm?: number;
  y_norm?: number;
  label?: string;
  text?: string;
  clear?: boolean;
  scroll_clicks?: number;
  reason?: string;
  needs_confirmation?: boolean;
}

export interface PilotCheckpoint {
  goal: string;
  appOrWindow?: string;
  history: string[];
  stepsExecuted: number;
  status: string;
  stoppedAt: number;
}

export function shouldAutoResumePilotCheckpoint(
  checkpoint: PilotCheckpoint | null,
  incomingGoal: string,
  explicitResume?: boolean
): boolean {
  if (!checkpoint || !Array.isArray(checkpoint.history) || checkpoint.history.length === 0) return false;
  if (Date.now() - checkpoint.stoppedAt > 15 * 60 * 1000) return false;
  if (explicitResume === false) return false;
  if (explicitResume === true) return true;
  const cleanGoal = String(incomingGoal || "").trim().toLowerCase();
  if (!cleanGoal) return false;
  if (/\b(?:start\s*over|from\s*scratch|fresh\s*task|naye\s*se)\b/i.test(cleanGoal)) return false;
  if (/\b(?:continue|resume|aage|wahi|previous|jahan\s*ruka|unfinished)\b/i.test(cleanGoal)) return true;
  const tokenize = (s: string) =>
    new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3));
  const a = tokenize(checkpoint.goal);
  const b = tokenize(cleanGoal);
  if (a.size === 0 || b.size === 0) return false;
  let common = 0;
  for (const w of b) if (a.has(w)) common++;
  return common / Math.min(a.size, b.size) >= 0.45;
}

export interface DesktopPilotOptions {
  goal: string;
  appOrWindow?: string;
  maxSteps?: number;
  resumeCheckpoint?: PilotCheckpoint | null;
  queryEmbedding?: number[] | null;
  locale?: string;
  onTraceCompleted?: (trace: {
    goal: string;
    history: string[];
    snapshots: StepTraceSnapshot[];
    windowTitle: string;
    stepsExecuted: number;
  }) => void;
  callVision: (prompt: string, imgBuf: Buffer, mimeType: string, timeoutMs?: number) => Promise<string>;
  onProgress?: (ev: {
    step: number;
    maxSteps: number;
    action: string;
    label: string;
    windowTitle: string;
    frameBase64?: string;
  }) => void;
  onLog?: (event: string, data?: Record<string, any>) => void;
}

export interface DesktopPilotResult {
  ok: boolean;
  status: "completed" | "aborted_by_user" | "superseded" | "blocked_password" | "needs_user_confirmation" | "ask_user" | "max_steps_reached" | "error";
  stepsExecuted: number;
  summary: string;
  history: string[];
  error?: string;
}

let activePilotToken: { id: string; cancelled: boolean; cancelReason?: "user" | "superseded" } | null = null;
let activePilotPromise: Promise<any> | null = null;

export function cancelActiveDesktopPilot(reason: "user" | "superseded" = "user"): boolean {
  if (!activePilotToken || activePilotToken.cancelled) return false;
  activePilotToken.cancelReason = reason;
  activePilotToken.cancelled = true;
  return true;
}

export function isDesktopPilotRunning(): boolean {
  return Boolean(activePilotToken && !activePilotToken.cancelled);
}

const MEERA_SELF_WINDOW_RX = /^(?:MEERA\b|MEERA\s+Companion)/i;
const SELF_CLOSE_HOTKEY_RX = /^(?:alt\+f4|ctrl\+w|ctrl\+q|ctrl\+shift\+w|alt\+space)$/i;
const SELF_CLOSE_LABEL_RX = /\b(?:close|exit|quit|minimize|shut\s*down)\b/i;

const HIGH_RISK_UI_RX =
  /\b(?:delete\s+forever|permanently\s+delete|empty\s+recycle|format\s+drive|erase\s+disk|pay\s+now|place\s+order|complete\s+purchase|buy\s+now|confirm\s+payment|transfer\s+money|shut\s*down|restart\s+pc|factory\s+reset)\b/i;

const CONDITIONAL_RISK_UI_RX =
  /\b(?:install\s+now|download\s*(?:&|and)\s*install|restart\s+now|update\s+and\s+restart|uninstall|reset\s+this\s+pc|sign\s+out|remove\s+account)\b/i;

export function isHighRiskDecision(plan: PilotPlanDecision, targetElement?: UIElement, goalText = ""): string | null {
  if (plan.needs_confirmation) {
    return plan.reason || plan.label || "Action flagged for user confirmation";
  }
  const combined = `${plan.label || ""} ${plan.text || ""} ${targetElement?.name || ""} ${plan.reason || ""}`.trim();
  if (HIGH_RISK_UI_RX.test(combined)) {
    return `High-risk UI action detected ('${combined.slice(0, 80)}')`;
  }
  if (CONDITIONAL_RISK_UI_RX.test(combined)) {
    const goalAllows = /\b(?:install|uninstall|restart|sign\s*out|remove\s*account|reset)\b|(?:अनइंस्टॉल|इंस्टॉल|रीस्टार्ट|साइन\s*आउट)/iu.test(goalText);
    if (!goalAllows) {
      return `Unrequested system/install action ('${combined.slice(0, 80)}')`;
    }
  }
  return null;
}

function normalizeStepObject(rawObj: any, defaultThought = ""): PilotPlanDecision | null {
  if (!rawObj || typeof rawObj !== "object" || typeof rawObj.action !== "string") return null;
  const numOrUndef = (v: any): number | undefined => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) return Number(v);
    return undefined;
  };
  return {
    thought: String(rawObj.thought || defaultThought || "").slice(0, 220),
    action: String(rawObj.action).trim().toLowerCase() as PilotActionType,
    uia_id: numOrUndef(rawObj.uia_id),
    mark_id: numOrUndef(rawObj.mark_id),
    over_uia_id: numOrUndef(rawObj.over_uia_id),
    over: typeof rawObj.over === "string" ? rawObj.over.slice(0, 60) : undefined,
    x_norm: numOrUndef(rawObj.x_norm),
    y_norm: numOrUndef(rawObj.y_norm),
    label: typeof rawObj.label === "string" ? rawObj.label.slice(0, 48) : undefined,
    text: typeof rawObj.text === "string" ? rawObj.text : undefined,
    clear: typeof rawObj.clear === "boolean" ? rawObj.clear : undefined,
    scroll_clicks: numOrUndef(rawObj.scroll_clicks),
    reason: typeof rawObj.reason === "string" ? rawObj.reason.slice(0, 300) : undefined,
    needs_confirmation: Boolean(rawObj.needs_confirmation)
  };
}

export function parsePilotPlannerSteps(raw: string): { thought: string; steps: PilotPlanDecision[] } | null {
  const txt = String(raw || "").trim();
  if (!txt) return null;
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const objMatch = candidate.match(/\{[\s\S]*\}/);
  if (!objMatch) return null;
  try {
    const parsed = JSON.parse(objMatch[0]);
    if (!parsed || typeof parsed !== "object") return null;
    const thought = String(parsed.thought || "").slice(0, 220);
    if (Array.isArray(parsed.actions) && parsed.actions.length > 0) {
      const steps = parsed.actions
        .map((a: any) => normalizeStepObject(a, thought))
        .filter((x: PilotPlanDecision | null): x is PilotPlanDecision => Boolean(x))
        .slice(0, 4);
      if (steps.length > 0) return { thought, steps };
    }
    const single = normalizeStepObject(parsed, thought);
    if (single) return { thought, steps: [single] };
    return null;
  } catch {
    return null;
  }
}

function uiaElementFingerprint(el: UIElement): string {
  const label = (el.name || el.auto_id || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 40);
  return `${el.type}|${label}|${Math.round(el.cx / 18)}|${Math.round(el.cy / 18)}`;
}

function tokenizeTitle(s: string): string[] {
  return String(s || "")
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097F]+/)
    .filter((w) => w.length >= 3 && !["window", "running", "app", "the", "and", "for", "with"].includes(w));
}

function sharesMeaningfulToken(a: string, b: string): boolean {
  const ta = tokenizeTitle(a);
  const tb = new Set(tokenizeTitle(b));
  return ta.some((t) => tb.has(t));
}

function findElementAtPoint(elements: UIElement[], cx: number, cy: number): { exact?: UIElement; nearest?: UIElement; dist?: number } {
  const fg = elements.filter((e) => !e.is_taskbar && e.bounds.width > 0 && e.bounds.height > 0);
  const containing = fg
    .filter((e) => cx >= e.bounds.x && cx <= e.bounds.x + e.bounds.width && cy >= e.bounds.y && cy <= e.bounds.y + e.bounds.height)
    .sort((a, b) => (a.bounds.width * a.bounds.height) - (b.bounds.width * b.bounds.height));
  if (containing.length > 0) return { exact: containing[0] };

  let nearest: UIElement | undefined;
  let minDist = Infinity;
  for (const e of fg) {
    const d = Math.hypot(e.cx - cx, e.cy - cy);
    if (d < minDist) {
      minDist = d;
      nearest = e;
    }
  }
  return nearest && minDist <= 70 ? { nearest, dist: Math.round(minDist) } : {};
}

function buildCompactUiaDigest(elements: UIElement[], sw: number, sh: number, texts?: string[], newIds?: Set<number>): string {
  const valid = elements.filter((el) => {
    if (!el.is_enabled) return false;
    if (el.bounds.width <= 1 || el.bounds.height <= 1) return false;
    if (el.cx < 0 || el.cy < 0 || el.cx > sw || el.cy > sh) return false;
    return Boolean(el.name?.trim() || el.type === "Edit" || el.type === "ComboBox" || el.type === "Button" || el.is_taskbar);
  });
  const allFg = valid.filter((el) => !el.is_taskbar && el.class_name !== "Shell_TrayWnd");
  if (newIds && newIds.size > 0) {
    allFg.sort((a, b) => Number(newIds.has(b.id)) - Number(newIds.has(a.id)));
  }
  const fgEls = allFg.slice(0, 40);
  const trayEls = valid.filter((el) => el.is_taskbar || el.class_name === "Shell_TrayWnd").slice(0, 24);
  const fmt = (el: UIElement) => {
    const tag = newIds?.has(el.id) ? "[NEW] " : "";
    const label = (el.name || "(icon/unlabeled badge)").replace(/\s+/g, " ").slice(0, 46);
    const valPart = el.value && !el.is_password ? ` val="${el.value.replace(/\s+/g, " ").slice(0, 40)}"` : "";
    return `${tag}[${el.id}] ${el.type} "${label}"${valPart} @(${el.cx},${el.cy})`;
  };
  const sections: string[] = [];
  if (fgEls.length > 0) sections.push("FOREGROUND CONTROLS:\n" + fgEls.map(fmt).join("\n"));
  if (trayEls.length > 0) sections.push("TASKBAR & SYSTEM TRAY CONTROLS (exact coordinates):\n" + trayEls.map(fmt).join("\n"));
  if (Array.isArray(texts) && texts.length > 0) {
    sections.push("VISIBLE WINDOW TEXT:\n" + texts.slice(0, 15).map((t) => `- ${t}`).join("\n"));
  }
  if (sections.length === 0) {
    return "(none detected in UIA tree — check Set-of-Marks badges or use click_vision 0..1000 coords)";
  }
  return sections.join("\n\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runDesktopPilotLoop(opts: DesktopPilotOptions): Promise<DesktopPilotResult> {
  const goal = String(opts.goal || "").trim();
  if (!goal) {
    return { ok: false, status: "error", stepsExecuted: 0, summary: "Goal is required.", history: [], error: "Goal is required." };
  }

  // Cancel any prior active pilot and wait briefly for its current action step to unwind cleanly.
  const prevRun = activePilotPromise;
  cancelActiveDesktopPilot("superseded");
  if (prevRun) {
    await Promise.race([prevRun.catch(() => {}), sleep(2000)]);
  }
  const token: { id: string; cancelled: boolean; cancelReason?: "user" | "superseded" } = {
    id: `pilot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    cancelled: false
  };
  activePilotToken = token;

  const maxSteps = Math.max(2, Math.min(25, Number(opts.maxSteps) || 18));
  const inputEng = new InputEngine();
  const uiaEng = new UIAutomationEngine();
  const screenEng = new ScreenEngine();
  const sysEng = BaseTool.system;
  const winEng = new WindowEngine();

  const resumeCp = opts.resumeCheckpoint && Array.isArray(opts.resumeCheckpoint.history) && opts.resumeCheckpoint.history.length > 0
    ? opts.resumeCheckpoint
    : null;
  const history: string[] = [];
  let stepsExecuted = 0;
  let lastSig = "";
  let repeatedSigCount = 0;
  let stallWarning = "";
  let forceSomNext = false;
  let consecutiveWaitCount = 0;
  let workingWinTitle = opts.appOrWindow?.trim() || "";
  let noChangeClickStreak = 0;
  let prevSnapshot: {
    hwnd: number;
    title: string;
    elementKeys: Set<string>;
    textsSig: string;
  } | null = null;
  let lastClickInfo: {
    action: string;
    label: string;
    cx: number;
    cy: number;
    wasTaskbar: boolean;
    sourceWinTitle: string;
    sourceHwnd: number;
  } | null = null;
  let lastStepSwitchedWindow = false;
  const traceSnapshots: StepTraceSnapshot[] = [];
  let handoffProcedure: { id: string; params: Record<string, string>; failedStepId?: string; startedAt: number } | null = null;

  opts.onLog?.("DESKTOP_PILOT_STARTED", {
    id: token.id,
    goal: goal.slice(0, 140),
    maxSteps,
    appOrWindow: opts.appOrWindow || null,
    resumingCheckpoint: Boolean(resumeCp),
    prevSteps: resumeCp?.stepsExecuted || 0
  });

  const runPromise = (async (): Promise<DesktopPilotResult> => {
  try {
    // Warm up persistent cursor HUD & UIA daemons in parallel while focusing/launching the target app
    void inputEng.warmupPointerHud();
    void uiaEng.warmup();

    // Procedure Memory v2.2 Fast Path (0-LLM deterministic replay for verified or safe trial drafts)
    if (!resumeCp) {
      const route = await routeGoalToProcedure(goal, {
        scope: "pilot",
        locale: opts.locale,
        queryEmbedding: opts.queryEmbedding
      }).catch(() => ({ mode: "pilot_normal" as const, reason: "router_error" }));

      if (route.mode === "pilot_hint") {
        stallWarning = route.hint;
        opts.onLog?.("PROCEDURE_HINT", { id: token.id, procedureId: route.procedure.id, similarity: Number(route.similarity.toFixed(3)) });
      } else if (route.mode === "runner_verified" || route.mode === "runner_trial") {
        const isTrial = route.mode === "runner_trial";
        opts.onLog?.("PROCEDURE_RUNNER_START", {
          id: token.id,
          procedureId: route.procedure.id,
          mode: route.mode,
          similarity: Number(route.similarity.toFixed(3))
        });
        const runnerRes = await runProcedure(route.procedure, goal, route.params, {
          getSnapshot: async () => {
            const d = await uiaEng.getForegroundElements();
            return { hwnd: d.hwnd, title: d.title, elements: d.elements || [], texts: d.texts || [] };
          },
          focusWindow: (q) => winEng.focus(q),
          launchApp: (a) => sysEng.launch(a),
          click: async (cx, cy, clicks, meta) => {
            const cr = await inputEng.click(cx, cy, "left", clicks, true, meta);
            return { ok: cr.ok, aborted: cr.aborted, error: cr.ok ? undefined : cr.result };
          },
          typeText: async (text, clear, submit) => {
            if (clear) {
              await inputEng.pressHotkey("ctrl+a");
              await sleep(35);
              await inputEng.pressHotkey("backspace");
              await sleep(35);
            }
            const tr = await inputEng.typeText(text);
            if (!tr.ok) return { ok: false, error: tr.result };
            if (submit) {
              await sleep(40);
              await inputEng.pressHotkey(submit);
            }
            return { ok: true };
          },
          pressHotkey: async (keys) => {
            const hr = await inputEng.pressHotkey(keys);
            return { ok: hr.ok, error: hr.ok ? undefined : hr.result };
          },
          scroll: async (clicks, over) => {
            if (over) {
              await inputEng.moveMouse(over.cx, over.cy, { label: `Hover ${over.label}`.slice(0, 40), state: "moving" });
              await sleep(60);
            }
            const sr = await inputEng.scroll(clicks);
            return { ok: sr.ok, error: sr.ok ? undefined : sr.result };
          },
          isCancelled: () => token.cancelled,
          onLog: (ev, data) => opts.onLog?.(ev, { id: token.id, ...(data || {}) })
        });

        history.push(...runnerRes.history);
        stepsExecuted += runnerRes.stepsExecuted;

        if (runnerRes.status === "replay_ok") {
          sysEng.invalidateInstalledAppsCatalog();
          await applyProcedureRunOutcome(route.procedure.id, goal, route.params, "replay_ok", {
            durationMs: runnerRes.durationMs
          }).catch(() => {});
          opts.onLog?.("PROCEDURE_REPLAY_OK", { id: token.id, procedureId: route.procedure.id, trial: isTrial, steps: runnerRes.stepsExecuted, durationMs: runnerRes.durationMs });
          return {
            ok: true,
            status: "completed",
            stepsExecuted,
            summary: `Completed via ${isTrial ? "trial" : "verified"} procedure '${route.procedure.name}' (0 LLM).`,
            history
          };
        }
        if (runnerRes.status === "aborted") {
          await applyProcedureRunOutcome(route.procedure.id, goal, route.params, "aborted", {
            durationMs: runnerRes.durationMs
          }).catch(() => {});
          return { ok: false, status: "aborted_by_user", stepsExecuted, summary: "Procedure aborted by user.", history };
        }
        if (runnerRes.status === "blocked_safety") {
          await applyProcedureRunOutcome(route.procedure.id, goal, route.params, "blocked_safety", {
            durationMs: runnerRes.durationMs,
            errorSummary: runnerRes.error
          }).catch(() => {});
          return { ok: false, status: "needs_user_confirmation", stepsExecuted, summary: runnerRes.error || "Safety gate paused replay.", history };
        }
        // Seamless mid-step handoff to Pilot Vision LLM (never restart from scratch!)
        handoffProcedure = {
          id: route.procedure.id,
          params: route.params,
          failedStepId: runnerRes.failedStepId,
          startedAt: Date.now()
        };
        stallWarning = `Procedure '${route.procedure.name}' handed off at step ${(runnerRes.failedStepIndex ?? 0) + 1}: ${runnerRes.error || "screen mismatch"}. Continue cleanly from the CURRENT screen state.`;
      }
    }

    if (!handoffProcedure && opts.appOrWindow && opts.appOrWindow.trim()) {
      const target = opts.appOrWindow.trim();
      const focusRes = await winEng.focus(target);
      if (focusRes.ok) {
        history.push(`Pre-step focus_window("${target}") -> focused`);
        await sleep(220);
      } else {
        const launchRes = sysEng.launch(target);
        history.push(`Pre-step launch_app("${target}") -> ${launchRes.ok ? "launched" : (launchRes.error || "failed")}`);
        await sleep(950);
      }
    }

    let cycle = 0;
    while (stepsExecuted < maxSteps) {
      cycle++;
      if (token.cancelled) {
        const isSuperseded = token.cancelReason === "superseded";
        return {
          ok: false,
          status: isSuperseded ? "superseded" : "aborted_by_user",
          stepsExecuted,
          summary: isSuperseded ? "Desktop Pilot replaced by a newer request." : "Desktop Pilot stopped by user.",
          history
        };
      }

      let uiaData = await uiaEng.getForegroundElements();
      if (uiaData.ok && uiaData.elements.some((e) => e.is_password)) {
        opts.onLog?.("DESKTOP_PILOT_PASSWORD_BLOCKED", { id: token.id, step: stepsExecuted + 1 });
        return {
          ok: false,
          status: "blocked_password",
          stepsExecuted,
          summary: "Paused safely: a password/credential field became visible on screen, so no screenshot was sent to cloud Vision.",
          history
        };
      }

      let winTitle = uiaData.title || "(Unknown Foreground Window)";

      // Dynamic Window-Focus Self-Check: if an in-window action unexpectedly knocked focus onto an unrelated background window, auto-recover focus!
      if (prevSnapshot && !lastClickInfo?.wasTaskbar && !lastStepSwitchedWindow) {
        const expectedRef = workingWinTitle || prevSnapshot.title;
        const driftedHwnd = prevSnapshot.hwnd > 0 && uiaData.hwnd > 0 && uiaData.hwnd !== prevSnapshot.hwnd;
        const driftedTitle = Boolean(expectedRef) && !sharesMeaningfulToken(expectedRef, winTitle);
        const goalExpectsCurrent = sharesMeaningfulToken(goal, winTitle) || (lastClickInfo ? sharesMeaningfulToken(lastClickInfo.label, winTitle) : false);

        if (driftedHwnd && driftedTitle && !goalExpectsCurrent) {
          const openWins = await winEng.listWindows().catch(() => []);
          const targetStillOpen = openWins.find((w) =>
            (expectedRef && sharesMeaningfulToken(expectedRef, w.title)) ||
            (opts.appOrWindow && sharesMeaningfulToken(opts.appOrWindow, w.title))
          );
          if (targetStillOpen) {
            const slippedToTitle = winTitle;
            const refQuery = targetStillOpen.title || expectedRef;
            const refRes = await winEng.focus(refQuery).catch(() => ({ ok: false }));
            if (refRes.ok) {
              await sleep(200);
              const refreshed = await uiaEng.getForegroundElements();
              if (refreshed.ok) uiaData = refreshed;
              winTitle = uiaData.title || winTitle;
              opts.onLog?.("DESKTOP_PILOT_FOCUS_RECOVERED", {
                id: token.id,
                step: stepsExecuted,
                slippedTo: slippedToTitle,
                recoveredTo: winTitle
              });
              history.push(`Auto-recovery: last step slipped focus to '${slippedToTitle}'; restored foreground focus to '${winTitle}'.`);
              stallWarning =
                `FOCUS RECOVERY: Your last action ${lastClickInfo ? `${lastClickInfo.action} ('${lastClickInfo.label}') at (${lastClickInfo.cx},${lastClickInfo.cy}) ` : ""}` +
                `missed the target window and slipped focus to '${slippedToTitle}'. Focus was restored to "${winTitle}". ` +
                `Do NOT repeat those coordinates — use exact click_mark [N] or click_uia [id]!`;
              forceSomNext = true;
            }
          }
        }
      }

      if (uiaData.hwnd > 0 && uiaData.title && (!workingWinTitle || lastStepSwitchedWindow || (lastClickInfo?.wasTaskbar) || sharesMeaningfulToken(workingWinTitle, uiaData.title) || sharesMeaningfulToken(goal, uiaData.title))) {
        workingWinTitle = uiaData.title;
      }

      let sw = uiaData.screen_width || 0;
      let sh = uiaData.screen_height || 0;
      if (!sw || !sh) {
        const dims = await screenEng.getDimensions();
        sw = dims.width || 1920;
        sh = dims.height || 1080;
      }

      const curFgEls = (uiaData.elements || []).filter((e) => !e.is_taskbar);
      const curKeys = new Set(curFgEls.map(uiaElementFingerprint));
      const curTextsSig = (uiaData.texts || []).slice(0, 15).join("|");
      const newElementIds = new Set<number>();

      // Dynamic Post-Click Change & Hit Verification
      if (prevSnapshot) {
        for (const el of curFgEls) {
          if (!prevSnapshot.elementKeys.has(uiaElementFingerprint(el))) {
            newElementIds.add(el.id);
          }
        }
      }

      if (lastClickInfo && prevSnapshot) {
        let removedCount = 0;
        for (const oldKey of prevSnapshot.elementKeys) {
          if (!curKeys.has(oldKey)) removedCount++;
        }
        const hwndChanged = uiaData.hwnd > 0 && prevSnapshot.hwnd > 0 && uiaData.hwnd !== prevSnapshot.hwnd;
        const titleChanged = winTitle !== prevSnapshot.title;
        const textChanged = curTextsSig !== prevSnapshot.textsSig;
        const uiChanged = hwndChanged || titleChanged || newElementIds.size > 0 || removedCount > 0 || textChanged;

        if (!uiChanged) {
          noChangeClickStreak++;
          forceSomNext = true;
          const hit = findElementAtPoint(uiaData.elements || [], lastClickInfo.cx, lastClickInfo.cy);
          const hitDesc = hit.exact
            ? `on [${hit.exact.id}] ${hit.exact.type} "${hit.exact.name || "(unlabeled)"}"`
            : hit.nearest
              ? `empty/gap (${hit.dist}px from [${hit.nearest.id}] ${hit.nearest.type} "${hit.nearest.name || "(unlabeled)"}")`
              : `no interactive UIA control at that point`;

          let openWinNote = "";
          if (noChangeClickStreak >= 2 || (workingWinTitle && !sharesMeaningfulToken(workingWinTitle, winTitle))) {
            const openWins = await winEng.listWindows().catch(() => []);
            if (openWins.length > 0) {
              openWinNote = ` | OPEN WINDOWS: ${openWins.slice(0, 6).map((w) => `"${w.title}"`).join(", ")}`;
            }
          }

          if (!stallWarning) {
            stallWarning =
              `SELF-CHECK (${noChangeClickStreak} click(s) with no UI change): ` +
              `1) WINDOW: Active foreground is "${winTitle}"${workingWinTitle ? ` (working app: "${workingWinTitle}")` : ""}${openWinNote}. ` +
              `2) CLICK HIT: Last ${lastClickInfo.action} "${lastClickInfo.label}" at (${lastClickInfo.cx},${lastClickInfo.cy}) landed ${hitDesc}, and NOTHING changed on screen. ` +
              `3) ACTION: Check you are in the right window first (call focus_window if needed). Otherwise do NOT click the same spot — pick an exact Set-of-Marks badge [N] (click_mark) or uia_id, or try double_click / hotkey / scroll.`;
          }
        } else {
          noChangeClickStreak = 0;
          forceSomNext = false;
        }
      } else if (!stallWarning) {
        forceSomNext = false;
      }

      prevSnapshot = {
        hwnd: uiaData.hwnd,
        title: winTitle,
        elementKeys: curKeys,
        textsSig: curTextsSig
      };
      lastClickInfo = null;
      lastStepSwitchedWindow = false;

      const somElements = filterClickableSomElements(uiaData.elements || [], sw, newElementIds);
      const unnamedCount = somElements.filter((e) => !e.name?.trim()).length;
      const useSom = somElements.length > 0 && (forceSomNext || unnamedCount > 0 || /icon|tray|settings|wi-?fi|sound|volume|bluetooth/i.test(goal));

      let imgBuf: Buffer;
      let somRendered = false;
      if (useSom) {
        const somRes = await screenEng.renderSetOfMarksJpg(
          somElements.map((e) => ({ id: e.id, x: e.bounds.x, y: e.bounds.y, width: e.bounds.width, height: e.bounds.height }))
        );
        if (somRes.ok && somRes.buffer) {
          imgBuf = somRes.buffer;
          somRendered = true;
        } else {
          imgBuf = await screenshotDesktop({ format: "jpg" });
        }
      } else {
        imgBuf = await screenshotDesktop({ format: "jpg" });
      }

      if (token.cancelled) {
        const isSuperseded = token.cancelReason === "superseded";
        return {
          ok: false,
          status: isSuperseded ? "superseded" : "aborted_by_user",
          stepsExecuted,
          summary: isSuperseded ? "Desktop Pilot replaced by a newer request." : "Desktop Pilot stopped by user.",
          history
        };
      }

      const uiaDigest = buildCompactUiaDigest(uiaData.elements || [], sw, sh, uiaData.texts, newElementIds);
      const recentHistText = history.length > 0 ? history.slice(-6).map((h, i) => `${i + 1}. ${h}`).join("\n") : "(none yet)";
      const resumeVerifyBlock =
        cycle === 1 && resumeCp
          ? `CHECKPOINT VERIFY-AND-RESUME MODE (CRITICAL):\n` +
            `A prior Pilot run paused/stopped at step ${resumeCp.stepsExecuted} (status=${resumeCp.status}).\n` +
            `PREVIOUS GOAL: "${resumeCp.goal}"\n` +
            `STEPS COMPLETED BEFORE PAUSE:\n` +
            `${resumeCp.history.slice(-8).map((h, i) => `  ${i + 1}. ${h}`).join("\n")}\n` +
            `- FIRST verify on the CURRENT screenshot & foreground UI elements whether those prior steps are STILL intact on screen!\n` +
            `- If YES: DO NOT repeat already-done steps — resume from the NEXT uncompleted step.\n` +
            `- If NO: discard old progress and start cleanly from step 1 of the goal.\n\n`
          : "";

      const somRule = somRendered
        ? `1. SET-OF-MARKS ACTIVE: Every clickable control & tray icon has a red numbered badge [N] drawn at its TOP-LEFT corner (the ID N matches [id] in VISIBLE UI ELEMENTS). ALWAYS prefer action="click_mark" (with mark_id=N) or "click_uia" (with uia_id=N) for exact zero-miss pixel clicking! Only use "click_vision" for unboxed thumbnails/canvas.\n`
        : `1. Inspect BOTH the screenshot JPEG and VISIBLE UI ELEMENTS. Prefer action="click_uia" with exact 'uia_id' whenever listed. Use "click_vision" ONLY for unboxed graphics/thumbnails not in UIA.\n`;

      const plannerPrompt =
        `You are MEERA's Windows Desktop Pilot executing a UI goal accurately.\n` +
        `GOAL: ${goal}\n` +
        `PROGRESS: ${stepsExecuted}/${maxSteps} actions | SCREEN: ${sw}x${sh} | FOREGROUND WINDOW: "${winTitle}"\n` +
        resumeVerifyBlock +
        `RECENT HISTORY:\n${recentHistText}\n` +
        (stallWarning ? `ALERT: ${stallWarning}\n` : "") +
        `VISIBLE UI ELEMENTS:\n${uiaDigest}\n\n` +
        `RULES:\n` +
        somRule +
        `2. BATCHING: When sequential steps on THIS SAME screen are clear (e.g. click search box + type_text + hotkey "enter"), you may return an "actions" array of 1 to 3 steps: {"thought":"...","actions":[...]}. Stop the batch BEFORE any step that opens a new window/page.\n` +
        `3. SCROLL OVER TARGET: For scrolling inside a specific list/chat/sidebar, pass "over_uia_id" or "over" (element label) alongside "scroll_clicks" so cursor moves over that panel first.\n` +
        `4. Windows 10 Quick Settings / Action Center can also be opened immediately via hotkey "win+a".\n` +
        `5. NEVER close or send Alt+F4 / Ctrl+W to MEERA's own window! If foreground window is 'MEERA' while closing another app that already disappeared, return action="done".\n` +
        `6. NEVER click destructive/payment/purchase/delete-forever/shutdown buttons — return action="ask_user" with needs_confirmation=true.\n` +
        `7. STRICT GOAL SCOPE: Do ONLY what the GOAL explicitly asks — NEVER click Install, Get, Download, Send, Submit, or extra actions unless explicitly requested in GOAL! As soon as the exact requested state (e.g. search results / page open) is visible, return action="done" immediately.\n` +
        `8. AUTO-CLEAR ON TYPE: Input/search box existing text is shown as val="..." in VISIBLE UI ELEMENTS. 'type_text' and 'paste_text' automatically clear existing text (Ctrl+A + Backspace) before typing — do NOT waste extra hotkey turns clearing unless you want to append (pass "clear": false).\n` +
        `9. VERIFY BEFORE DONE: For uninstall/install/delete goals, wait/check on screen that the action actually completed (e.g. item disappeared from the list or progress started) before returning action="done".\n` +
        `Respond ONLY with valid JSON:\n` +
        `{"thought":"...","actions":[{"action":"click_mark|click_uia|click_vision|double_click|right_click|type_text|paste_text|hotkey|scroll|launch_app|focus_window|wait|done|ask_user","mark_id":number,"uia_id":number,"over_uia_id":number,"over":"panel","x_norm":0-1000,"y_norm":0-1000,"label":"short HUD label","text":"...","clear":true,"scroll_clicks":-4,"reason":"...","needs_confirmation":false}]}`;

      let rawPlan = "";
      let lastVisionErr: any = null;
      for (let vAttempt = 0; vAttempt < 3; vAttempt++) {
        if (token.cancelled) break;
        try {
          rawPlan = await opts.callVision(plannerPrompt, imgBuf, "image/jpeg", 15000);
          lastVisionErr = null;
          break;
        } catch (vErr: any) {
          lastVisionErr = vErr;
          const vMsg = String(vErr?.message || vErr);
          const isTransient = /timeout|abort|503|502|504|fetch failed|econnreset|etimedout|network/i.test(vMsg);
          if (!isTransient || vAttempt === 2 || token.cancelled) break;
          opts.onLog?.("DESKTOP_PILOT_VISION_RETRY", { id: token.id, step: stepsExecuted + 1, attempt: vAttempt + 1, error: vMsg.slice(0, 140) });
          await sleep(900);
        }
      }
      if (lastVisionErr && !token.cancelled) {
        return {
          ok: false,
          status: "error",
          stepsExecuted,
          summary: `Desktop Pilot vision step ${stepsExecuted + 1} failed after retries: ${lastVisionErr?.message || lastVisionErr}`,
          history,
          error: lastVisionErr?.message || String(lastVisionErr)
        };
      }
      if (token.cancelled) {
        const isSuperseded = token.cancelReason === "superseded";
        return {
          ok: false,
          status: isSuperseded ? "superseded" : "aborted_by_user",
          stepsExecuted,
          summary: isSuperseded ? "Desktop Pilot replaced by a newer request." : "Desktop Pilot stopped by user.",
          history
        };
      }

      const parsedBatch = parsePilotPlannerSteps(rawPlan);
      if (!parsedBatch || parsedBatch.steps.length === 0) {
        stallWarning = "Previous vision response was not valid JSON. Output strict JSON only.";
        history.push(`Cycle ${cycle}: planner parse error`);
        stepsExecuted++;
        continue;
      }

      for (const plan of parsedBatch.steps) {
        if (stepsExecuted >= maxSteps) break;
        if (token.cancelled) {
          const isSuperseded = token.cancelReason === "superseded";
          return {
            ok: false,
            status: isSuperseded ? "superseded" : "aborted_by_user",
            stepsExecuted,
            summary: isSuperseded ? "Desktop Pilot replaced by a newer request." : "Desktop Pilot stopped by user.",
            history
          };
        }

        const resolvedId = typeof plan.mark_id === "number" ? plan.mark_id : plan.uia_id;
        const targetUiaEl = typeof resolvedId === "number"
          ? (uiaData.elements || []).find((e) => e.id === resolvedId)
          : undefined;

        const riskReason = isHighRiskDecision(plan, targetUiaEl, goal);
        if (riskReason) {
          opts.onLog?.("DESKTOP_PILOT_CONFIRM_REQUIRED", { id: token.id, step: stepsExecuted + 1, reason: riskReason });
          return {
            ok: false,
            status: "needs_user_confirmation",
            stepsExecuted,
            summary: `Paused before high-risk step: ${riskReason}. Ask Sourabh to confirm before proceeding.`,
            history
          };
        }

        if (MEERA_SELF_WINDOW_RX.test(winTitle)) {
          const hkText = String(plan.text || "").trim().toLowerCase();
          const isSelfCloseHotkey = plan.action === "hotkey" && SELF_CLOSE_HOTKEY_RX.test(hkText);
          const isSelfCloseClick =
            (plan.action === "click_uia" || plan.action === "click_mark" || plan.action === "click_vision" || plan.action === "double_click") &&
            SELF_CLOSE_LABEL_RX.test(`${plan.label || ""} ${targetUiaEl?.name || ""}`);
          if (isSelfCloseHotkey || isSelfCloseClick) {
            stallWarning = "BLOCKED: Foreground window is MEERA herself — NEVER send close/Alt+F4 to MEERA! If the target app already closed, return action='done'; else call focus_window/launch_app first.";
            opts.onLog?.("DESKTOP_PILOT_SELF_PROTECTED", { id: token.id, step: stepsExecuted + 1, blockedAction: plan.action, winTitle });
            history.push(`Step ${stepsExecuted + 1}: blocked self-close on MEERA window`);
            stepsExecuted++;
            break;
          }
        }

        const stepLabel = plan.label || targetUiaEl?.name?.slice(0, 36) || plan.action;
        if (plan.action === "done") {
          sysEng.invalidateInstalledAppsCatalog();
          if (handoffProcedure) {
            // Track separately from replay_ok so true 0-LLM rate stays honest!
            await applyProcedureRunOutcome(handoffProcedure.id, goal, handoffProcedure.params, "takeover_ok", {
              failedStepId: handoffProcedure.failedStepId,
              durationMs: Date.now() - handoffProcedure.startedAt
            }).catch(() => {});
            handoffProcedure = null;
          }
          if (opts.onTraceCompleted && traceSnapshots.length > 0) {
            try {
              opts.onTraceCompleted({ goal, history: [...history], snapshots: [...traceSnapshots], windowTitle: winTitle, stepsExecuted });
            } catch {}
          }
          opts.onLog?.("DESKTOP_PILOT_STEP", { id: token.id, step: stepsExecuted, action: "done", label: stepLabel, windowTitle: winTitle.slice(0, 60) });
          return {
            ok: true,
            status: "completed",
            stepsExecuted,
            summary: plan.reason || plan.thought || "Desktop goal completed.",
            history
          };
        }

        if (plan.action === "ask_user") {
          opts.onLog?.("DESKTOP_PILOT_STEP", { id: token.id, step: stepsExecuted, action: "ask_user", label: stepLabel, windowTitle: winTitle.slice(0, 60) });
          return {
            ok: false,
            status: "ask_user",
            stepsExecuted,
            summary: plan.reason || plan.thought || "Need user input or confirmation to continue.",
            history
          };
        }

        // Spatial-bucket loop stagnation detection (use resolved UIA coords when x_norm/y_norm omitted)
        const effX = typeof plan.x_norm === "number" ? Math.round((plan.x_norm / 1000) * sw) : (targetUiaEl?.cx ?? -1);
        const effY = typeof plan.y_norm === "number" ? Math.round((plan.y_norm / 1000) * sh) : (targetUiaEl?.cy ?? -1);
        const bucketX = effX >= 0 ? Math.round(effX / 25) : -1;
        const bucketY = effY >= 0 ? Math.round(effY / 25) : -1;
        const actionSig = `${plan.action}:${stepLabel}:${bucketX}:${bucketY}:${plan.text ?? ""}:${winTitle}`;
        if (actionSig === lastSig) {
          repeatedSigCount++;
          if (repeatedSigCount >= 3) {
            return {
              ok: false,
              status: "ask_user",
              stepsExecuted,
              summary: `Stopped at step ${stepsExecuted + 1}: UI did not change after repeating '${stepLabel}' in the same screen region. Check screen or clarify next step.`,
              history
            };
          }
          stallWarning = `Your last action ('${stepLabel}') repeated without progress. Pick an exact Set-of-Marks badge 'mark_id' or Taskbar/UIA 'uia_id', hotkey (e.g. win+a, enter), scroll, or focus_window.`;
        } else {
          lastSig = actionSig;
          repeatedSigCount = 1;
          stallWarning = "";
        }

        stepsExecuted++;
        traceSnapshots.push({
          stepIndex: stepsExecuted - 1,
          windowTitle: winTitle,
          elements: (uiaData.elements || []).slice(0, 120).map((e) => ({
            name: e.name,
            type: e.type,
            auto_id: e.auto_id,
            is_enabled: e.is_enabled
          })),
          texts: (uiaData.texts || []).slice(0, 20)
        });
        opts.onLog?.("DESKTOP_PILOT_STEP", {
          id: token.id,
          step: stepsExecuted,
          action: plan.action,
          label: stepLabel,
          windowTitle: winTitle.slice(0, 60)
        });
        opts.onProgress?.({
          step: stepsExecuted,
          maxSteps,
          action: plan.action,
          label: stepLabel,
          windowTitle: winTitle,
          frameBase64: imgBuf.toString("base64")
        });

        const resolveClickCoords = (): { cx: number; cy: number; bounds?: { x: number; y: number; width: number; height: number } } | null => {
          if (targetUiaEl && Number.isFinite(targetUiaEl.cx) && Number.isFinite(targetUiaEl.cy)) {
            return { cx: targetUiaEl.cx, cy: targetUiaEl.cy, bounds: targetUiaEl.bounds };
          }
          if (typeof plan.x_norm === "number" && Number.isFinite(plan.x_norm) && typeof plan.y_norm === "number" && Number.isFinite(plan.y_norm)) {
            return {
              cx: Math.max(4, Math.min(sw - 4, Math.round((plan.x_norm / 1000) * sw))),
              cy: Math.max(4, Math.min(sh - 4, Math.round((plan.y_norm / 1000) * sh)))
            };
          }
          return null;
        };

        let outcome = "";
        let stopBatch = false;

        if (plan.action !== "wait") consecutiveWaitCount = 0;

        if (plan.action === "click_mark" || plan.action === "click_uia" || plan.action === "click_vision" || plan.action === "double_click" || plan.action === "right_click") {
          const coords = resolveClickCoords();
          if (!coords) {
            stallWarning = "Could not resolve click target. Specify valid mark_id, uia_id, or x_norm/y_norm (0..1000).";
            history.push(`Step ${stepsExecuted}: ${plan.action} skipped (no coords)`);
            break;
          }
          const btn = plan.action === "right_click" ? "right" : "left";
          const clicks = plan.action === "double_click" ? 2 : 1;
          lastClickInfo = {
            action: plan.action,
            label: stepLabel,
            cx: coords.cx,
            cy: coords.cy,
            wasTaskbar: Boolean(targetUiaEl?.is_taskbar),
            sourceWinTitle: winTitle,
            sourceHwnd: uiaData.hwnd
          };
          const clickRes = await inputEng.click(coords.cx, coords.cy, btn, clicks, true, {
            label: `Pilot ${stepsExecuted}/${maxSteps}: ${stepLabel}`.slice(0, 48),
            bounds: coords.bounds
          });
          if (clickRes.aborted) {
            return {
              ok: false,
              status: "aborted_by_user",
              stepsExecuted,
              summary: "Desktop Pilot aborted by user (Esc or mouse movement).",
              history: [...history, `Step ${stepsExecuted}: Aborted during ${stepLabel}`]
            };
          }
          outcome = clickRes.ok ? `clicked (${coords.cx},${coords.cy})` : (clickRes.result || "click failed");
          await sleep(parsedBatch.steps.length > 1 ? 120 : 240);
        } else if (plan.action === "type_text" || plan.action === "paste_text") {
          lastClickInfo = null;
          const coords = resolveClickCoords();
          if (coords) {
            const focusClick = await inputEng.click(coords.cx, coords.cy, "left", 1, true, {
              label: `Pilot ${stepsExecuted}/${maxSteps}: Focus input`.slice(0, 48),
              bounds: coords.bounds
            });
            if (focusClick.aborted) {
              return { ok: false, status: "aborted_by_user", stepsExecuted, summary: "Desktop Pilot aborted by user.", history };
            }
            await sleep(80);
          }
          const payload = String(plan.text || "");
          if (!payload) {
            stallWarning = `${plan.action} requires non-empty 'text'.`;
            history.push(`Step ${stepsExecuted}: empty text skipped`);
            break;
          }
          // Automatically clear existing text inside input/search boxes unless clear=false or password field
          const hasNonEmptyEdit = (uiaData.elements || []).some(
            (e) => !e.is_taskbar && !e.is_password && (e.type === "Edit" || e.type === "ComboBox") && Boolean(e.value)
          );
          const isTargetInput = Boolean(
            coords ||
            (targetUiaEl && !targetUiaEl.is_password && (targetUiaEl.type === "Edit" || targetUiaEl.type === "ComboBox" || targetUiaEl.type === "Document")) ||
            hasNonEmptyEdit
          );
          if (plan.clear !== false && isTargetInput) {
            await inputEng.pressHotkey("ctrl+a");
            await sleep(35);
            await inputEng.pressHotkey("backspace");
            await sleep(35);
          }
          const typeRes = plan.action === "paste_text"
            ? await inputEng.pasteText(payload)
            : await inputEng.typeText(payload);
          outcome = typeRes.ok ? `entered "${payload.slice(0, 40)}"` : (typeRes.result || "input blocked/failed");
          await sleep(160);
        } else if (plan.action === "hotkey") {
          lastClickInfo = null;
          lastStepSwitchedWindow = /win|alt\+tab|alt\+f4/i.test(String(plan.text || ""));
          const keys = String(plan.text || "").trim();
          if (!keys) {
            stallWarning = "hotkey requires 'text' like 'ctrl+l' or 'enter'.";
            break;
          }
          const hkRes = await inputEng.pressHotkey(keys);
          outcome = hkRes.ok ? `hotkey "${keys}"` : (hkRes.result || "hotkey failed");
          await sleep(220);
          stopBatch = true;
        } else if (plan.action === "scroll") {
          lastClickInfo = null;
          let overEl = typeof plan.over_uia_id === "number"
            ? (uiaData.elements || []).find((e) => e.id === plan.over_uia_id)
            : undefined;
          if (!overEl && plan.over) {
            const m = uiaEng.resolveTarget(uiaData.elements || [], plan.over);
            if (m.found && m.element) overEl = m.element;
          }
          if (overEl) {
            await inputEng.moveMouse(overEl.cx, overEl.cy, { label: `Hover ${overEl.name || "area"}`.slice(0, 40), state: "moving" });
            await sleep(60);
          }
          const clicks = Number.isFinite(plan.scroll_clicks) ? Number(plan.scroll_clicks) : -4;
          const scRes = await inputEng.scroll(clicks);
          outcome = scRes.ok ? `scrolled ${clicks}${overEl ? ` over "${overEl.name || overEl.id}"` : ""}` : "scroll failed";
          await sleep(180);
        } else if (plan.action === "launch_app") {
          lastClickInfo = null;
          lastStepSwitchedWindow = true;
          const appName = String(plan.text || "").trim();
          const lRes = sysEng.launch(appName);
          outcome = lRes.ok ? `launched "${appName}"` : (lRes.error || "launch failed");
          await sleep(1000);
          stopBatch = true;
        } else if (plan.action === "focus_window") {
          lastClickInfo = null;
          lastStepSwitchedWindow = true;
          const query = String(plan.text || "").trim();
          const fRes = await winEng.focus(query);
          outcome = fRes.ok ? `focused "${query}"` : (fRes.error || "focus failed");
          await sleep(240);
          stopBatch = true;
        } else if (plan.action === "wait") {
          lastClickInfo = null;
          consecutiveWaitCount++;
          const waitMs = consecutiveWaitCount >= 2 ? 1200 : 700;
          await sleep(waitMs);
          outcome = `waited ${waitMs}ms`;
          stopBatch = true;
        } else {
          stallWarning = `Unsupported action '${plan.action}'. Use one of the documented actions.`;
          outcome = `unsupported action '${plan.action}'`;
          stopBatch = true;
        }

        const fullStepLabel = (targetUiaEl?.name || plan.label || plan.action).slice(0, 120);
        const extraDetail = plan.action === "hotkey" && plan.text
          ? ` keys="${plan.text}"`
          : (plan.action === "type_text" || plan.action === "paste_text") && plan.text
            ? ` text="${String(plan.text).slice(0, 80)}"`
            : "";
        history.push(`Step ${stepsExecuted} (${plan.action} "${fullStepLabel}"${extraDetail}): ${outcome}`);
        if (stopBatch) break;
      }
    }

    if (handoffProcedure) {
      await applyProcedureRunOutcome(handoffProcedure.id, goal, handoffProcedure.params, "failed", {
        failedStepId: handoffProcedure.failedStepId,
        durationMs: Date.now() - handoffProcedure.startedAt,
        errorSummary: "Pilot takeover reached max_steps without completing."
      }).catch(() => {});
      handoffProcedure = null;
    }
    return {
      ok: false,
      status: "max_steps_reached",
      stepsExecuted: maxSteps,
      summary: `Reached ${maxSteps} Desktop Pilot steps without final 'done' confirmation. Check the screen to see current state.`,
      history
    };
  } catch (err: any) {
    return {
      ok: false,
      status: "error",
      stepsExecuted: history.length,
      summary: `Desktop Pilot error: ${err?.message || err}`,
      history,
      error: err?.message || String(err)
    };
  } finally {
    if (activePilotToken?.id === token.id) {
      activePilotToken = null;
    }
    if (activePilotPromise === runPromise) {
      activePilotPromise = null;
    }
  }
  })();
  activePilotPromise = runPromise;
  return runPromise;
}
