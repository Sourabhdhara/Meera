import { FunctionResponseScheduling } from "@google/genai";
import { logCommand } from "../utils/logger";

export interface StudyBoardHandlerDeps {
  session: any;
  fc: any;
  fcIdx: number;
  lastBoardCallIdx: number;
  apiKey: string;
  dialogueHistory: Array<{ role: string; text: string }>;
  studyBoardSteps: any[];
  getActiveStepIndex: () => number;
  setActiveStepIndex: (idx: number) => void;
  setCurrentBoardHighlights: (h: { stepId: string; items: string[]; boxes: Array<{ x: number; y: number; w: number; h: number; label?: string }> }) => void;
  clampBoardIndex: () => number;
  persistStudyBoardSteps: () => void;
  broadcastStudyBoard: (payload: any) => void;
  sendSafeToolResponse: (session: any, name: string, id: any, response: any, opts?: any) => void;
  analyzeStudyBoardLayout: (step: any) => { layoutMap: any; warnings: any[]; freeSpace: any; userHighlighted: any };
  resolveTargetElementIndices: (elements: any[], targetStr: string) => number[];
  shiftBoardElement: (el: any, dx: number, dy: number) => any;
  planStudyBoardElements: (prompt: string, prev: any, append: boolean, apiKey: string) => Promise<any>;
  parseStudyBoardElem: (el: any) => any;
  autoLayoutSceneElements: (elements: any[]) => any[];
  getStudyBoardElemBox: (el: any) => any;
  shiftStudyBoardElemY: (el: any, dy: number) => any;
}

export async function handleDrawStudyBoardTool(deps: StudyBoardHandlerDeps): Promise<void> {
  const {
    session,
    fc,
    fcIdx,
    lastBoardCallIdx,
    apiKey,
    dialogueHistory,
    studyBoardSteps,
    getActiveStepIndex,
    setActiveStepIndex,
    setCurrentBoardHighlights,
    clampBoardIndex,
    persistStudyBoardSteps,
    broadcastStudyBoard,
    sendSafeToolResponse,
    analyzeStudyBoardLayout,
    resolveTargetElementIndices,
    shiftBoardElement,
    planStudyBoardElements,
    parseStudyBoardElem,
    autoLayoutSceneElements,
    getStudyBoardElemBox,
    shiftStudyBoardElemY
  } = deps;

  const args: any = fc.args || {};
  const action = String(args.action || "draw").toLowerCase();
  const curIdx = clampBoardIndex();
  const curStep = curIdx >= 0 ? studyBoardSteps[curIdx] : null;
  if (action === "read") {
    const spatial = analyzeStudyBoardLayout(curStep);
    sendSafeToolResponse(session, fc.name, fc.id, {
      ok: true,
      stepNumber: curIdx >= 0 ? curIdx + 1 : 0,
      totalSteps: studyBoardSteps.length,
      title: curStep?.title || "",
      diagram_type: curStep?.diagram_type || "ready",
      font_style: curStep?.font_style || "handwritten",
      elements: Array.isArray(curStep?.elements) ? curStep.elements : [],
      notes: Array.isArray(curStep?.notes) ? curStep.notes : [],
      hasSvg: Boolean(curStep?.svg),
      layoutMap: spatial.layoutMap,
      warnings: spatial.warnings,
      freeSpace: spatial.freeSpace,
      userHighlighted: spatial.userHighlighted
    });
  } else if (action === "clear") {
    const recentUserTexts = dialogueHistory.filter((d) => d.role === "user").slice(-2).map((d) => d.text).join(" ");
    const userRequestedClear = /\b(clear|saaf|wipe|reset|hata|mita|mitta|delete|remove|empty)\b/i.test(recentUserTexts) && /\b(board|screen|sab|all|pura|poora|everything|slide|chhod|nayi?)\b/i.test(recentUserTexts);
    const hasSavedContent = studyBoardSteps.some((s) => (Array.isArray(s?.elements) && s.elements.length > 0) || (Array.isArray(s?.nodes) && s.nodes.length > 0) || Boolean(s?.svg));
    if (!hasSavedContent || userRequestedClear || args.confirm === true) {
      studyBoardSteps.length = 0;
      setActiveStepIndex(-1);
      setCurrentBoardHighlights({ stepId: "", items: [], boxes: [] });
      persistStudyBoardSteps();
      logCommand(`STUDY_BOARD act=clear wiped=true reason=${userRequestedClear ? "user_requested" : "empty_or_confirmed"}`);
      broadcastStudyBoard({ type: "study_board", payload: { action: "clear", timestamp: Date.now() }, stepIndex: -1, totalSteps: 0 });
      sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "board_cleared" }, { scheduling: FunctionResponseScheduling.SILENT, willContinue: false });
    } else {
      const freshStep = {
        id: `step_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        action: "draw",
        title: String(args.title || `Lesson Step ${studyBoardSteps.length + 1}`),
        diagram_type: "scene",
        font_style: "handwritten",
        elements: [],
        userElements: [],
        svg: "",
        nodes: [],
        notes: [],
        arrows: [],
        highlight: "",
        code: "",
        highlight_line: 0,
        caption: ""
      };
      studyBoardSteps.push(freshStep);
      if (studyBoardSteps.length > 40) studyBoardSteps.shift();
      setActiveStepIndex(studyBoardSteps.length - 1);
      persistStudyBoardSteps();
      logCommand(`STUDY_BOARD act=clear archived_prev=true totalSteps=${studyBoardSteps.length}`);
      broadcastStudyBoard({ type: "study_board_replay", steps: studyBoardSteps, activeIndex: getActiveStepIndex() });
      sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "opened_clean_slide_previous_preserved", step: getActiveStepIndex() + 1, totalSteps: studyBoardSteps.length, note: "Previous board archived to earlier slide so student data was not erased." });
    }
  } else if (action === "close") {
    broadcastStudyBoard({ type: "study_board", payload: { action: "close", timestamp: Date.now() }, stepIndex: curIdx, totalSteps: studyBoardSteps.length });
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "board_closed" }, { scheduling: FunctionResponseScheduling.SILENT, willContinue: false });
  } else if (action === "erase") {
    const targetStr = String(args.target || "").trim();
    let removedCount = 0;
    if (curStep && Array.isArray(curStep.elements) && targetStr) {
      const hitSet = new Set(resolveTargetElementIndices(curStep.elements, targetStr));
      if (hitSet.size > 0) {
        const before = curStep.elements.length;
        curStep.elements = curStep.elements.filter((_el: any, idx: number) => !hitSet.has(idx));
        removedCount = before - curStep.elements.length;
      }
      if (removedCount > 0) {
        persistStudyBoardSteps();
        broadcastStudyBoard({ type: "study_board", payload: curStep, stepIndex: curIdx, totalSteps: studyBoardSteps.length });
      }
    }
    if (targetStr) {
      broadcastStudyBoard({ type: "study_board_control", action: "erase_target", target: targetStr, timestamp: Date.now() });
    }
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "erased", removedCount, remainingElements: curStep?.elements?.length || 0 }, { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false });
  } else if (action === "move") {
    const targetStr = String(args.target || "").trim();
    const dx = Number(args.dx || 0);
    const dy = Number(args.dy || 0);
    let movedCount = 0;
    if (curStep && Array.isArray(curStep.elements) && targetStr && (dx !== 0 || dy !== 0)) {
      const hitSet = new Set(resolveTargetElementIndices(curStep.elements, targetStr));
      curStep.elements = curStep.elements.map((el: any, idx: number) => {
        if (hitSet.has(idx)) {
          movedCount++;
          return shiftBoardElement(el, dx, dy);
        }
        return el;
      });
      if (movedCount > 0) {
        persistStudyBoardSteps();
        broadcastStudyBoard({ type: "study_board", payload: curStep, stepIndex: curIdx, totalSteps: studyBoardSteps.length });
      }
    }
    broadcastStudyBoard({ type: "study_board_control", action: "move_target", target: targetStr, dx, dy, timestamp: Date.now() });
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "moved", movedCount }, { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false });
  } else if (action === "new_slide") {
    const newStep = {
      id: `step_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      action: "draw",
      title: args.title || `Slide ${studyBoardSteps.length + 1}`,
      diagram_type: args.diagram_type || "scene",
      font_style: args.font_style ? String(args.font_style) : "handwritten",
      elements: Array.isArray(args.elements) ? args.elements : [],
      svg: typeof args.svg === "string" ? args.svg : "",
      nodes: [],
      notes: [],
      arrows: [],
      highlight: "",
      code: "",
      highlight_line: 0,
      caption: ""
    };
    studyBoardSteps.push(newStep);
    if (studyBoardSteps.length > 40) studyBoardSteps.shift();
    setActiveStepIndex(studyBoardSteps.length - 1);
    persistStudyBoardSteps();
    broadcastStudyBoard({ type: "study_board", payload: newStep, stepIndex: getActiveStepIndex(), totalSteps: studyBoardSteps.length });
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, step: getActiveStepIndex() + 1, totalSteps: studyBoardSteps.length, status: "new_slide_created" }, { scheduling: FunctionResponseScheduling.SILENT, willContinue: false });
  } else if (action === "delete_slide") {
    if (curIdx >= 0 && curIdx < studyBoardSteps.length) {
      studyBoardSteps.splice(curIdx, 1);
      clampBoardIndex();
      persistStudyBoardSteps();
      broadcastStudyBoard({ type: "study_board_replay", steps: studyBoardSteps, activeIndex: getActiveStepIndex() });
    }
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, step: getActiveStepIndex() + 1, totalSteps: studyBoardSteps.length, status: "slide_deleted" }, { scheduling: FunctionResponseScheduling.SILENT, willContinue: false });
  } else if (action === "prev_slide" || action === "next_slide" || action === "goto_slide") {
    if (studyBoardSteps.length > 0) {
      if (action === "prev_slide") setActiveStepIndex(Math.max(0, curIdx - 1));
      else if (action === "next_slide") setActiveStepIndex(Math.min(studyBoardSteps.length - 1, curIdx + 1));
      else if (action === "goto_slide") {
        setActiveStepIndex(Math.max(0, Math.min(studyBoardSteps.length - 1, Number(args.slide_number || 1) - 1)));
      }
      broadcastStudyBoard({ type: "study_board_control", action: "goto_index", index: getActiveStepIndex(), timestamp: Date.now() });
    }
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, step: getActiveStepIndex() + 1, totalSteps: studyBoardSteps.length, status: action }, { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false });
  } else if (action === "undo" || action === "clear_ink" || action === "zoom" || action === "center" || action === "pan" || action === "font_size" || action === "theme" || action === "export_png") {
    broadcastStudyBoard({
      type: "study_board_control",
      action,
      zoom_level: args.zoom_level,
      dx: args.dx,
      dy: args.dy,
      font_delta: args.font_delta,
      theme: args.theme,
      timestamp: Date.now()
    });
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: `board_${action}` }, { scheduling: FunctionResponseScheduling.SILENT, willContinue: false });
  } else if (action === "highlight" && curStep && (args.target || args.highlight)) {
    const targetStr = String(args.target || args.highlight || "").trim();
    curStep.highlight = targetStr;
    persistStudyBoardSteps();
    broadcastStudyBoard({ type: "study_board_control", action: "highlight_target", target: targetStr, timestamp: Date.now() });
    sendSafeToolResponse(session, fc.name, fc.id, { ok: true, status: "highlighted", target: targetStr }, { scheduling: FunctionResponseScheduling.WHEN_IDLE, willContinue: false });
  } else {
    const prev = curStep;
    if (typeof args.plan_prompt === "string" && args.plan_prompt.trim() && (!Array.isArray(args.elements) || args.elements.length === 0)) {
      const planned = await planStudyBoardElements(args.plan_prompt, prev, args.append !== false, apiKey);
      if (planned) {
        args.elements = planned.elements;
        if (!args.title && planned.title) args.title = planned.title;
        if (!args.caption && planned.caption) args.caption = planned.caption;
        if (!args.diagram_type) args.diagram_type = "scene";
      }
    }
    const isInPlaceEdit = (action === "highlight" || action === "edit") && Boolean(prev);
    const hasArgElements = Array.isArray(args.elements) && args.elements.length > 0;
    const hasArgSvg = typeof args.svg === "string" && args.svg.trim().length > 0;
    const connectsToPrevDiagram = (() => {
      if (action !== "draw" || args.append === false || !prev || !Array.isArray(prev.elements) || prev.elements.length === 0 || !hasArgElements) return false;
      const prevCenters: Array<{ x: number; y: number }> = [];
      for (const pe of prev.elements) {
        const m = String(pe || "").match(/^(?:circle|ellipse|diamond|rect|box|text)\s+([\d.-]+)[,\s]+([\d.-]+)/i);
        if (m) prevCenters.push({ x: Number(m[1]), y: Number(m[2]) });
      }
      if (prevCenters.length === 0) return false;
      for (const ne of args.elements) {
        const lm = String(ne || "").match(/^(?:line|arrow)\s+([\d.-]+)[,\s]+([\d.-]+)[,\s]+([\d.-]+)[,\s]+([\d.-]+)/i);
        if (lm) {
          const pts = [{ x: Number(lm[1]), y: Number(lm[2]) }, { x: Number(lm[3]), y: Number(lm[4]) }];
          if (pts.some((p) => prevCenters.some((c) => Math.hypot(p.x - c.x, p.y - c.y) <= 55))) {
            return true;
          }
        }
      }
      return false;
    })();
    const prevHasElems = Boolean(prev && Array.isArray(prev.elements) && prev.elements.length > 0);
    const sanitizedArgElements = hasArgElements
      ? args.elements.map((el: any) => typeof el === "string" ? el.replace(/\\n/g, "\n") : el)
      : args.elements;
    if (hasArgElements) args.elements = sanitizedArgElements;
    const hasFullNewSceneHeader = (() => {
      if (!hasArgElements || args.elements.length < 4) return false;
      const firstEl = parseStudyBoardElem(args.elements[0]);
      if (!firstEl || (firstEl.kind !== "text" && firstEl.kind !== "label")) return false;
      const fy = firstEl.nums[1] ?? 100;
      const fsz = parseFloat(firstEl.parts[2] || "") || 16;
      return fy <= 75 && fsz >= 22;
    })();
    const isStepOrSameTopic = (() => {
      const newT = String(args.title || "").trim().toLowerCase();
      const oldT = String(prev?.title || "").trim().toLowerCase();
      if (/^(?:step|refined|update|insert|delete|split|next|part|example|cont)/i.test(newT)) return true;
      if (!newT || !oldT) return true;
      const words = (s: string) => s.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !["the", "and", "for", "with", "study", "board", "step"].includes(w));
      const oldWords = new Set(words(oldT));
      return words(newT).some((w) => oldWords.has(w));
    })();
    const isIncrementalDraw = Boolean(
      action === "draw" &&
      args.new_slide !== true &&
      args.append !== false &&
      prevHasElems &&
      (
        !hasFullNewSceneHeader ||
        isStepOrSameTopic ||
        (!hasArgElements && Array.isArray(args.notes) && args.notes.length > 0 && !hasArgSvg)
      )
    );
    const shouldAppend = (args.append === true || connectsToPrevDiagram || isIncrementalDraw || action === "highlight" || action === "edit") && Boolean(prev);
    const targetStr = String(args.target || "").trim();
    let resolvedNotes = Array.isArray(args.notes) && args.notes.length > 0 ? args.notes : (shouldAppend && prev ? prev.notes : []);
    const resolvedNodes = Array.isArray(args.nodes) && args.nodes.length > 0 ? args.nodes : (shouldAppend && prev ? prev.nodes : []);
    const resolvedSvg = hasArgSvg ? String(args.svg) : (shouldAppend && prev ? (prev.svg || "") : "");
    const preservePrevElementsOnNotesEdit = action === "edit" && Array.isArray(args.notes) && args.notes.length > 0 && !hasArgElements && !hasArgSvg && resolvedNodes.length === 0;
    const isAppendOnBoard = (args.append === true || connectsToPrevDiagram || isIncrementalDraw) && action !== "edit" && Boolean(prev) && Array.isArray(prev?.elements);
    let mergedElements: any[];
    if (hasArgElements) {
      if (isAppendOnBoard && prev && Array.isArray(prev.elements) && prev.elements.length > 0) {
        let newBlock = autoLayoutSceneElements(args.elements);
        if (!connectsToPrevDiagram) {
          const getBoxBounds = (list: any[]) => {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const el of list) {
              const b = getStudyBoardElemBox(el);
              if (!b) continue;
              if (b.x1 < minX) minX = b.x1;
              if (b.y1 < minY) minY = b.y1;
              if (b.x2 > maxX) maxX = b.x2;
              if (b.y2 > maxY) maxY = b.y2;
            }
            return { minX, minY, maxX, maxY };
          };
          const nb = getBoxBounds(newBlock);
          if (Number.isFinite(nb.minY)) {
            let relevantMaxY = -Infinity;
            for (const el of prev.elements) {
              const eb = getStudyBoardElemBox(el);
              if (!eb) continue;
              if (eb.x1 <= nb.maxX + 24 && eb.x2 >= nb.minX - 24 && eb.y2 > relevantMaxY) {
                relevantMaxY = eb.y2;
              }
            }
            if (Number.isFinite(relevantMaxY) && nb.minY < relevantMaxY + 32) {
              const blockDy = Math.ceil(relevantMaxY + 44 - nb.minY);
              newBlock = newBlock.map((el) => shiftStudyBoardElemY(el, blockDy));
            }
          }
        }
        mergedElements = [...prev.elements, ...newBlock];
      } else if (action === "edit" && prev && Array.isArray(prev.elements) && prev.elements.length > 0) {
        mergedElements = [...prev.elements];
      } else {
        mergedElements = args.elements;
      }
    } else {
      mergedElements = preservePrevElementsOnNotesEdit
        ? (prev && Array.isArray(prev.elements) ? [...prev.elements] : [])
        : (shouldAppend && prev && Array.isArray(prev.elements) ? [...prev.elements] : []);
    }
    if (action === "edit" && hasArgElements && prev && Array.isArray(prev.elements) && prev.elements.length > 0) {
      if (targetStr) {
        const matchIndices = resolveTargetElementIndices(prev.elements, targetStr);
        if (matchIndices.length > 0) {
          const firstMatch = matchIndices[0];
          const matchSet = new Set(matchIndices);
          const nextList: any[] = [];
          prev.elements.forEach((oldEl: any, idx: number) => {
            if (idx === firstMatch) nextList.push(...args.elements);
            else if (!matchSet.has(idx)) nextList.push(oldEl);
          });
          mergedElements = nextList;
        } else {
          const newBoxes = args.elements.map((nel: any) => ({ raw: nel, box: getStudyBoardElemBox(nel) }));
          const preserved = prev.elements.filter((oldEl: any) => {
            const ob = getStudyBoardElemBox(oldEl);
            if (!ob) return true;
            return !newBoxes.some(({ box: nb }: any) => nb && ob.kind === nb.kind && Math.abs(nb.y1 - ob.y1) < 28 && Math.abs(nb.x1 - ob.x1) < 80);
          });
          mergedElements = [...preserved, ...args.elements].sort((a: any, b: any) => {
            const pa = getStudyBoardElemBox(a), pb = getStudyBoardElemBox(b);
            return (pa ? pa.y1 : 200) - (pb ? pb.y1 : 200);
          });
        }
      } else if (args.elements.length < prev.elements.length) {
        const newBoxes = args.elements.map((nel: any) => ({ raw: nel, box: getStudyBoardElemBox(nel) }));
        const preserved = prev.elements.filter((oldEl: any) => {
          const ob = getStudyBoardElemBox(oldEl);
          if (!ob) return true;
          const isReplaced = newBoxes.some(({ box: nb }: any) => {
            if (!nb) return false;
            if ((ob.kind === "text" || ob.kind === "label") && (nb.kind === "text" || nb.kind === "label")) {
              const oTxt = ob.label.trim().toLowerCase();
              const nTxt = nb.label.trim().toLowerCase();
              if (Math.abs(nb.y1 - ob.y1) < 28 && Math.abs(nb.x1 - ob.x1) < 80) return true;
              if (oTxt && nTxt && oTxt.length >= 6 && (nTxt.startsWith(oTxt.slice(0, 12)) || oTxt.startsWith(nTxt.slice(0, 12)))) return true;
              return false;
            }
            const iw = Math.min(ob.x2, nb.x2) - Math.max(ob.x1, nb.x1);
            const ih = Math.min(ob.y2, nb.y2) - Math.max(ob.y1, nb.y1);
            if (iw > 4 && ih > 4 && ob.kind === nb.kind) {
              const inter = iw * ih;
              const minA = Math.max(1, Math.min((ob.x2 - ob.x1) * (ob.y2 - ob.y1), (nb.x2 - nb.x1) * (nb.y2 - nb.y1)));
              return inter / minA > 0.45;
            }
            return false;
          });
          return !isReplaced;
        });
        if (preserved.length > 0) {
          mergedElements = [...preserved, ...args.elements].sort((a: any, b: any) => {
            const pa = getStudyBoardElemBox(a), pb = getStudyBoardElemBox(b);
            return (pa ? pa.y1 : 200) - (pb ? pb.y1 : 200);
          });
        }
      } else {
        mergedElements = args.elements;
      }
    }
    let resolvedDiagramType = args.diagram_type || (hasArgElements || hasArgSvg ? "scene" : (shouldAppend && prev ? prev.diagram_type : "scene"));
    if (resolvedNodes.length === 0 && !resolvedSvg && Array.isArray(resolvedNotes) && resolvedNotes.length > 0) {
      const existingTexts = new Set(mergedElements.map((el: any) => String(el || "").toLowerCase()));
      const noteElems: string[] = [];
      let ny = 44;
      const hdr = String(args.title || (shouldAppend && prev ? prev.title : "")).trim();
      if (hdr && !mergedElements.some((el: any) => /^(?:text|label)\s/i.test(String(el || "")))) {
        noteElems.push(`text 44,${ny}|${hdr}|24|#fbbf24`);
        ny += 50;
      }
      for (const rawN of resolvedNotes) {
        const txt = String(rawN || "").trim();
        if (!txt || existingTexts.has(txt.toLowerCase()) || Array.from(existingTexts).some((et) => et.includes(txt.slice(0, 24).toLowerCase()))) continue;
        noteElems.push(`text 44,${ny}|${txt}|18|#f8fafc`);
        ny += Math.max(1, Math.ceil((txt.length * 10.5) / 760)) * 28 + 14;
      }
      if (noteElems.length > 0) {
        const nb = noteElems.reduce((maxY, nel) => {
          const bx = getStudyBoardElemBox(nel);
          return bx ? Math.max(maxY, bx.y2) : maxY;
        }, 0);
        mergedElements = [
          ...noteElems,
          ...mergedElements.map((el: any) => {
            const bx = getStudyBoardElemBox(el);
            if (bx && bx.y1 < nb + 24 && bx.x1 < 560) {
              return shiftStudyBoardElemY(el, Math.ceil(nb + 28 - bx.y1));
            }
            return el;
          })
        ];
      }
      resolvedNotes = [];
      resolvedDiagramType = "scene";
    }
    if (action === "edit" && targetStr && args.replacement !== undefined && Array.isArray(mergedElements)) {
      const rep = String(args.replacement);
      const isFullSpec = /^(text|label|rect|box|circle|ellipse|oval|diamond|line|arrow|curve|poly|polygon|polyline)\s+[\d-]/i.test(rep.trim());
      const escTarget = targetStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const subRe = new RegExp(escTarget, "gi");
      const repMatchSet = new Set(resolveTargetElementIndices(mergedElements, targetStr));
      mergedElements = mergedElements.map((el: any, idx: number) => {
        if (!repMatchSet.has(idx) || typeof el !== "string") return el;
        if (isFullSpec) return rep.trim();
        const parsed = parseStudyBoardElem(el);
        if (parsed && parsed.parts.length >= 2) {
          const nextParts = [...parsed.parts];
          const curLabel = nextParts[1] || "";
          nextParts[1] = curLabel.trim().toLowerCase() === targetStr.toLowerCase() || /^#\d+$/.test(targetStr) || (/^\d+$/.test(targetStr) && curLabel.trim() === targetStr)
            ? rep
            : (curLabel.toLowerCase().includes(targetStr.toLowerCase()) ? curLabel.replace(subRe, rep) : rep);
          if (parsed.groupId) nextParts.push(`group=${parsed.groupId}`);
          return nextParts.join("|");
        }
        return rep;
      });
    }
    if (Array.isArray(mergedElements) && mergedElements.length > 0 && !isAppendOnBoard && (action === "draw" || (action === "edit" && (hasArgElements || args.replacement !== undefined)))) {
      mergedElements = autoLayoutSceneElements(mergedElements);
    }
    if (action === "draw" && mergedElements.length === 0 && resolvedNodes.length === 0 && !resolvedSvg && resolvedNotes.length === 0 && !args.code && !args.caption) {
      sendSafeToolResponse(session, fc.name, fc.id, {
        ok: false,
        error: "Nothing to draw — pass elements/svg/nodes, or use action='new_slide' for an empty slide, or action='edit' to update the current slide."
      });
      return;
    }
    const createNewSlide = args.new_slide === true || !prev || curIdx < 0 || (action === "draw" && !isAppendOnBoard && prevHasElems && !isStepOrSameTopic);
    const updateExistingSlide = !createNewSlide;
    const stepPacket = {
      id: updateExistingSlide && prev ? prev.id : `step_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      action: "draw",
      title: String(args.title || (shouldAppend && prev ? prev.title : "Study Board")).replace(/\\n/g, " ").trim(),
      diagram_type: resolvedDiagramType,
      font_style: args.font_style ? String(args.font_style) : (shouldAppend && prev && prev.font_style ? prev.font_style : "handwritten"),
      elements: mergedElements,
      userElements: updateExistingSlide && Array.isArray(prev?.userElements) ? prev.userElements : [],
      svg: resolvedSvg,
      nodes: resolvedNodes,
      notes: resolvedNotes,
      arrows: Array.isArray(args.arrows) && args.arrows.length > 0 ? args.arrows : (shouldAppend && prev ? prev.arrows : []),
      highlight: args.highlight !== undefined ? String(args.highlight) : (shouldAppend && prev ? prev.highlight : ""),
      code: args.code !== undefined ? String(args.code) : (shouldAppend && prev ? prev.code : ""),
      highlight_line: args.highlight_line !== undefined ? Number(args.highlight_line) : (shouldAppend && prev ? prev.highlight_line : 0),
      caption: args.caption !== undefined ? String(args.caption) : (shouldAppend && prev ? prev.caption : "")
    };
    let targetIdx: number;
    if (updateExistingSlide && curIdx >= 0) {
      studyBoardSteps[curIdx] = stepPacket;
      targetIdx = curIdx;
    } else {
      studyBoardSteps.push(stepPacket);
      if (studyBoardSteps.length > 40) studyBoardSteps.shift();
      targetIdx = studyBoardSteps.length - 1;
    }
    setActiveStepIndex(targetIdx);
    persistStudyBoardSteps();
    logCommand(`STUDY_BOARD act=${action}${targetStr ? ` target=${targetStr.slice(0, 24)}` : ""} ${stepPacket.diagram_type} "${stepPacket.title}" (nodes=${stepPacket.nodes?.length || 0}, elems=${stepPacket.elements?.length || 0}, svg=${Boolean(stepPacket.svg)})`);
    broadcastStudyBoard({ type: "study_board", payload: stepPacket, stepIndex: targetIdx, totalSteps: studyBoardSteps.length });
    const spatial = analyzeStudyBoardLayout(stepPacket);
    const hasLayoutWarnings = spatial.warnings.length > 0;
    const isLastInBoardBatch = fcIdx === lastBoardCallIdx;
    sendSafeToolResponse(
      session,
      fc.name,
      fc.id,
      {
        ok: true,
        step: targetIdx + 1,
        totalSteps: studyBoardSteps.length,
        status: isInPlaceEdit ? "edited_on_study_board" : "drawn_on_study_board",
        layoutMap: spatial.layoutMap,
        warnings: spatial.warnings,
        freeSpace: spatial.freeSpace,
        ...(hasLayoutWarnings ? { fixHint: "Overlap or out-of-bounds detected! Call draw_study_board(action='edit') to fix placement cleanly." } : {})
      },
      {
        scheduling: !isLastInBoardBatch
          ? FunctionResponseScheduling.SILENT
          : FunctionResponseScheduling.WHEN_IDLE,
        willContinue: false
      }
    );
  }
}
