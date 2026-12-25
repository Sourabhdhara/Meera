import { WebSocket } from "ws";
import { FunctionResponseScheduling } from "@google/genai";
import {
  InputEngine,
  UIAutomationEngine,
  ScreenEngine,
  filterClickableSomElements,
  resolveUiaThenOcrTarget
} from "../desktop/index";
import {
  runDesktopPilotLoop,
  cancelActiveDesktopPilot,
  isDesktopPilotRunning,
  shouldAutoResumePilotCheckpoint,
  type PilotCheckpoint
} from "../pilot_mode";
import { dbListLearnedProcedures } from "../server_db";
import { generateEmbedding } from "../server_memory";
import { distillAndSaveProcedureTrace } from "../procedure_distiller";
import { logCommand, logLiveTrace } from "../utils/logger";

export interface ClickByVisionDeps {
  session: any;
  fc: any;
  apiKey: string;
  sessionEpisodeId: string;
  runGeminiVisionPrompt: (prompt: string, buf: Buffer, mime: string, apiKey: string, timeoutMs?: number) => Promise<string>;
  sendSafeToolResponse: (session: any, name: string, id: any, response: any, opts?: any) => void;
}

export async function handleClickByVision(deps: ClickByVisionDeps): Promise<void> {
  const { session, fc, apiKey, sessionEpisodeId, runGeminiVisionPrompt, sendSafeToolResponse } = deps;
  const tStart = Date.now();
  try {
    const desc = String(fc.args?.description || "").trim();
    const action = String(fc.args?.action || "click").toLowerCase();
    if (!desc) {
      sendSafeToolResponse(session, fc.name, fc.id, { ok: false, error: "description is required." });
      return;
    }
    const uiaEng = new UIAutomationEngine();
    const fgBefore = await uiaEng.getForegroundElements();
    const button = action === "right_click" ? "right" : "left";
    const clicks = action === "double_click" ? 2 : 1;
    const screenEng = new ScreenEngine();

    const sendClickResult = async (
      cx: number,
      cy: number,
      label: string,
      method: string,
      bounds?: { x: number; y: number; width: number; height: number }
    ) => {
      const durStr = `${((Date.now() - tStart) / 1000).toFixed(1)}s`;
      const clickRes = await new InputEngine().click(cx, cy, button, clicks, true, {
        label: label.slice(0, 48),
        bounds,
        durationLabel: durStr
      });
      await new Promise((r) => setTimeout(r, 320));
      const fgAfter = await uiaEng.getForegroundElements();
      const uiChanged =
        (fgAfter.title || "") !== (fgBefore.title || "") ||
        Math.abs(fgAfter.elements.length - fgBefore.elements.length) >= 2;
      logLiveTrace("CLICK_BY_VISION", {
        session: sessionEpisodeId,
        desc: desc.slice(0, 80),
        cx,
        cy,
        ok: clickRes.ok,
        aborted: Boolean(clickRes.aborted),
        method,
        uiChanged
      });
      sendSafeToolResponse(session, fc.name, fc.id, {
        ...clickRes,
        label: label.slice(0, 48),
        method,
        foreground_window: fgAfter.title || fgBefore.title,
        ui_changed: uiChanged
      });
    };

    const percMatch = await resolveUiaThenOcrTarget(uiaEng, screenEng, desc, undefined, fgBefore);
    if (percMatch.found && percMatch.score >= 0.86 && percMatch.cx !== undefined && percMatch.cy !== undefined) {
      const method = percMatch.isTaskbar
        ? "Taskbar MSAA + UIA"
        : (percMatch.score >= 0.88 && percMatch.method.includes("OCR") ? "Windows OCR (2x Upscaled)" : "UIA Exact Match");
      await sendClickResult(percMatch.cx, percMatch.cy, percMatch.label, method, percMatch.bounds);
      return;
    }

    const dims = await screenEng.getDimensions();
    const sw = dims.width || 1920;
    const sh = dims.height || 1080;
    const somElements = filterClickableSomElements(fgBefore.elements || [], sw);
    const somMarks = somElements.map((e) => ({ id: e.id, x: e.bounds.x, y: e.bounds.y, width: e.bounds.width, height: e.bounds.height }));
    const somRender: { ok: boolean; buffer?: Buffer; width?: number; height?: number } = somMarks.length > 0
      ? await screenEng.renderSetOfMarksJpg(somMarks)
      : { ok: false };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const screenshotDesktop = require("screenshot-desktop");
    const imgBuf: Buffer = somRender.ok && somRender.buffer ? somRender.buffer : await screenshotDesktop({ format: "jpg" });

    const somGuide = somRender.ok
      ? `Every clickable Windows/Taskbar/Tray control has a small red numbered badge [N] drawn at its TOP-LEFT corner.\n` +
        `FIRST check if your target has a red badge [N] — if YES, return "mark_id": N (100% exact pixel target!).\n` +
        `ONLY omit mark_id and use x_norm/y_norm (0..1000) if targeting an unboxed photo/thumbnail/custom canvas.\n`
      : `Return normalized 0..1000 center coordinates (x_norm, y_norm).\n`;

    const rawTxt = await runGeminiVisionPrompt(
      `Find the exact UI element matching: "${desc}".\n` +
      somGuide +
      `Note: Hindi/Devanagari song or video names may appear in Roman English on screen (e.g. 'तू ही मेरी शब है' = 'Tu Hi Meri Shab Hai', 'आपकी कशिश' = 'Aap Ki Kashish').\n` +
      `Respond ONLY with raw JSON: {"found":true|false,"mark_id":number|null,"x_norm":0-1000,"y_norm":0-1000,"w_norm":0-1000,"h_norm":0-1000,"label":"short name"}`,
      imgBuf,
      "image/jpeg",
      apiKey,
      8500
    );
    const jsonMatch = rawTxt.match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { found: false };
    if (!parsed?.found) {
      sendSafeToolResponse(session, fc.name, fc.id, { ok: false, found: false, error: `Could not visually locate '${desc}' on screen.` });
      return;
    }

    const markId = typeof parsed.mark_id === "number" ? parsed.mark_id : Number(parsed.mark_id);
    const markHit = Number.isFinite(markId) ? somElements.find((e) => e.id === markId) : undefined;
    if (markHit) {
      await sendClickResult(
        markHit.cx,
        markHit.cy,
        `${String(parsed.label || markHit.name || desc).slice(0, 38)} [Mark #${markHit.id}]`,
        "OpenUltron Set-of-Marks",
        markHit.bounds
      );
      return;
    }

    if (typeof parsed.x_norm !== "number" || typeof parsed.y_norm !== "number") {
      sendSafeToolResponse(session, fc.name, fc.id, { ok: false, found: false, error: `Could not visually locate '${desc}' on screen.` });
      return;
    }

    let cx = Math.max(4, Math.min(sw - 4, Math.round((parsed.x_norm / 1000) * sw)));
    let cy = Math.max(4, Math.min(sh - 4, Math.round((parsed.y_norm / 1000) * sh)));
    let bw = Math.round(((Number(parsed.w_norm) || 56) / 1000) * sw);
    let bh = Math.round(((Number(parsed.h_norm) || 36) / 1000) * sh);
    let methodLabel = "Gemini Vision (Fallback Coords)";

    if (bw <= 110 || bh <= 72 || cy >= sh - 90 || cy <= 95) {
      const cropW = 420;
      const cropH = 180;
      const cropX = Math.max(0, Math.min(sw - cropW, cx - Math.round(cropW / 2)));
      const cropY = Math.max(0, Math.min(sh - cropH, cy - Math.round(cropH / 2)));
      const zoom = await screenEng.captureRegionJpg(cropX, cropY, cropW, cropH);
      if (zoom.ok && zoom.buffer) {
        const fineRaw = await runGeminiVisionPrompt(
          `ZOOMED CROP (${zoom.width}x${zoom.height} px) centered near unboxed target "${desc}". ` +
          `Return the EXACT CENTER inside THIS zoomed crop in 0..1000 coords: ` +
          `{"found":true|false,"x_norm":0-1000,"y_norm":0-1000,"w_norm":0-1000,"h_norm":0-1000,"label":"short name"}`,
          zoom.buffer,
          "image/jpeg",
          apiKey,
          6500
        ).catch(() => "");
        const fineMatch = fineRaw.match(/\{[\s\S]*\}/);
        const fineParsed = fineMatch ? JSON.parse(fineMatch[0]) : null;
        if (fineParsed?.found && typeof fineParsed.x_norm === "number" && typeof fineParsed.y_norm === "number") {
          cx = Math.max(4, Math.min(sw - 4, Math.round(zoom.x + (fineParsed.x_norm / 1000) * zoom.width)));
          cy = Math.max(4, Math.min(sh - 4, Math.round(zoom.y + (fineParsed.y_norm / 1000) * zoom.height)));
          bw = Math.max(20, Math.round(((Number(fineParsed.w_norm) || 120) / 1000) * zoom.width));
          bh = Math.max(20, Math.round(((Number(fineParsed.h_norm) || 180) / 1000) * zoom.height));
          methodLabel = "Gemini Vision (Unboxed Zoom)";
        }
      }
    }

    const bounds = { x: Math.max(0, cx - Math.round(bw / 2)), y: Math.max(0, cy - Math.round(bh / 2)), width: bw, height: bh };
    await sendClickResult(cx, cy, `${String(parsed.label || desc).slice(0, 38)} [Vision]`, methodLabel, bounds);
  } catch (err: any) {
    sendSafeToolResponse(session, fc.name, fc.id, { ok: false, error: err?.message || String(err) });
  }
}

export interface RunDesktopPilotDeps {
  session: any;
  fc: any;
  apiKey: string;
  sessionEpisodeId: string;
  clientWs: WebSocket;
  isClientClosed: () => boolean;
  lastDirectAppActionAt: () => number;
  setLastPilotStartAt: (ts: number) => void;
  getLastPilotCheckpoint: () => PilotCheckpoint | null;
  setLastPilotCheckpoint: (cp: PilotCheckpoint | null) => void;
  resolveBenKeyPool: () => { apiKeys: string[] };
  runGeminiVisionPrompt: (prompt: string, buf: Buffer, mime: string, apiKey: string, timeoutMs?: number) => Promise<string>;
  deliverToVoiceWhenIdle: (chatId: string, text: string, isWaEscalation: boolean) => void;
  sendSafeToolResponse: (session: any, name: string, id: any, response: any, opts?: any) => void;
}

export async function handleRunDesktopPilot(deps: RunDesktopPilotDeps): Promise<void> {
  const {
    session,
    fc,
    apiKey,
    sessionEpisodeId,
    clientWs,
    isClientClosed,
    lastDirectAppActionAt,
    setLastPilotStartAt,
    getLastPilotCheckpoint,
    setLastPilotCheckpoint,
    resolveBenKeyPool,
    runGeminiVisionPrompt,
    deliverToVoiceWhenIdle,
    sendSafeToolResponse
  } = deps;

  try {
    const args = (fc.args || {}) as any;
    const action = String(args.action || "run").trim().toLowerCase();
    if (action === "stop") {
      const stopped = cancelActiveDesktopPilot();
      logLiveTrace("DESKTOP_PILOT_STOP_REQUESTED", { session: sessionEpisodeId, stopped });
      sendSafeToolResponse(session, fc.name, fc.id, { ok: true, stopped });
      return;
    }
    const goal = String(args.goal || "").trim();
    if (!goal) {
      sendSafeToolResponse(session, fc.name, fc.id, { ok: false, error: "goal is required when action='run'." });
      return;
    }
    if (isDesktopPilotRunning()) {
      logLiveTrace("DESKTOP_PILOT_ALREADY_RUNNING", { session: sessionEpisodeId, skippedGoal: goal.slice(0, 100) });
      sendSafeToolResponse(
        session,
        fc.name,
        fc.id,
        { ok: true, already_running: true, note: "Desktop Pilot is ALREADY running right now — let the active run finish instead of restarting it!" },
        { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false }
      );
      return;
    }
    const isPureDirectAppGoal = /^(?:uninstall|remove|delete|close|quit|exit)\s+[a-z0-9\s._\-]+$/i.test(goal) && !/store|settings|screen|click|ui/i.test(goal);
    if (Date.now() - lastDirectAppActionAt() < 3500 && /\b(?:uninstall|remove|close|quit)\b/i.test(goal)) {
      logLiveTrace("DESKTOP_PILOT_SUPPRESSED_DIRECT_TOOL", { session: sessionEpisodeId, skippedGoal: goal.slice(0, 100) });
      sendSafeToolResponse(
        session,
        fc.name,
        fc.id,
        { ok: true, suppressed_duplicate: true, note: "Direct tool (uninstall_application / close_application) already ran for this turn — do NOT run Pilot!" },
        { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false }
      );
      return;
    }
    if (isPureDirectAppGoal) {
      logLiveTrace("DESKTOP_PILOT_REDIRECT_DIRECT_TOOL", { session: sessionEpisodeId, skippedGoal: goal.slice(0, 100) });
      sendSafeToolResponse(
        session,
        fc.name,
        fc.id,
        { ok: false, redirect: "direct_tool", instruction: "Use 'uninstall_application(app_name)' or 'close_application(app_name)' directly instead of Desktop Pilot!" },
        { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false }
      );
      return;
    }
    setLastPilotStartAt(Date.now());
    const rawApp = typeof args.app_or_window === "string" ? args.app_or_window.trim() : undefined;
    const isMultiItemGoal = /\b(?:and|then|aur|phir|after\s+that|one\s+by\s+one)\b|,/i.test(goal);
    const maxSteps = args.max_steps !== undefined ? Number(args.max_steps) : (isMultiItemGoal ? 20 : 14);
    const prevCp = getLastPilotCheckpoint();
    const shouldResume = shouldAutoResumePilotCheckpoint(prevCp, goal, args.resume);
    const resumeCheckpoint = shouldResume ? prevCp : null;
    const effectiveGoal = resumeCheckpoint && /\b(?:continue|resume|aage|wahi|previous)\b/i.test(goal) && goal.split(/\s+/).length <= 8
      ? resumeCheckpoint.goal
      : goal;
    const appOrWindow = rawApp || resumeCheckpoint?.appOrWindow;
    let pilotQueryEmbedding: number[] | null = null;
    if (!resumeCheckpoint) {
      const existingProcs = await dbListLearnedProcedures({ scope: "pilot", limit: 1 }).catch(() => []);
      if (existingProcs.length > 0) {
        pilotQueryEmbedding = await generateEmbedding(apiKey, effectiveGoal).catch(() => null);
      }
    }
    logCommand(`DESKTOP_PILOT start${resumeCheckpoint ? " [RESUME_CHECKPOINT]" : ""}: ${effectiveGoal.slice(0, 140)}`);
    const result = await runDesktopPilotLoop({
      goal: effectiveGoal,
      appOrWindow,
      maxSteps,
      resumeCheckpoint,
      queryEmbedding: pilotQueryEmbedding,
      locale: "hi-IN",
      onTraceCompleted: (trace) => {
        const distillKey = resolveBenKeyPool().apiKeys[0] || apiKey;
        setImmediate(() => {
          void distillAndSaveProcedureTrace(trace, {
            apiKey: distillKey,
            locale: "hi-IN",
            scope: "pilot",
            onLog: (evName, data) => logLiveTrace(evName, { session: sessionEpisodeId, ...(data || {}) })
          }).catch(() => {});
        });
      },
      callVision: (prompt, buf, mime, timeoutMs) => runGeminiVisionPrompt(prompt, buf, mime, apiKey, timeoutMs || 15000),
      onProgress: (ev) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({
            type: "pilot_step",
            step: ev.step,
            maxSteps: ev.maxSteps,
            action: ev.action,
            label: ev.label,
            windowTitle: ev.windowTitle
          }));
        }
      },
      onLog: (evName, data) => logLiveTrace(evName, { session: sessionEpisodeId, ...(data || {}) })
    });
    if (result.status === "completed") {
      setLastPilotCheckpoint(null);
    } else if (result.status !== "superseded" && (result.history.length > 0 || result.stepsExecuted > 0)) {
      setLastPilotCheckpoint({
        goal: resumeCheckpoint ? resumeCheckpoint.goal : effectiveGoal,
        appOrWindow,
        history: [...(resumeCheckpoint?.history || []), ...result.history].slice(-15),
        stepsExecuted: (resumeCheckpoint?.stepsExecuted || 0) + result.stepsExecuted,
        status: result.status,
        stoppedAt: Date.now()
      });
    }
    logCommand(`DESKTOP_PILOT ${result.status} (steps=${result.stepsExecuted}): ${result.summary.slice(0, 140)}`);
    sendSafeToolResponse(
      session,
      fc.name,
      fc.id,
      { ...result, resumed_from_checkpoint: Boolean(resumeCheckpoint), checkpoint_saved: Boolean(getLastPilotCheckpoint()) },
      { scheduling: FunctionResponseScheduling.SILENT, willContinue: false }
    );
    if (result.status !== "superseded" && !isClientClosed()) {
      const statusMsg =
        result.status === "completed"
          ? `[DESKTOP_PILOT_UPDATE] status=completed steps=${result.stepsExecuted} | Summary: "${result.summary}". Proactively tell the user aloud RIGHT NOW in 1 short natural sentence that Desktop Pilot finished (only state what summary confirms).`
          : result.status === "ask_user" || result.status === "needs_user_confirmation" || result.status === "blocked_password"
            ? `[DESKTOP_PILOT_NEEDS_USER] status="${result.status}" steps=${result.stepsExecuted} | Message: "${result.summary}". Immediately inform the user aloud RIGHT NOW in 1 short natural sentence and ask what they want to do next.`
            : result.status === "max_steps_reached"
              ? `[DESKTOP_PILOT_PAUSED] status=max_steps_reached steps=${result.stepsExecuted} | Summary: "${result.summary}". Immediately tell the user aloud RIGHT NOW in 1 short natural sentence that Pilot paused partway and ask if they want to continue.`
              : result.status === "aborted_by_user"
                ? `[DESKTOP_PILOT_STOPPED] status=aborted_by_user steps=${result.stepsExecuted}. Tell the user aloud in 1 short sentence that Pilot stopped.`
                : `[DESKTOP_PILOT_ERROR] status="${result.status}" steps=${result.stepsExecuted} | Summary: "${result.summary}". Tell the user aloud RIGHT NOW in 1 short sentence what went wrong — NEVER promise "phir se koshish karti hoon" unless you actually call run_desktop_pilot right now!`;
      deliverToVoiceWhenIdle(`pilot_status_${Date.now()}`, statusMsg, false);
    }
  } catch (err: any) {
    sendSafeToolResponse(session, fc.name, fc.id, { ok: false, status: "error", error: err?.message || String(err) });
  }
}
