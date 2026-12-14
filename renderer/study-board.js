(function () {
  const diagramCanvas = document.getElementById("diagram-canvas");
  const inkCanvas = document.getElementById("ink-canvas");
  const ctx = diagramCanvas.getContext("2d");
  const inkCtx = inkCanvas.getContext("2d");
  const titleEl = document.getElementById("board-title");
  const pillEl = document.getElementById("diagram-pill");
  const stepLabelEl = document.getElementById("step-label");
  const captionEl = document.getElementById("caption-box");
  const emptyHintEl = document.getElementById("empty-hint");
  const boardStage = document.getElementById("board-stage");
  const codePane = document.getElementById("code-pane");
  const paneResizer = document.getElementById("pane-resizer");
  const codeBody = document.getElementById("code-body");
  const wsDot = document.getElementById("ws-dot");
  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const btnDelSlide = document.getElementById("btn-del-slide");
  const btnZoomOut = document.getElementById("btn-zoom-out");
  const btnZoomIn = document.getElementById("btn-zoom-in");
  const btnZoomFit = document.getElementById("btn-zoom-fit");
  const zoomLabelEl = document.getElementById("zoom-label");
  const btnPan = document.getElementById("btn-pan");
  const btnFontDown = document.getElementById("btn-font-down");
  const btnFontUp = document.getElementById("btn-font-up");
  const btnTheme = document.getElementById("btn-theme");
  const btnExportPng = document.getElementById("btn-export-png");
  const btnNewSlide = document.getElementById("btn-new-slide");
  const btnPen = document.getElementById("btn-pen");
  const btnHighlighter = document.getElementById("btn-highlighter");
  const btnTextTool = document.getElementById("btn-text-tool");
  const btnShapeTool = document.getElementById("btn-shape-tool");
  const shapeKindSelect = document.getElementById("shape-kind-select");
  const btnFillTool = document.getElementById("btn-fill-tool");
  const btnCopy = document.getElementById("btn-copy");
  const btnPaste = document.getElementById("btn-paste");
  const dotPen = document.getElementById("dot-pen");
  const dotMark = document.getElementById("dot-mark");
  const dotText = document.getElementById("dot-text");
  const dotFill = document.getElementById("dot-fill");
  const customColorPicker = document.getElementById("custom-color-picker");
  const btnSelect = document.getElementById("btn-select");
  const btnGroup = document.getElementById("btn-group");
  const btnUngroup = document.getElementById("btn-ungroup");
  const btnMove = document.getElementById("btn-move");
  const btnSmartInk = document.getElementById("btn-smart-ink");
  const smartInkChip = document.getElementById("smart-ink-chip");
  const smartInkLabel = document.getElementById("smart-ink-label");
  const btnSmartApply = document.getElementById("btn-smart-apply");
  const btnSmartDismiss = document.getElementById("btn-smart-dismiss");
  const btnEditSlide = document.getElementById("btn-edit-slide");
  const editModal = document.getElementById("edit-modal");
  const editModalText = document.getElementById("edit-modal-text");
  const btnEditSave = document.getElementById("btn-edit-save");
  const btnEditCancel = document.getElementById("btn-edit-cancel");
  const btnUserFont = document.getElementById("btn-user-font");
  const btnEraser = document.getElementById("btn-eraser");
  const btnUndoInk = document.getElementById("btn-undo-ink");
  const btnClearInk = document.getElementById("btn-clear-ink");
  const btnClearAll = document.getElementById("btn-clear-all");
  const canvasPaneEl = document.getElementById("canvas-pane");
  const askForm = document.getElementById("ask-form");
  const askInput = document.getElementById("ask-input");
  const btnLockMode = document.getElementById("btn-lock-mode");

  const steps = [];
  const inkPathsPerStep = new Map();
  const undoHistoryPerStep = new Map();
  const svgImageCache = new Map();
  let currentIndex = -1;
  let notesScrollY = 0;
  let notesMaxScroll = 0;
  let camZoom = 1;
  let camPanX = 0;
  let camPanY = 0;
  let userMovedCamera = false;
  let isPanning = false;
  let isSpacePressed = false;
  let panLastScreen = null;
  let notesFontPx = 17;
  try {
    const savedFont = Number(window.localStorage && window.localStorage.getItem("meera_board_font_px"));
    if (savedFont >= 13 && savedFont <= 24) notesFontPx = savedFont;
  } catch {}
  let animFrameId = null;
  let animProgress = 1;
  let activeTool = "pen";
  let activeShapeKind = "rect";
  let penColor = "#fbbf24";
  let textColor = "#f8fafc";
  let markColor = "#fde047";
  let fillColor = "#38bdf8";
  let activeColor = penColor;
  function getActiveColorForTool(tool = activeTool) {
    if (tool === "highlighter") return markColor;
    if (tool === "text") return textColor;
    if (tool === "fill") return fillColor;
    return penColor;
  }
  function hexToRgba(hex, alpha) {
    const clean = String(hex || "").trim().replace(/^#/, "");
    let r = 253, g = 224, b = 71;
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      r = parseInt(clean.slice(0, 2), 16);
      g = parseInt(clean.slice(2, 4), 16);
      b = parseInt(clean.slice(4, 6), 16);
    } else if (/^[0-9a-fA-F]{3}$/.test(clean)) {
      r = parseInt(clean[0] + clean[0], 16);
      g = parseInt(clean[1] + clean[1], 16);
      b = parseInt(clean[2] + clean[2], 16);
    }
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  function syncColorUI() {
    if (dotPen) dotPen.style.background = penColor;
    if (dotMark) dotMark.style.background = markColor;
    if (dotText) dotText.style.background = textColor;
    if (dotFill) dotFill.style.background = fillColor;
    const cur = getActiveColorForTool();
    activeColor = cur;
    const normCur = String(cur || "").toLowerCase();
    document.querySelectorAll(".pen-btn").forEach((b) => {
      const bc = String(b.dataset.color || "").toLowerCase();
      b.classList.toggle("active", bc === normCur);
    });
    if (customColorPicker && /^#[0-9a-f]{6}$/i.test(normCur)) {
      customColorPicker.value = normCur;
    }
  }
  let isDrawingInk = false;
  let isLocked = false;
  try {
    isLocked = window.localStorage && window.localStorage.getItem("meera_board_locked") === "true";
  } catch (e) {}

  function updateLockUI() {
    if (btnLockMode) {
      btnLockMode.innerText = isLocked ? "🔒" : "🔓";
      btnLockMode.title = isLocked ? "Unlock Board" : "Lock Board";
    }
    if (inkCanvas) {
      inkCanvas.style.pointerEvents = isLocked ? "none" : "auto";
    }
  }
  updateLockUI();
  let currentInkPath = null;
  let ws = null;
  let smartInkEnabled = true;
  let selectedInkIndices = new Set();
  let selectedElemIndices = new Set();
  let marqueeRect = null;
  let shapeDraft = null;
  let boardClipboard = null;
  let pasteSerial = 0;
  let isDraggingSelection = false;
  let isLongPressGrab = false;
  let longPressTimer = null;
  let longPressStartScreen = null;
  let selectionDragLastWorld = null;
  let smartOcrTimer = null;
  let pendingSmartCandidate = null;

  function getElemGroupId(rawElem) {
    const m = String(rawElem || "").match(/\|group=([^|\s]+)/i);
    return m ? m[1] : "";
  }

  function setElemGroupId(rawElem, groupId) {
    const cleaned = String(rawElem || "").replace(/\|group=[^|\s]+/gi, "").trim();
    return groupId ? `${cleaned}|group=${groupId}` : cleaned;
  }

  function clearSelection() {
    selectedInkIndices.clear();
    selectedElemIndices.clear();
    marqueeRect = null;
  }

  function selectGroupMembers(step, seedGroupId) {
    if (!seedGroupId || !step) return;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    inkArr.forEach((p, idx) => {
      if (p && p.groupId === seedGroupId) selectedInkIndices.add(idx);
    });
    if (Array.isArray(step.elements)) {
      step.elements.forEach((el, idx) => {
        if (getElemGroupId(el) === seedGroupId) selectedElemIndices.add(idx);
      });
    }
  }

  function getInkPathBounds(p) {
    if (!p) return null;
    if (p.tool === "highlight_shape") {
      if (p.kind === "circle") return { minX: p.cx - p.r, minY: p.cy - p.r, maxX: p.cx + p.r, maxY: p.cy + p.r };
      return { minX: p.x, minY: p.y, maxX: p.x + (p.w || 20), maxY: p.y + (p.h || 20) };
    }
    if (!Array.isArray(p.points) || p.points.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pt of p.points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    return { minX, minY, maxX, maxY };
  }

  function getSelectionBounds(step) {
    if (!step || (selectedInkIndices.size === 0 && selectedElemIndices.size === 0)) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (const idx of selectedInkIndices) {
      const b = getInkPathBounds(inkArr[idx]);
      if (!b) continue;
      minX = Math.min(minX, b.minX);
      minY = Math.min(minY, b.minY);
      maxX = Math.max(maxX, b.maxX);
      maxY = Math.max(maxY, b.maxY);
    }
    const boxes = getSceneElementBoxes(step);
    for (const b of boxes) {
      if (typeof b.elemIdx === "number" && selectedElemIndices.has(b.elemIdx)) {
        minX = Math.min(minX, b.minX);
        minY = Math.min(minY, b.minY);
        maxX = Math.max(maxX, b.maxX);
        maxY = Math.max(maxY, b.maxY);
      }
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }

  function shiftSelectionBy(step, dx, dy) {
    if (!step) return;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (const idx of selectedInkIndices) {
      const p = inkArr[idx];
      if (!p) continue;
      if (p.tool === "highlight_shape") {
        if (p.kind === "circle" || p.kind === "ellipse" || p.kind === "diamond") { p.cx += dx; p.cy += dy; }
        else { p.x += dx; p.y += dy; }
      } else if (Array.isArray(p.points)) {
        for (const pt of p.points) { pt.x += dx; pt.y += dy; }
      }
    }
    if (selectedElemIndices.size > 0 && Array.isArray(step.elements)) {
      const { fitScale } = getCanvasFitMetrics(step);
      for (const idx of selectedElemIndices) {
        const oldRaw = step.elements[idx];
        if (!oldRaw) continue;
        const nextRaw = shiftElementSpec(oldRaw, dx / fitScale, dy / fitScale);
        step.elements[idx] = nextRaw;
        if (Array.isArray(step.userElements)) {
          const ui = step.userElements.indexOf(oldRaw);
          if (ui >= 0) step.userElements[ui] = nextRaw;
        }
      }
    }
  }

  function updateElemWithGroup(step, idx, groupId) {
    if (!step || !Array.isArray(step.elements) || !step.elements[idx]) return;
    const oldRaw = step.elements[idx];
    const nextRaw = setElemGroupId(oldRaw, groupId);
    step.elements[idx] = nextRaw;
    if (Array.isArray(step.userElements)) {
      const ui = step.userElements.indexOf(oldRaw);
      if (ui >= 0) step.userElements[ui] = nextRaw;
    }
  }

  function groupCurrentSelection() {
    if (currentIndex < 0 || !steps[currentIndex]) return;
    const step = steps[currentIndex];
    const total = selectedInkIndices.size + selectedElemIndices.size;
    if (total < 2) {
      if (captionEl) captionEl.textContent = "Select 2+ items first (use Select tool & drag a box or Shift+click), then click Group (Ctrl+G).";
      return;
    }
    pushUndoSnapshot(step);
    const gid = `g_${Date.now().toString(36)}`;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (const idx of selectedInkIndices) {
      if (inkArr[idx]) inkArr[idx].groupId = gid;
    }
    if (Array.isArray(step.elements)) {
      for (const idx of selectedElemIndices) updateElemWithGroup(step, idx, gid);
    }
    syncCurrentStep(step);
    if (captionEl) captionEl.textContent = `Grouped ${total} items — drag them together with Select, or Ungroup (Ctrl+Shift+G).`;
    redrawInk();
  }

  function ungroupCurrentSelection() {
    if (currentIndex < 0 || !steps[currentIndex]) return;
    const step = steps[currentIndex];
    if (selectedInkIndices.size + selectedElemIndices.size === 0) {
      if (captionEl) captionEl.textContent = "Click a grouped item with Select first, then click Ungroup.";
      return;
    }
    pushUndoSnapshot(step);
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (const idx of selectedInkIndices) {
      if (inkArr[idx]) delete inkArr[idx].groupId;
    }
    if (Array.isArray(step.elements)) {
      for (const idx of selectedElemIndices) updateElemWithGroup(step, idx, "");
    }
    syncCurrentStep(step);
    if (captionEl) captionEl.textContent = "Selection ungrouped.";
    redrawInk();
  }

  function hideSmartInkChip() {
    pendingSmartCandidate = null;
    if (smartInkChip) smartInkChip.style.display = "none";
  }

  function scheduleSmartInkOcr(step) {
    if (!smartInkEnabled || !step || !smartInkChip) return;
    if (smartOcrTimer) clearTimeout(smartOcrTimer);
    smartOcrTimer = setTimeout(async () => {
      try {
        const arr = inkPathsPerStep.get(step.id) || [];
        const penIndices = [];
        const now = Date.now();
        for (let i = Math.max(0, arr.length - 20); i < arr.length; i++) {
          const p = arr[i];
          if (p && p.tool === "pen" && (!p.createdAt || now - p.createdAt < 5500)) {
            penIndices.push(i);
          }
        }
        if (penIndices.length === 0) return;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const idx of penIndices) {
          const b = getInkPathBounds(arr[idx]);
          if (!b) continue;
          minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY);
          maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY);
        }
        if (!Number.isFinite(minX) || maxX - minX < 8 || maxY - minY < 8) return;
        const pad = 18;
        const w = Math.min(540, Math.max(48, Math.round(maxX - minX + pad * 2)));
        const h = Math.min(280, Math.max(48, Math.round(maxY - minY + pad * 2)));
        const off = document.createElement("canvas");
        off.width = w; off.height = h;
        const octx = off.getContext("2d");
        octx.fillStyle = "#0f172a";
        octx.fillRect(0, 0, w, h);
        octx.strokeStyle = "#f8fafc";
        octx.lineWidth = 4;
        octx.lineCap = "round";
        octx.lineJoin = "round";
        for (const idx of penIndices) {
          const pts = arr[idx].points || [];
          if (pts.length === 1) {
            octx.fillStyle = "#f8fafc";
            octx.beginPath();
            octx.arc(pts[0].x - minX + pad, pts[0].y - minY + pad, 2.5, 0, Math.PI * 2);
            octx.fill();
            continue;
          }
          if (pts.length < 2) continue;
          octx.beginPath();
          octx.moveTo(pts[0].x - minX + pad, pts[0].y - minY + pad);
          for (let k = 1; k < pts.length; k++) octx.lineTo(pts[k].x - minX + pad, pts[k].y - minY + pad);
          octx.stroke();
        }
        const apiBase = window.location.protocol === "file:" ? "http://127.0.0.1:3000" : "";
        const resp = await fetch(`${apiBase}/api/board/recognize-ink`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ imageBase64: off.toDataURL("image/png") })
        });
        const data = await resp.json();
        if (!data || !data.ok) return;
        const maxPaneW = Math.max(260, (canvasPaneEl ? canvasPaneEl.clientWidth : 900) - 240);
        const maxPaneH = Math.max(120, (canvasPaneEl ? canvasPaneEl.clientHeight : 560) - 52);
        const chipX = Math.min(maxPaneW, Math.max(12, Math.round(minX * camZoom + camPanX)));
        const chipY = Math.min(maxPaneH, Math.max(12, Math.round(maxY * camZoom + camPanY + 10)));
        if (data.kind === "text" && data.text && String(data.text).trim()) {
          pendingSmartCandidate = { stepId: step.id, penIndices, kind: "text", text: String(data.text).trim(), minX, minY, maxX, maxY };
          smartInkLabel.textContent = `✨ Convert to "${pendingSmartCandidate.text}"`;
          smartInkChip.style.left = `${chipX}px`;
          smartInkChip.style.top = `${chipY}px`;
          smartInkChip.style.display = "inline-flex";
          if (captionEl) captionEl.textContent = `Smart Pen detected "${pendingSmartCandidate.text}" — click Convert on the chip.`;
        } else if (data.kind === "shape" && data.shape && String(data.shape).trim()) {
          const shapeKind = String(data.shape).trim().toLowerCase();
          pendingSmartCandidate = { stepId: step.id, penIndices, kind: "shape", shape: shapeKind, minX, minY, maxX, maxY };
          smartInkLabel.textContent = `✨ Convert to ${shapeKind}`;
          smartInkChip.style.left = `${chipX}px`;
          smartInkChip.style.top = `${chipY}px`;
          smartInkChip.style.display = "inline-flex";
          if (captionEl) captionEl.textContent = `Smart Pen detected ${shapeKind} — click Convert on the chip.`;
        }
      } catch {}
    }, 550);
  }

  function palette() {
    const isPaper = document.body.dataset.boardTheme === "paper";
    return isPaper
      ? {
          bg: "#faf8f2",
          stroke: "#1e293b",
          fill: "#ffffff",
          muted: "#64748b",
          accent: "#0284c7",
          gold: "#d97706",
          coral: "#e11d48",
          emerald: "#059669",
          tagBg: "rgba(2, 132, 199, 0.12)"
        }
      : {
          bg: "#0f161e",
          stroke: "#e2e8f0",
          fill: "#182432",
          muted: "#94a3b8",
          accent: "#38bdf8",
          gold: "#fbbf24",
          coral: "#fb7185",
          emerald: "#34d399",
          tagBg: "rgba(56, 189, 248, 0.16)"
        };
  }

  function hashSeed(str) {
    let h = 2166136261;
    const s = String(str || "x");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 4294967295;
  }

  function jitter(seedStr, idx, mag = 1.6) {
    return (hashSeed(`${seedStr}:${idx}`) - 0.5) * 2 * mag;
  }

  // Hand-drawn rough strokes without external dependency
  function roughLine(c, x1, y1, x2, y2, seed, color, width = 2, dashed = false, progress = 1) {
    const px2 = x1 + (x2 - x1) * progress;
    const py2 = y1 + (y2 - y1) * progress;
    c.save();
    c.strokeStyle = color;
    c.lineWidth = width;
    c.lineCap = "round";
    if (dashed) c.setLineDash([7, 6]);
    for (let pass = 0; pass < 2; pass++) {
      const mx = (x1 + px2) / 2 + jitter(seed + pass, 1, 1.8);
      const my = (y1 + py2) / 2 + jitter(seed + pass, 2, 1.8);
      c.beginPath();
      c.moveTo(x1 + jitter(seed + pass, 3, 0.9), y1 + jitter(seed + pass, 4, 0.9));
      c.quadraticCurveTo(mx, my, px2 + jitter(seed + pass, 5, 0.9), py2 + jitter(seed + pass, 6, 0.9));
      c.stroke();
    }
    c.restore();
  }

  function roughRect(c, x, y, w, h, seed, strokeColor, fillColor, lineWidth = 2) {
    c.save();
    c.fillStyle = fillColor;
    c.beginPath();
    c.roundRect(x, y, w, h, 8);
    c.fill();
    c.restore();
    roughLine(c, x, y, x + w, y, `${seed}_t`, strokeColor, lineWidth);
    roughLine(c, x + w, y, x + w, y + h, `${seed}_r`, strokeColor, lineWidth);
    roughLine(c, x + w, y + h, x, y + h, `${seed}_b`, strokeColor, lineWidth);
    roughLine(c, x, y + h, x, y, `${seed}_l`, strokeColor, lineWidth);
  }

  function roughCircle(c, cx, cy, r, seed, strokeColor, fillColor, lineWidth = 2.2) {
    c.save();
    c.fillStyle = fillColor;
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = strokeColor;
    c.lineWidth = lineWidth;
    for (let pass = 0; pass < 2; pass++) {
      c.beginPath();
      const segs = 24;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const rr = r + jitter(`${seed}_${pass}`, i, 1.35);
        const px = cx + Math.cos(a) * rr;
        const py = cy + Math.sin(a) * rr;
        if (i === 0) c.moveTo(px, py);
        else c.lineTo(px, py);
      }
      c.stroke();
    }
    c.restore();
  }

  function roughArrow(c, x1, y1, x2, y2, seed, color, label = "", dashed = false, curved = 0) {
    const t = Math.min(1, animProgress);
    c.save();
    c.strokeStyle = color;
    c.fillStyle = color;
    c.lineWidth = 2;
    c.lineCap = "round";
    if (dashed) c.setLineDash([7, 6]);

    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const cx = mx + nx * curved;
    const cy = my + ny * curved;

    const ex = (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * cx + t * t * x2;
    const ey = (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * cy + t * t * y2;

    c.beginPath();
    c.moveTo(x1, y1);
    c.quadraticCurveTo(x1 + (cx - x1) * t, y1 + (cy - y1) * t, ex, ey);
    c.stroke();

    if (t > 0.75) {
      const tx = 2 * (1 - t) * (cx - x1) + 2 * t * (x2 - cx);
      const ty = 2 * (1 - t) * (cy - y1) + 2 * t * (y2 - cy);
      const ang = Math.atan2(ty || dy, tx || dx);
      const head = 9;
      c.setLineDash([]);
      c.beginPath();
      c.moveTo(ex, ey);
      c.lineTo(ex - head * Math.cos(ang - Math.PI / 6), ey - head * Math.sin(ang - Math.PI / 6));
      c.lineTo(ex - head * Math.cos(ang + Math.PI / 6), ey - head * Math.sin(ang + Math.PI / 6));
      c.closePath();
      c.fill();
    }

    if (label && t > 0.6) {
      c.font = `600 11px ${activeBoardFont}`;
      c.textAlign = "center";
      c.fillStyle = color;
      c.fillText(label, cx, cy - 6);
    }
    c.restore();
  }

  function parseTag(raw) {
    let s = String(raw || "").trim();
    let tag = "";
    const m = s.match(/\[([^\]]+)\]\s*$/);
    if (m) {
      tag = m[1].trim();
      s = s.slice(0, m.index).trim();
    }
    let hot = false;
    let pointer = "";
    if (s.endsWith("*")) {
      hot = true;
      s = s.slice(0, -1).trim();
    }
    if (s.endsWith("^")) {
      pointer = "ptr";
      s = s.slice(0, -1).trim();
    }
    return { label: s, tag, hot, pointer };
  }

  function highlightMatches(label, highlightStr) {
    if (!highlightStr) return false;
    const tokens = String(highlightStr).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    return tokens.includes(String(label || "").trim().toLowerCase());
  }

  function renderTree(step, W, H, pal) {
    const items = step.nodes || [];
    const nodes = new Map();
    const ensureNode = (rawId) => {
      const cleanId = String(rawId || "").trim();
      if (!nodes.has(cleanId)) {
        nodes.set(cleanId, { id: cleanId, label: cleanId, tag: "", hot: false, children: [], parent: null, side: null });
      }
      return nodes.get(cleanId);
    };

    const rawEdges = [];
    let rootId = null;

    for (const raw of items) {
      const s = String(raw || "").trim();
      if (!s) continue;
      // Format: "20 -> 30.L [tag]" or "20->30"
      const m = s.match(/^(.+?)\s*->\s*([^.\[\s]+)(?:\.(L|R|l|r))?(?:\s*\[([^\]]+)\])?$/);
      if (m) {
        const childParsed = parseTag(m[1]);
        const parentId = m[2].trim();
        const side = m[3] ? m[3].toUpperCase() : null;
        const cNode = ensureNode(childParsed.label);
        if (m[4]) cNode.tag = m[4].trim();
        else if (childParsed.tag) cNode.tag = childParsed.tag;
        if (childParsed.hot) cNode.hot = true;
        const pNode = ensureNode(parentId);
        if (!pNode.children.some((ch) => ch.id === cNode.id)) {
          pNode.children.push({ id: cNode.id, side });
        }
        cNode.parent = pNode.id;
        cNode.side = side;
        rawEdges.push({ from: pNode.id, to: cNode.id, side });
      } else {
        const parsed = parseTag(s);
        const n = ensureNode(parsed.label);
        if (parsed.tag) n.tag = parsed.tag;
        if (parsed.hot) n.hot = true;
        if (!rootId) rootId = n.id;
      }
    }

    if (!rootId || (nodes.get(rootId) && nodes.get(rootId).parent)) {
      const noParent = Array.from(nodes.values()).find((n) => !n.parent);
      rootId = noParent ? noParent.id : Array.from(nodes.keys())[0];
    }
    if (!rootId) return;

    // Assign hierarchical x/y using inorder spacing
    let leafCounter = 0;
    const pos = new Map();
    const visited = new Set();

    function layout(id, depth) {
      if (!id || visited.has(id)) return 0;
      visited.add(id);
      const node = nodes.get(id);
      const kids = node.children.slice().sort((a, b) => (a.side === "L" ? -1 : b.side === "L" ? 1 : 0));
      if (kids.length === 0) {
        const x = leafCounter++;
        pos.set(id, { gx: x, depth });
        return x;
      }
      if (kids.length === 1) {
        const cx = layout(kids[0].id, depth + 1);
        const offset = kids[0].side === "L" ? 0.55 : kids[0].side === "R" ? -0.55 : 0;
        const myX = cx + offset;
        pos.set(id, { gx: myX, depth });
        return myX;
      }
      const xs = kids.map((k) => layout(k.id, depth + 1));
      const avg = (xs[0] + xs[xs.length - 1]) / 2;
      pos.set(id, { gx: avg, depth });
      return avg;
    }

    layout(rootId, 0);
    // Catch any disconnected nodes
    for (const id of nodes.keys()) {
      if (!pos.has(id)) layout(id, 0);
    }

    const allCoords = Array.from(pos.values());
    const minGx = Math.min(...allCoords.map((c) => c.gx));
    const maxGx = Math.max(...allCoords.map((c) => c.gx));
    const maxDepth = Math.max(1, ...allCoords.map((c) => c.depth));
    const padX = 76;
    const padY = 66;
    const spanX = Math.max(1, maxGx - minGx);
    const scaleX = Math.min(130, (W - padX * 2) / spanX);
    const totalW = spanX * scaleX;
    const offsetX = (W - totalW) / 2 - minGx * scaleX;
    const stepY = Math.min(108, (H - padY * 2) / Math.max(1, maxDepth));
    const r = Math.max(22, Math.min(30, scaleX * 0.34));

    const screenPos = new Map();
    for (const [id, c] of pos.entries()) {
      screenPos.set(id, {
        x: allCoords.length === 1 ? W / 2 : offsetX + c.gx * scaleX,
        y: padY + c.depth * stepY
      });
    }

    // Draw branches first
    for (const e of rawEdges) {
      const a = screenPos.get(e.from);
      const b = screenPos.get(e.to);
      if (!a || !b) continue;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      roughArrow(
        ctx,
        a.x + Math.cos(ang) * r,
        a.y + Math.sin(ang) * r,
        b.x - Math.cos(ang) * r,
        b.y - Math.sin(ang) * r,
        `edge_${e.from}_${e.to}`,
        pal.muted,
        e.side || "",
        false,
        0
      );
    }

    // Optional extra arrows / threads (e.g. Threaded Binary Tree "40 -.-> 20 [thread]")
    for (const arrowRaw of (step.arrows || [])) {
      const m = String(arrowRaw || "").match(/^(.+?)\s*(-?\.?->|=>)\s*([^\[\]]+?)(?:\s*\[([^\]]+)\])?$/);
      if (!m) continue;
      const fromPt = screenPos.get(m[1].trim());
      const toPt = screenPos.get(m[3].trim());
      if (!fromPt || !toPt) continue;
      const isDashed = m[2].includes(".") || m[2] === "=>";
      roughArrow(ctx, fromPt.x, fromPt.y - r * 0.4, toPt.x, toPt.y + r * 0.5, `arr_${arrowRaw}`, pal.accent, m[4] || "", isDashed, 34);
    }

    // Draw nodes on top
    for (const [id, p] of screenPos.entries()) {
      const node = nodes.get(id);
      const isHi = node.hot || highlightMatches(id, step.highlight);
      const stroke = isHi ? pal.gold : pal.stroke;
      const fill = isHi ? (document.body.dataset.boardTheme === "paper" ? "#fef3c7" : "#2d2412") : pal.fill;
      const parts = id.includes("|") ? id.split("|") : null;
      if (parts) {
        const bw = Math.max(66, parts.length * 36);
        const bh = 40;
        roughRect(ctx, p.x - bw / 2, p.y - bh / 2, bw, bh, `tn_${id}`, stroke, fill, isHi ? 2.8 : 2);
        const cellW = bw / parts.length;
        ctx.font = `600 14px ${activeBoardFont}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = pal.text;
        parts.forEach((part, idx) => {
          if (idx > 0) roughLine(ctx, p.x - bw / 2 + idx * cellW, p.y - bh / 2, p.x - bw / 2 + idx * cellW, p.y + bh / 2, `div_${id}_${idx}`, stroke, 1.5);
          ctx.fillText(part.trim(), p.x - bw / 2 + idx * cellW + cellW / 2, p.y);
        });
      } else {
        roughCircle(ctx, p.x, p.y, r, `tn_${id}`, stroke, fill, isHi ? 2.8 : 2.1);
        ctx.font = `700 15px ${activeBoardFont}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isHi ? pal.gold : pal.stroke;
        ctx.fillText(id, p.x, p.y);
      }

      if (node.tag) {
        ctx.font = `600 11px ${activeBoardFont}`;
        ctx.fillStyle = /BF:\s*[+-]?[2-9]|full|overflow/i.test(node.tag) ? pal.coral : pal.accent;
        ctx.textAlign = "center";
        ctx.fillText(node.tag, p.x, p.y + r + 15);
      }
    }
  }

  function renderLinkedList(step, W, H, pal) {
    const rawItems = step.nodes && step.nodes.length === 1 && step.nodes[0].includes("->")
      ? step.nodes[0].split("->").map((x) => x.trim()).filter(Boolean)
      : (step.nodes || []);
    if (rawItems.length === 0) return;

    const cy = H / 2;
    const count = rawItems.length;
    const boxW = Math.min(106, Math.max(68, (W - 120) / Math.max(1, count) - 34));
    const boxH = 44;
    const gap = Math.min(46, Math.max(24, (W - 80 - count * boxW) / Math.max(1, count - 1)));
    const totalW = count * boxW + Math.max(0, count - 1) * gap;
    const startX = (W - totalW) / 2;

    rawItems.forEach((raw, idx) => {
      const parsed = parseTag(raw);
      const isNull = /^null$/i.test(parsed.label);
      const isHi = parsed.hot || highlightMatches(parsed.label, step.highlight) || highlightMatches(String(idx), step.highlight);
      const x = startX + idx * (boxW + gap);
      const y = cy - boxH / 2;

      if (isNull) {
        ctx.font = "700 14px Consolas, monospace";
        ctx.fillStyle = pal.coral;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText("NULL", x + 4, cy);
        roughLine(ctx, x + 18, cy + 12, x + 18, cy + 26, `null_v`, pal.coral, 2);
        roughLine(ctx, x + 6, cy + 26, x + 30, cy + 26, `null_h1`, pal.coral, 2);
        roughLine(ctx, x + 11, cy + 31, x + 25, cy + 31, `null_h2`, pal.coral, 1.5);
        return;
      }

      const stroke = isHi ? pal.gold : pal.stroke;
      const fill = isHi ? (document.body.dataset.boardTheme === "paper" ? "#fef3c7" : "#2d2412") : pal.fill;
      roughRect(ctx, x, y, boxW, boxH, `ll_${idx}`, stroke, fill, isHi ? 2.7 : 2);
      const splitX = x + boxW * 0.68;
      roughLine(ctx, splitX, y, splitX, y + boxH, `ll_sep_${idx}`, stroke, 1.6);

      ctx.font = `700 15px ${activeBoardFont}`;
      ctx.fillStyle = isHi ? pal.gold : pal.stroke;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(parsed.label, x + boxW * 0.34, cy);

      if (idx === 0) {
        ctx.font = "600 11px Consolas, monospace";
        ctx.fillStyle = pal.accent;
        ctx.fillText("HEAD", x + boxW / 2, y - 16);
      }
      if (parsed.tag) {
        ctx.font = `600 11px ${activeBoardFont}`;
        ctx.fillStyle = pal.accent;
        ctx.fillText(parsed.tag, x + boxW / 2, y + boxH + 16);
      }
      if (idx < count - 1) {
        roughArrow(ctx, splitX + (boxW * 0.16), cy, x + boxW + gap - 2, cy, `ll_arr_${idx}`, pal.accent);
      }
    });
  }

  function renderArray(step, W, H, pal) {
    const items = step.nodes || [];
    if (items.length === 0) return;
    const count = items.length;
    const cellW = Math.min(82, Math.max(46, (W - 96) / count));
    const cellH = 52;
    const totalW = count * cellW;
    const startX = (W - totalW) / 2;
    const y = H / 2 - cellH / 2;

    items.forEach((raw, idx) => {
      const parsed = parseTag(raw);
      const isHi = parsed.hot || highlightMatches(parsed.label, step.highlight) || highlightMatches(String(idx), step.highlight);
      const x = startX + idx * cellW;
      const stroke = isHi ? pal.gold : pal.stroke;
      const fill = isHi ? (document.body.dataset.boardTheme === "paper" ? "#fef3c7" : "#2d2412") : pal.fill;
      roughRect(ctx, x, y, cellW - 2, cellH, `arr_${idx}`, stroke, fill, isHi ? 2.7 : 2);

      ctx.font = `700 15px ${activeBoardFont}`;
      ctx.fillStyle = isHi ? pal.gold : pal.stroke;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(parsed.label, x + cellW / 2, y + cellH / 2);

      ctx.font = "500 11px Consolas, monospace";
      ctx.fillStyle = pal.muted;
      ctx.fillText(`[${idx}]`, x + cellW / 2, y + cellH + 16);

      if (parsed.tag || parsed.pointer) {
        ctx.font = "700 11px Consolas, monospace";
        ctx.fillStyle = pal.coral;
        ctx.fillText(parsed.tag || parsed.pointer, x + cellW / 2, y - 16);
      }
    });
  }

  function renderCompare(step, W, H, pal) {
    const rows = (step.nodes || []).map((r) => String(r).split("|").map((c) => c.trim()));
    if (rows.length === 0) return;
    const cols = Math.max(...rows.map((r) => r.length));
    const tableW = Math.min(W - 60, cols * 220);
    const rowH = Math.min(54, Math.max(36, (H - 80) / rows.length));
    const colW = tableW / cols;
    const startX = (W - tableW) / 2;
    const startY = (H - rows.length * rowH) / 2;

    rows.forEach((row, rIdx) => {
      const y = startY + rIdx * rowH;
      const isHdr = rIdx === 0;
      roughRect(ctx, startX, y, tableW, rowH - 3, `cmp_${rIdx}`, isHdr ? pal.accent : pal.stroke, isHdr ? pal.tagBg : pal.fill, isHdr ? 2.2 : 1.5);
      row.forEach((cell, cIdx) => {
        const cx = startX + cIdx * colW;
        if (cIdx > 0) roughLine(ctx, cx, y, cx, y + rowH - 3, `cmp_v_${rIdx}_${cIdx}`, pal.muted, 1);
        ctx.font = isHdr ? `700 13px ${activeBoardFont}` : `500 12.5px ${activeBoardFont}`;
        ctx.fillStyle = isHdr ? pal.accent : pal.stroke;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const wrapped = wrapLines(ctx, cell, colW - 16).slice(0, isHdr ? 2 : 3);
        const lineH = 15;
        const blockTop = y + (rowH - 3) / 2 - ((wrapped.length - 1) * lineH) / 2;
        wrapped.forEach((ln, lIdx) => {
          ctx.fillText(ln, cx + colW / 2, blockTop + lIdx * lineH);
        });
      });
    });
  }

  function renderFlowOrGraph(step, W, H, pal) {
    const allLines = [...(step.nodes || []), ...(step.arrows || [])];
    const nodeMap = new Map();
    const edges = [];
    const ensure = (raw) => {
      const p = parseTag(raw);
      if (!nodeMap.has(p.label)) nodeMap.set(p.label, { id: p.label, tag: p.tag, hot: p.hot });
      else {
        const cur = nodeMap.get(p.label);
        if (p.tag) cur.tag = p.tag;
        if (p.hot) cur.hot = true;
      }
      return nodeMap.get(p.label);
    };

    for (const line of allLines) {
      const m = String(line || "").match(/^(.+?)\s*(->|=>|-\.->)\s*([^\[\]]+?)(?:\s*\[([^\]]+)\])?$/);
      if (m) {
        const a = ensure(m[1]);
        const b = ensure(m[3]);
        edges.push({ from: a.id, to: b.id, dashed: m[2] !== "->", label: m[4] ? m[4].trim() : "" });
      } else if (String(line || "").trim()) {
        ensure(line);
      }
    }

    const ids = Array.from(nodeMap.keys());
    if (ids.length === 0) return;

    // Assign BFS ranks for directed flow layout
    const inDeg = new Map(ids.map((id) => [id, 0]));
    edges.forEach((e) => inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1));
    const rank = new Map();
    const q = ids.filter((id) => inDeg.get(id) === 0);
    if (q.length === 0) q.push(ids[0]);
    q.forEach((id) => rank.set(id, 0));
    while (q.length > 0) {
      const cur = q.shift();
      const r = rank.get(cur) || 0;
      for (const e of edges) {
        if (e.from === cur && !rank.has(e.to)) {
          rank.set(e.to, r + 1);
          q.push(e.to);
        }
      }
    }
    ids.forEach((id, i) => { if (!rank.has(id)) rank.set(id, Math.floor(i / 3)); });

    const layers = new Map();
    for (const id of ids) {
      const r = rank.get(id);
      if (!layers.has(r)) layers.set(r, []);
      layers.get(r).push(id);
    }

    const numRanks = Math.max(1, layers.size);
    const boxW = Math.min(165, Math.max(100, (W - 80) / Math.max(1, ...Array.from(layers.values()).map((a) => a.length)) - 26));
    const boxH = 44;
    const stepY = Math.min(110, (H - 80) / Math.max(1, numRanks - 1 || 1));
    const padY = numRanks === 1 ? H / 2 : Math.max(56, (H - (numRanks - 1) * stepY) / 2);

    const coords = new Map();
    const sortedRanks = Array.from(layers.keys()).sort((a, b) => a - b);
    sortedRanks.forEach((rVal, rowIdx) => {
      const rowIds = layers.get(rVal);
      const gapX = 28;
      const totalRowW = rowIds.length * boxW + (rowIds.length - 1) * gapX;
      const sx = (W - totalRowW) / 2;
      const cy = numRanks === 1 ? H / 2 : padY + rowIdx * stepY;
      rowIds.forEach((id, idx) => {
        coords.set(id, { x: sx + idx * (boxW + gapX) + boxW / 2, y: cy });
      });
    });

    edges.forEach((e, idx) => {
      const a = coords.get(e.from);
      const b = coords.get(e.to);
      if (!a || !b) return;
      const sameRow = Math.abs(a.y - b.y) < 10;
      const x1 = sameRow ? (a.x < b.x ? a.x + boxW / 2 : a.x - boxW / 2) : a.x;
      const y1 = sameRow ? a.y : a.y + boxH / 2;
      const x2 = sameRow ? (a.x < b.x ? b.x - boxW / 2 : b.x + boxW / 2) : b.x;
      const y2 = sameRow ? b.y : b.y - boxH / 2;
      roughArrow(ctx, x1, y1, x2, y2, `fg_${idx}`, e.dashed ? pal.accent : pal.muted, e.label, e.dashed, sameRow ? -18 : 0);
    });

    for (const id of ids) {
      const p = coords.get(id);
      const n = nodeMap.get(id);
      const isHi = n.hot || highlightMatches(id, step.highlight);
      const stroke = isHi ? pal.gold : pal.stroke;
      const fill = isHi ? (document.body.dataset.boardTheme === "paper" ? "#fef3c7" : "#2d2412") : pal.fill;
      roughRect(ctx, p.x - boxW / 2, p.y - boxH / 2, boxW, boxH, `fgn_${id}`, stroke, fill, isHi ? 2.6 : 2);
      ctx.font = `600 13px ${activeBoardFont}`;
      ctx.fillStyle = isHi ? pal.gold : pal.stroke;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(id.slice(0, 22), p.x, p.y);
      if (n.tag) {
        ctx.font = `600 10.5px ${activeBoardFont}`;
        ctx.fillStyle = pal.accent;
        ctx.fillText(n.tag, p.x, p.y + boxH / 2 + 13);
      }
    }
  }

  function measureTextWidth(c, str) {
    if (c && typeof c.measureText === "function") return c.measureText(str).width;
    return String(str || "").length * 7.5;
  }

  function wrapLines(c, text, maxWidth) {
    const rawParagraphs = String(text || "").replace(/\\n/g, "\n").split(/\r?\n/);
    const out = [];
    const safeMax = Math.max(80, maxWidth || 300);
    for (const para of rawParagraphs) {
      const words = para.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        if (out.length > 0) out.push("");
        continue;
      }
      let line = "";
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word;
        if (measureTextWidth(c, candidate) <= safeMax) {
          line = candidate;
        } else {
          if (line) out.push(line);
          if (measureTextWidth(c, word) <= safeMax) {
            line = word;
          } else {
            let chunk = "";
            for (const ch of word) {
              if (measureTextWidth(c, chunk + ch) > safeMax && chunk) {
                out.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            line = chunk;
          }
        }
      }
      if (line) out.push(line);
    }
    return out;
  }

  function parseNoteEntry(raw) {
    let text = String(raw || "").trim();
    const starred = text.endsWith("*") && !text.endsWith("\\*");
    if (starred) text = text.slice(0, -1).trim();
    const match = text.match(/^([A-Za-z][A-Za-z0-9\s\/\-]{1,22}):\s*(.+)$/);
    if (match) {
      return { tag: match[1].trim(), body: match[2].trim(), starred };
    }
    return { tag: "", body: text, starred };
  }

  function renderNotesBoard(step, W, H, pal) {
    const padX = Math.max(26, Math.round(W * 0.055));
    const cardW = Math.min(820, W - padX * 2);
    const startX = (W - cardW) / 2;
    const dtype = step.diagram_type || "notes";

    // Collect items cleanly from notes, then nodes (when dtype is notes), then caption fallback
    const items = [];
    if (Array.isArray(step.notes)) {
      for (const n of step.notes) {
        if (String(n || "").trim()) items.push(String(n).trim());
      }
    }
    if ((dtype === "notes" || dtype === "math") && Array.isArray(step.nodes)) {
      for (const n of step.nodes) {
        const s = String(n || "").trim();
        if (s && !items.includes(s)) items.push(s);
      }
    }
    const cap = String(step.caption || "").trim();
    if (cap && (items.length === 0 || !items.some((x) => x.includes(cap)))) {
      items.unshift(items.length === 0 ? `Definition: ${cap}` : `Key Point: ${cap}`);
    }
    if (items.length === 0 && String(step.code || "").trim()) {
      for (const line of String(step.code).split("\n")) {
        if (line.trim()) items.push(line.trim());
      }
    }

    // Chalkboard heading + rough underline (open teacher style, zero closed boxes)
    const heading = String(step.title || "Teacher Notes").trim();
    const titleSize = 24;
    ctx.font = `700 ${titleSize}px ${activeBoardFont}`;
    ctx.fillStyle = pal.gold;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const titleLines = wrapLines(ctx, heading, cardW).slice(0, 2);
    let curY = 20;
    titleLines.forEach((ln) => {
      ctx.fillText(ln, startX, curY);
      curY += titleSize + 6;
    });
    roughLine(ctx, startX, curY + 2, startX + Math.min(cardW, Math.max(200, measureTextWidth(ctx, titleLines[0] || heading) + 32)), curY + 2, "notes_hdr_ul", pal.gold || pal.accent, 2.4);
    curY += 18;

    if (items.length === 0) return;

    const hlTokens = String(step.highlight || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const bodySize = notesFontPx;
    const tagSize = Math.max(12, notesFontPx - 2);
    const lineH = Math.round(bodySize * 1.48);
    const padY = 6;
    const gap = 14;
    const bodyFont = `500 ${bodySize}px ${activeBoardFont}`;
    const tagFont = `700 ${tagSize}px ${activeBoardFont}`;

    let totalH = 0;
    const measuredEntries = [];
    for (let i = 0; i < items.length; i++) {
      const parsed = parseNoteEntry(items[i]);
      ctx.font = bodyFont;
      const lines = wrapLines(ctx, parsed.body || items[i], cardW - 28);
      const tagH = parsed.tag ? (tagSize + 8) : 0;
      const h = padY * 2 + tagH + Math.max(1, lines.length) * lineH;
      measuredEntries.push({ parsed, lines, h });
      totalH += h + (i > 0 ? gap : 0);
    }

    const headerBottom = curY;
    const availH = Math.max(80, H - headerBottom - 14);
    notesMaxScroll = Math.max(0, Math.round(totalH - availH));
    if (notesScrollY > notesMaxScroll) notesScrollY = notesMaxScroll;
    if (notesScrollY < 0) notesScrollY = 0;

    if (notesMaxScroll > 0) {
      ctx.font = `600 11px ${activeBoardFont}`;
      ctx.fillStyle = pal.muted || pal.accent;
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText("Scroll ↕", startX + cardW, 22);
    }

    const canClip = typeof ctx.rect === "function" && typeof ctx.clip === "function";
    if (canClip) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, headerBottom - 4, W, H - headerBottom + 4);
      ctx.clip();
    }

    curY = headerBottom - notesScrollY;
    measuredEntries.forEach((entry, idx) => {
      const { parsed, lines, h } = entry;
      if (curY + h < headerBottom - 8 || curY > H + 8) {
        curY += h + gap;
        return;
      }
      const rawLower = items[idx].toLowerCase();
      const isHighlighted = parsed.starred || hlTokens.some((tok) => rawLower.includes(tok));
      const tagLower = parsed.tag.toLowerCase();
      const isFormula = /^(formula|rule|theorem|syntax|equation)/.test(tagLower);
      const isWarn = /^(complexity|time|space|important|warning)/.test(tagLower);
      const accentCol = isHighlighted || isFormula ? (pal.gold || pal.accent) : (isWarn ? (pal.coral || pal.accent) : (parsed.tag ? pal.accent : pal.stroke));

      // Open chalkboard style: clean vertical chalk bar on left margin — NO rigid box around text
      if (parsed.tag || isHighlighted) {
        roughLine(ctx, startX + 2, curY + 4, startX + 2, curY + h - 4, `note_bar_${idx}`, accentCol, isHighlighted ? 3.4 : 2.6);
      }

      let textY = curY + padY;
      const textX = (parsed.tag || isHighlighted) ? startX + 18 : startX + 24;
      if (parsed.tag) {
        ctx.font = tagFont;
        ctx.fillStyle = accentCol;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        const tagLabel = `${parsed.tag.toUpperCase()}:`;
        ctx.fillText(tagLabel, textX, textY);
        const ulLen = Math.min(cardW - 30, measureTextWidth(ctx, tagLabel) + 6);
        roughLine(ctx, textX, textY + tagSize + 3, textX + ulLen, textY + tagSize + 3, `note_tul_${idx}`, accentCol, 1.3);
        textY += tagSize + 9;
      } else {
        // Hand-drawn chalk bullet dot
        ctx.fillStyle = accentCol;
        ctx.beginPath();
        ctx.arc(startX + 10, textY + lineH * 0.44, 3.6, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.font = bodyFont;
      ctx.fillStyle = pal.stroke;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      lines.forEach((ln, lIdx) => {
        ctx.fillText(ln, textX, textY + lIdx * lineH);
      });

      curY += h + gap;
    });

    if (canClip) {
      ctx.restore();
    }

    if (notesMaxScroll > 0 && totalH > 0) {
      const trackX = startX + cardW + 8;
      const trackH = availH;
      const thumbH = Math.max(24, Math.round((availH / totalH) * trackH));
      const thumbY = headerBottom + Math.round((notesScrollY / notesMaxScroll) * (trackH - thumbH));
      ctx.fillStyle = pal.muted || "rgba(148,163,184,0.35)";
      ctx.fillRect(trackX, thumbY, 4, thumbH);
    }
  }

  function resolveSceneColor(rawColor, pal, fallback) {
    const c = String(rawColor || "").trim();
    if (!c) return fallback;
    const low = c.toLowerCase();
    if (low === "gold" || low === "yellow" || low === "amber") return pal.gold;
    if (low === "cyan" || low === "blue" || low === "accent") return pal.accent;
    if (low === "coral" || low === "red" || low === "pink" || low === "rose") return pal.coral;
    if (low === "green" || low === "emerald") return "#34d399";
    if (low === "muted" || low === "gray" || low === "grey") return pal.muted;
    if (low === "white" || low === "black" || low === "stroke" || low === "ink") return pal.stroke;
    return c;
  }

  function sanitizeSvgMarkup(rawSvg) {
    let s = String(rawSvg || "").trim();
    if (!s) return "";
    s = s.replace(/<script[\s\S]*?<\/script>/gi, "");
    s = s.replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "");
    s = s.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    if (!/<svg[\s>]/i.test(s)) {
      s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 560">${s}</svg>`;
    } else if (!/xmlns\s*=/i.test(s)) {
      s = s.replace(/<svg/i, `<svg xmlns="http://www.w3.org/2000/svg"`);
    }
    return s;
  }

  function renderSvgLayer(step, W, H) {
    const safeSvg = sanitizeSvgMarkup(step.svg);
    if (!safeSvg || typeof Image !== "function") return;
    let entry = svgImageCache.get(safeSvg);
    if (!entry) {
      const img = new Image();
      entry = { img, loaded: false, error: false };
      let syncLoaded = false;
      img.onload = () => {
        entry.loaded = true;
        if (syncLoaded) drawFrame();
      };
      img.onerror = () => {
        entry.error = true;
      };
      if (svgImageCache.size > 24) {
        const firstKey = svgImageCache.keys().next().value;
        svgImageCache.delete(firstKey);
      }
      svgImageCache.set(safeSvg, entry);
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safeSvg)}`;
      syncLoaded = true;
    }
    if (entry.loaded && !entry.error) {
      const fitScale = Math.min(W / 900, H / 560);
      const dw = 900 * fitScale;
      const dh = 560 * fitScale;
      const ox = (W - dw) / 2;
      const oy = (H - dh) / 2;
      ctx.drawImage(entry.img, ox, oy, dw, dh);
    }
  }

  function parsePrimitiveSpec(raw) {
    if (raw && typeof raw === "object") return raw;
    const rawParts = String(raw || "").split("|").map((s) => s.trim());
    let groupId = "";
    const parts = [];
    for (const part of rawParts) {
      const m = part.match(/^group=([^|\s]+)$/i);
      if (m) { groupId = m[1]; continue; }
      parts.push(part);
    }
    const head = parts[0] || "";
    const spIdx = head.search(/\s/);
    const kind = (spIdx >= 0 ? head.slice(0, spIdx) : head).toLowerCase();
    const coordStr = spIdx >= 0 ? head.slice(spIdx + 1).trim() : "";
    const nums = coordStr.split(/[,\s]+/).filter(Boolean).map(Number);
    return {
      kind,
      coordStr,
      nums,
      groupId,
      p1: parts[1] || "",
      p2: parts[2] || "",
      p3: parts[3] || "",
      p4: parts[4] || ""
    };
  }

  function renderSceneElements(step, W, H, pal) {
    const elems = Array.isArray(step.elements) ? step.elements : [];
    if (elems.length === 0) return;
    const layout = computeSceneLayoutInfo(step);
    const { fitScale, ox, oy, worldW, firstShapeIdx, diagramShiftY } = layout;
    const tx = (x) => ox + (Number(x) || 0) * fitScale;
    const ty = (y, idx = -1) => oy + ((Number(y) || 0) + (firstShapeIdx >= 0 && idx >= firstShapeIdx ? diagramShiftY : 0)) * fitScale;
    const ts = (v) => (Number(v) || 0) * fitScale;
    const placedTextBoxes = [];

    elems.forEach((raw, idx) => {
      const spec = parsePrimitiveSpec(raw);
      const kind = String(spec.type || spec.kind || "").toLowerCase();
      const nums = spec.nums || [];

      if (kind === "rect" || kind === "box") {
        const x = tx(spec.x ?? nums[0] ?? 100);
        const y = ty(spec.y ?? nums[1] ?? 100, idx);
        const w = Math.max(20, ts(spec.w ?? spec.width ?? nums[2] ?? 120));
        const h = Math.max(20, ts(spec.h ?? spec.height ?? nums[3] ?? 60));
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.stroke);
        const fill = spec.fill || spec.p3 ? resolveSceneColor(spec.fill ?? spec.p3, pal, pal.fill) : pal.fill;
        roughRect(ctx, x, y, w, h, `sc_rect_${idx}`, stroke, fill, 2);
        if (label) {
          ctx.font = `600 ${Math.max(11, Math.round(14 * fitScale))}px ${activeBoardFont}`;
          ctx.fillStyle = stroke;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const wrapped = wrapLines(ctx, label, w - 14).slice(0, 4);
          const lh = Math.max(14, Math.round(18 * fitScale));
          const topY = y + h / 2 - ((wrapped.length - 1) * lh) / 2;
          wrapped.forEach((ln, li) => ctx.fillText(ln, x + w / 2, topY + li * lh));
        }
      } else if (kind === "circle") {
        const cx = tx(spec.cx ?? nums[0] ?? 450);
        const cy = ty(spec.cy ?? nums[1] ?? 280, idx);
        const r = Math.max(10, ts(spec.r ?? nums[2] ?? 45));
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.accent);
        const fill = spec.fill || spec.p3 ? resolveSceneColor(spec.fill ?? spec.p3, pal, pal.fill) : pal.fill;
        roughCircle(ctx, cx, cy, r, `sc_cir_${idx}`, stroke, fill, 2.2);
        if (label) {
          ctx.font = `600 ${Math.max(11, Math.round(14 * fitScale))}px ${activeBoardFont}`;
          ctx.fillStyle = stroke;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(label, cx, cy);
        }
      } else if (kind === "ellipse" || kind === "oval") {
        const cx = tx(spec.cx ?? nums[0] ?? 450);
        const cy = ty(spec.cy ?? nums[1] ?? 280, idx);
        const rx = Math.max(14, ts(spec.rx ?? nums[2] ?? 80));
        const ry = Math.max(12, ts(spec.ry ?? nums[3] ?? 50));
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.accent);
        const fill = spec.fill || spec.p3 ? resolveSceneColor(spec.fill ?? spec.p3, pal, pal.fill) : "transparent";
        ctx.save();
        ctx.fillStyle = fill;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        const segs = 32;
        for (let s = 0; s <= segs; s++) {
          const a = (s / segs) * Math.PI * 2;
          const jx = jitter(`ell_${idx}`, s, 1.3);
          const jy = jitter(`ell_${idx}_y`, s, 1.3);
          const px = cx + Math.cos(a) * rx + jx;
          const py = cy + Math.sin(a) * ry + jy;
          if (s === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        if (fill !== "transparent") ctx.fill();
        ctx.stroke();
        ctx.restore();
        if (label) {
          ctx.font = `600 ${Math.max(11, Math.round(14 * fitScale))}px ${activeBoardFont}`;
          ctx.fillStyle = stroke;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(label, cx, cy);
        }
      } else if (kind === "diamond") {
        const cx = tx(spec.cx ?? nums[0] ?? 450);
        const cy = ty(spec.cy ?? nums[1] ?? 260, idx);
        const w = Math.max(30, ts(spec.w ?? nums[2] ?? 120));
        const h = Math.max(24, ts(spec.h ?? nums[3] ?? 70));
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.gold);
        const fill = spec.fill || spec.p3 ? resolveSceneColor(spec.fill ?? spec.p3, pal, "transparent") : "transparent";
        const pts = [
          { x: cx, y: cy - h / 2 },
          { x: cx + w / 2, y: cy },
          { x: cx, y: cy + h / 2 },
          { x: cx - w / 2, y: cy }
        ];
        if (fill && fill !== "transparent") {
          ctx.save();
          ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
        for (let i = 0; i < 4; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % 4];
          roughLine(ctx, a.x, a.y, b.x, b.y, `sc_dia_${idx}_${i}`, stroke, 2);
        }
        if (label) {
          ctx.font = `600 ${Math.max(11, Math.round(13 * fitScale))}px ${activeBoardFont}`;
          ctx.fillStyle = stroke;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(label, cx, cy);
        }
      } else if (kind === "line") {
        const x1 = tx(spec.x1 ?? nums[0] ?? 100);
        const y1 = ty(spec.y1 ?? nums[1] ?? 100, idx);
        const x2 = tx(spec.x2 ?? nums[2] ?? 300);
        const y2 = ty(spec.y2 ?? nums[3] ?? 100, idx);
        const dashed = spec.dashed === true || /dash/i.test(String(spec.p2 || spec.p1 || ""));
        const stroke = resolveSceneColor(spec.color ?? (/dash/i.test(spec.p1 || "") ? "" : spec.p1), pal, pal.stroke);
        roughLine(ctx, x1, y1, x2, y2, `sc_ln_${idx}`, stroke, 2.2, dashed);
      } else if (kind === "arrow") {
        const x1 = tx(spec.x1 ?? nums[0] ?? 100);
        const y1 = ty(spec.y1 ?? nums[1] ?? 100, idx);
        const x2 = tx(spec.x2 ?? nums[2] ?? 300);
        const y2 = ty(spec.y2 ?? nums[3] ?? 100, idx);
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.accent);
        const dashed = spec.dashed === true || /dash/i.test(String(spec.p3 || ""));
        roughArrow(ctx, x1, y1, x2, y2, `sc_arr_${idx}`, stroke, label, dashed, 0);
      } else if (kind === "curve") {
        const x1 = tx(spec.x1 ?? nums[0] ?? 100);
        const y1 = ty(spec.y1 ?? nums[1] ?? 260, idx);
        const cx = tx(spec.cx ?? nums[2] ?? 260);
        const cy = ty(spec.cy ?? nums[3] ?? 120, idx);
        const x2 = tx(spec.x2 ?? nums[4] ?? 420);
        const y2 = ty(spec.y2 ?? nums[5] ?? 260, idx);
        const label = spec.label ?? spec.p1 ?? "";
        const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.coral);
        const dashed = spec.dashed === true || /dash/i.test(String(spec.p3 || ""));
        ctx.save();
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2.4;
        if (dashed) ctx.setLineDash([7, 6]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(cx, cy, x2, y2);
        ctx.stroke();
        ctx.restore();
        if (label) {
          ctx.font = `600 ${Math.max(11, Math.round(13 * fitScale))}px ${activeBoardFont}`;
          ctx.fillStyle = stroke;
          ctx.textAlign = "center";
          ctx.fillText(label, (x1 + 2 * cx + x2) / 4, (y1 + 2 * cy + y2) / 4 - 8);
        }
      } else if (kind === "poly" || kind === "polygon" || kind === "polyline") {
        const pts = Array.isArray(spec.points)
          ? spec.points.map((pt) => ({ x: tx(pt[0] ?? pt.x), y: ty(pt[1] ?? pt.y, idx) }))
          : String(spec.coordStr || "")
              .split(";")
              .map((pair) => pair.trim().split(/[,\s]+/).map(Number))
              .filter((p) => p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
              .map((p) => ({ x: tx(p[0]), y: ty(p[1], idx) }));
        if (pts.length >= 2) {
          const closeShape = kind !== "polyline";
          const label = spec.label ?? spec.p1 ?? "";
          const stroke = resolveSceneColor(spec.color ?? spec.p2, pal, pal.accent);
          const fill = spec.fill || spec.p3 ? resolveSceneColor(spec.fill ?? spec.p3, pal, "transparent") : "transparent";
          if (closeShape && pts.length >= 3 && fill && fill !== "transparent") {
            ctx.save();
            ctx.fillStyle = fill;
            ctx.beginPath();
            ctx.moveTo(pts[0].x, pts[0].y);
            for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
          const countEdges = closeShape ? pts.length : pts.length - 1;
          for (let i = 0; i < countEdges; i++) {
            const a = pts[i];
            const b = pts[(i + 1) % pts.length];
            roughLine(ctx, a.x, a.y, b.x, b.y, `sc_poly_${idx}_${i}`, stroke, 2.2);
          }
          if (label) {
            const avgX = pts.reduce((s, p) => s + p.x, 0) / pts.length;
            const avgY = pts.reduce((s, p) => s + p.y, 0) / pts.length;
            ctx.font = `600 ${Math.max(11, Math.round(13 * fitScale))}px ${activeBoardFont}`;
            ctx.fillStyle = stroke;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(label, avgX, avgY);
          }
        }
      } else if (kind === "text" || kind === "label") {
        const rawX = spec.x ?? nums[0] ?? 100;
        const x = tx(rawX);
        let y = ty(spec.y ?? nums[1] ?? 100, idx);
        const content = String(spec.text ?? spec.content ?? spec.p1 ?? "").replace(/\\n/g, "\n");
        const rawSz = parseFloat(String(spec.size ?? spec.p2 ?? ""));
        const fontScale = notesFontPx / 17;
        const sz = Math.max(12, Math.round((Number.isFinite(rawSz) && rawSz > 0 ? rawSz : 16) * fitScale * fontScale));
        const col = resolveSceneColor(spec.color ?? (Number.isFinite(rawSz) ? spec.p3 : spec.p2), pal, pal.stroke);
        const align = String(spec.align || "left");
        const elemFont = spec.fontStyle || spec.p4 ? boardFontFamily({ font_style: spec.fontStyle || spec.p4 }) : activeBoardFont;
        const isUserPlaced = Array.isArray(step.userElements) && step.userElements.includes(raw);
        const isProse = !isUserPlaced && (firstShapeIdx < 0 || idx < firstShapeIdx);
        ctx.font = `600 ${sz}px ${elemFont}`;
        const lineH = Math.round(sz * 1.35);
        const maxWrapW = (layout.leftColMaxW && isProse && rawX <= 140 && (Number(spec.y ?? nums[1] ?? 100)) > 68)
          ? Math.max(220 * fitScale, (layout.leftColMaxW - rawX) * fitScale)
          : Math.max(220 * fitScale, (isUserPlaced ? W - x - 24 : (ox + worldW * fitScale) - x - 24 * fitScale));
        const lines = wrapLines(ctx, content, maxWrapW);
        const textRightX = x + Math.min(maxWrapW, Math.max(40, ...lines.map((l) => measureTextWidth(ctx, l))));
        const textH = Math.max(1, lines.length) * lineH;
        if (!isUserPlaced) {
          let maxCollY = -Infinity;
          for (const pt of placedTextBoxes) {
            if (x <= pt.rightX + 12 && textRightX >= pt.x - 12 && y < pt.bottomY + 8 && y + textH > pt.y - 4 && pt.bottomY > maxCollY) {
              maxCollY = pt.bottomY;
            }
          }
          if (Number.isFinite(maxCollY)) y = maxCollY + 10 * fitScale;
        }
        ctx.fillStyle = col;
        ctx.textAlign = align === "center" || align === "right" ? align : "left";
        ctx.textBaseline = "top";
        lines.forEach((ln, li) => {
          ctx.fillText(ln, x, y + li * lineH);
        });
        if (!isUserPlaced) {
          placedTextBoxes.push({ x, y, rightX: textRightX, bottomY: y + textH });
        }
      }
    });
  }

  function renderScene(step, W, H, pal) {
    if (step.svg && String(step.svg).trim()) {
      renderSvgLayer(step, W, H);
    }
    if (Array.isArray(step.elements) && step.elements.length > 0) {
      renderSceneElements(step, W, H, pal);
    }
  }

  function boardFontFamily(step) {
    const style = String((step && step.font_style) || "handwritten").toLowerCase();
    if (style === "serif" || style === "normal" || style === "times") {
      return "'Times New Roman', Georgia, serif";
    }
    if (style === "mono" || style === "code") {
      return "'Cascadia Code', Consolas, monospace";
    }
    return "'Segoe Print', 'Comic Sans MS', cursive, sans-serif";
  }

  let activeBoardFont = "'Segoe Print', 'Comic Sans MS', cursive, sans-serif";

  let userTextFontStyle = "handwritten";
  let activeTextEditor = null;

  function renderCodePane(step) {
    codePane.style.fontFamily = boardFontFamily(step);
    const hasCode = !!(step && String(step.code || "").trim());
    const notesSec = codePane.querySelector("#board-notes-section");
    if (notesSec) {
      notesSec.style.display = "none";
      notesSec.innerHTML = "";
    }
    codeBody.style.fontSize = `${Math.max(11, Math.min(22, notesFontPx - 3))}px`;
    if (!hasCode) {
      codePane.classList.add("hidden");
      return;
    }
    codePane.classList.remove("hidden");
    const lines = String(step.code).split("\n");
    const hiLine = Number(step.highlight_line || 0);
    codeBody.innerHTML = "";
    lines.forEach((txt, idx) => {
      const lineNo = idx + 1;
      const row = document.createElement("div");
      row.className = "code-line" + (lineNo === hiLine ? " active" : "");
      const numSpan = document.createElement("span");
      numSpan.className = "line-no";
      numSpan.textContent = String(lineNo);
      const codeSpan = document.createElement("span");
      codeSpan.textContent = txt || " ";
      row.appendChild(numSpan);
      row.appendChild(codeSpan);
      codeBody.appendChild(row);
    });
  }

  function updateZoomUI() {
    if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(camZoom * 100)}%`;
  }

  function updateGridBackground() {
    if (!canvasPaneEl || !canvasPaneEl.style) return;
    const gridPx = Math.max(8, Math.round(22 * camZoom));
    canvasPaneEl.style.backgroundSize = `${gridPx}px ${gridPx}px`;
    canvasPaneEl.style.backgroundPosition = `${Math.round(camPanX)}px ${Math.round(camPanY)}px`;
  }

  function zoomAtPoint(factorOrAbs, screenX, screenY, isAbsolute = false, fromAutoFit = false) {
    const nextZoom = Math.max(0.25, Math.min(4.0, isAbsolute ? factorOrAbs : camZoom * factorOrAbs));
    if (Math.abs(nextZoom - camZoom) < 0.001) return;
    if (!fromAutoFit) userMovedCamera = true;
    camPanX = screenX - (screenX - camPanX) * (nextZoom / camZoom);
    camPanY = screenY - (screenY - camPanY) * (nextZoom / camZoom);
    camZoom = nextZoom;
    updateZoomUI();
    updateGridBackground();
    drawFrame();
    redrawInk();
  }

  function resetCamera(preserveUserMoved = false) {
    if (!preserveUserMoved) userMovedCamera = false;
    camZoom = 1;
    camPanX = 0;
    camPanY = 0;
    notesScrollY = 0;
    updateZoomUI();
    updateGridBackground();
    drawFrame();
    redrawInk();
  }

  function fitCameraToContent(resetMovedFlag = true) {
    if (resetMovedFlag) userMovedCamera = false;
    if (currentIndex < 0 || !steps[currentIndex]) {
      resetCamera();
      return;
    }
    const layout = getCanvasFitMetrics(steps[currentIndex]);
    const cw = layout.contentW || 900;
    const ch = layout.contentH || 560;
    if (cw <= 905 && ch <= 565) {
      resetCamera();
      return;
    }
    const { W, H, fitScale, ox, oy } = layout;
    const spanPxW = cw * fitScale;
    const spanPxH = ch * fitScale;
    const targetZoom = Math.max(0.2, Math.min(1.0, Math.min((W - 24) / spanPxW, (H - 24) / spanPxH)));
    if (Math.abs(1 - targetZoom) < 0.03) {
      resetCamera();
      return;
    }
    camZoom = targetZoom;
    camPanX = (W - spanPxW * camZoom) / 2 - ox * camZoom;
    camPanY = (H - spanPxH * camZoom) / 2 - oy * camZoom;
    updateZoomUI();
    updateGridBackground();
    drawFrame();
    redrawInk();
  }

  function redrawInk() {
    const dpr = window.devicePixelRatio || 1;
    inkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
    if (currentIndex < 0) return;
    inkCtx.setTransform(dpr * camZoom, 0, 0, dpr * camZoom, dpr * camPanX, dpr * camPanY);
    const paths = inkPathsPerStep.get(steps[currentIndex]?.id) || [];
    for (const path of paths) {
      if (path.tool === "user_text") {
        inkCtx.save();
        const fam = path.fontStyle === "serif"
          ? "'Times New Roman', Georgia, serif"
          : "'Segoe Print', 'Comic Sans MS', cursive, sans-serif";
        inkCtx.font = `600 ${path.size || 18}px ${fam}`;
        inkCtx.fillStyle = path.color || "#f8fafc";
        inkCtx.textAlign = "left";
        inkCtx.textBaseline = "top";
        inkCtx.fillText(String(path.text || ""), path.x, path.y);
        inkCtx.restore();
        continue;
      }
      if (path.tool === "auto_line") {
        inkCtx.save();
        inkCtx.strokeStyle = path.color || "#fbbf24";
        inkCtx.lineWidth = 3;
        inkCtx.lineCap = "round";
        inkCtx.beginPath();
        inkCtx.moveTo(path.x1, path.y1);
        inkCtx.lineTo(path.x2, path.y2);
        inkCtx.stroke();
        inkCtx.restore();
        continue;
      }
      if (path.tool === "auto_circle") {
        inkCtx.save();
        inkCtx.strokeStyle = path.color || "#fbbf24";
        inkCtx.lineWidth = 3;
        inkCtx.beginPath();
        inkCtx.arc(path.cx, path.cy, path.r, 0, Math.PI * 2);
        inkCtx.stroke();
        inkCtx.restore();
        continue;
      }
      if (path.tool === "auto_rect") {
        inkCtx.save();
        inkCtx.strokeStyle = path.color || "#fbbf24";
        inkCtx.lineWidth = 3;
        inkCtx.beginPath();
        if (typeof inkCtx.roundRect === "function") inkCtx.roundRect(path.x, path.y, path.w, path.h, 4);
        else inkCtx.rect(path.x, path.y, path.w, path.h);
        inkCtx.stroke();
        inkCtx.restore();
        continue;
      }
      if (path.tool === "highlight_shape") {
        const hCol = path.color || markColor || "#fde047";
        inkCtx.save();
        inkCtx.fillStyle = hexToRgba(hCol, 0.28);
        inkCtx.strokeStyle = hexToRgba(hCol, 0.85);
        inkCtx.lineWidth = 2.2;
        inkCtx.beginPath();
        if (path.kind === "circle") {
          inkCtx.arc(path.cx, path.cy, path.r, 0, Math.PI * 2);
        } else if (path.kind === "ellipse") {
          inkCtx.ellipse(path.cx, path.cy, path.rx, path.ry, 0, 0, Math.PI * 2);
        } else if (path.kind === "diamond") {
          const hw = path.w / 2, hh = path.h / 2;
          inkCtx.moveTo(path.cx, path.cy - hh);
          inkCtx.lineTo(path.cx + hw, path.cy);
          inkCtx.lineTo(path.cx, path.cy + hh);
          inkCtx.lineTo(path.cx - hw, path.cy);
          inkCtx.closePath();
        } else {
          if (typeof inkCtx.roundRect === "function") {
            inkCtx.roundRect(path.x, path.y, path.w, path.h, 6);
          } else {
            inkCtx.rect(path.x, path.y, path.w, path.h);
          }
        }
        inkCtx.fill();
        inkCtx.stroke();
        inkCtx.restore();
        continue;
      }
      if (!path.points || path.points.length < 2) continue;
      inkCtx.save();
      inkCtx.lineCap = "round";
      inkCtx.lineJoin = "round";
      if (path.tool === "eraser") {
        inkCtx.globalCompositeOperation = "destination-out";
        inkCtx.lineWidth = 18;
      } else if (path.tool === "highlighter") {
        inkCtx.globalCompositeOperation = "source-over";
        inkCtx.globalAlpha = 0.36;
        inkCtx.lineWidth = 20;
        inkCtx.strokeStyle = path.color || markColor || "#fde047";
      } else {
        inkCtx.strokeStyle = path.color;
        inkCtx.lineWidth = 3;
      }
      inkCtx.beginPath();
      inkCtx.moveTo(path.points[0].x, path.points[0].y);
      for (let i = 1; i < path.points.length; i++) {
        inkCtx.lineTo(path.points[i].x, path.points[i].y);
      }
      inkCtx.stroke();
      inkCtx.restore();
    }

    const selBox = steps[currentIndex] ? getSelectionBounds(steps[currentIndex]) : null;
    if (selBox) {
      inkCtx.save();
      inkCtx.strokeStyle = "#38bdf8";
      inkCtx.fillStyle = "rgba(56, 189, 248, 0.08)";
      inkCtx.lineWidth = 1.6 / camZoom;
      inkCtx.setLineDash([6 / camZoom, 4 / camZoom]);
      const pad = 6;
      inkCtx.fillRect(selBox.minX - pad, selBox.minY - pad, (selBox.maxX - selBox.minX) + pad * 2, (selBox.maxY - selBox.minY) + pad * 2);
      inkCtx.strokeRect(selBox.minX - pad, selBox.minY - pad, (selBox.maxX - selBox.minX) + pad * 2, (selBox.maxY - selBox.minY) + pad * 2);
      inkCtx.restore();
    }
    if (shapeDraft) {
      const rx = Math.min(shapeDraft.x1, shapeDraft.x2);
      const ry = Math.min(shapeDraft.y1, shapeDraft.y2);
      const rw = Math.abs(shapeDraft.x2 - shapeDraft.x1);
      const rh = Math.abs(shapeDraft.y2 - shapeDraft.y1);
      const cx = (shapeDraft.x1 + shapeDraft.x2) / 2;
      const cy = (shapeDraft.y1 + shapeDraft.y2) / 2;
      inkCtx.save();
      inkCtx.strokeStyle = shapeDraft.color || penColor || "#fbbf24";
      inkCtx.lineWidth = 2.2 / camZoom;
      inkCtx.setLineDash([6 / camZoom, 4 / camZoom]);
      inkCtx.beginPath();
      if (shapeDraft.kind === "circle") {
        inkCtx.arc(cx, cy, Math.max(8, Math.max(rw, rh) / 2), 0, Math.PI * 2);
      } else if (shapeDraft.kind === "ellipse") {
        inkCtx.ellipse(cx, cy, Math.max(10, rw / 2), Math.max(8, rh / 2), 0, 0, Math.PI * 2);
      } else if (shapeDraft.kind === "triangle") {
        inkCtx.moveTo(cx, ry);
        inkCtx.lineTo(rx + rw, ry + rh);
        inkCtx.lineTo(rx, ry + rh);
        inkCtx.closePath();
      } else if (shapeDraft.kind === "diamond") {
        inkCtx.moveTo(cx, ry);
        inkCtx.lineTo(rx + rw, cy);
        inkCtx.lineTo(cx, ry + rh);
        inkCtx.lineTo(rx, cy);
        inkCtx.closePath();
      } else if (shapeDraft.kind === "line" || shapeDraft.kind === "arrow") {
        inkCtx.moveTo(shapeDraft.x1, shapeDraft.y1);
        inkCtx.lineTo(shapeDraft.x2, shapeDraft.y2);
      } else {
        inkCtx.rect(rx, ry, Math.max(10, rw), Math.max(10, rh));
      }
      inkCtx.stroke();
      inkCtx.restore();
    }
    if (marqueeRect) {
      const rx = Math.min(marqueeRect.x1, marqueeRect.x2);
      const ry = Math.min(marqueeRect.y1, marqueeRect.y2);
      const rw = Math.abs(marqueeRect.x2 - marqueeRect.x1);
      const rh = Math.abs(marqueeRect.y2 - marqueeRect.y1);
      inkCtx.save();
      inkCtx.strokeStyle = "#38bdf8";
      inkCtx.fillStyle = "rgba(56, 189, 248, 0.12)";
      inkCtx.lineWidth = 1.5 / camZoom;
      inkCtx.setLineDash([5 / camZoom, 3 / camZoom]);
      inkCtx.fillRect(rx, ry, rw, rh);
      inkCtx.strokeRect(rx, ry, rw, rh);
      inkCtx.restore();
    }
  }

  function drawFrame() {
    const dpr = window.devicePixelRatio || 1;
    const W = diagramCanvas.width / dpr;
    const H = diagramCanvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    if (currentIndex < 0 || !steps[currentIndex]) {
      emptyHintEl.classList.remove("hidden");
      return;
    }
    emptyHintEl.classList.add("hidden");
    const step = steps[currentIndex];
    activeBoardFont = boardFontFamily(step);
    const pal = palette();
    const dtype = step.diagram_type || "flow";
    if (dtype !== "notes" && (step.nodes?.length > 0 || step.elements?.length > 0 || step.svg)) {
      notesMaxScroll = 0;
    }

    ctx.setTransform(dpr * camZoom, 0, 0, dpr * camZoom, dpr * camPanX, dpr * camPanY);

    const runScaledDiagram = (renderFn) => {
      const diagScale = notesFontPx / 17;
      const canScale = Math.abs(diagScale - 1) > 0.01 && typeof ctx.translate === "function" && typeof ctx.scale === "function";
      if (canScale) {
        ctx.save();
        ctx.translate(W / 2, H / 2);
        ctx.scale(diagScale, diagScale);
        ctx.translate(-W / 2, -H / 2);
        renderFn();
        ctx.restore();
      } else {
        renderFn();
      }
    };

    const hasSceneContent = (Array.isArray(step.elements) && step.elements.length > 0) || Boolean(step.svg && String(step.svg).trim());

    if (dtype === "scene" || (dtype !== "notes" && !step.nodes?.length && hasSceneContent)) {
      renderScene(step, W, H, pal);
    } else if (dtype === "notes") {
      renderNotesBoard(step, W, H, pal);
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (dtype === "tree" && step.nodes && step.nodes.length > 0) {
      runScaledDiagram(() => renderTree(step, W, H, pal));
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (dtype === "linked_list" && step.nodes && step.nodes.length > 0) {
      runScaledDiagram(() => renderLinkedList(step, W, H, pal));
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (dtype === "array" && step.nodes && step.nodes.length > 0) {
      runScaledDiagram(() => renderArray(step, W, H, pal));
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (dtype === "compare" && step.nodes && step.nodes.length > 0) {
      runScaledDiagram(() => renderCompare(step, W, H, pal));
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (step.nodes && step.nodes.length > 0) {
      runScaledDiagram(() => renderFlowOrGraph(step, W, H, pal));
      if (hasSceneContent) runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if (hasSceneContent) {
      runScaledDiagram(() => renderScene(step, W, H, pal));
    } else if ((step.notes && step.notes.length > 0) || step.caption || step.code || step.title) {
      renderNotesBoard(step, W, H, pal);
    }
  }

  function updateHeaderAndFooter() {
    stepLabelEl.textContent = steps.length > 0 ? `${currentIndex + 1} / ${steps.length}` : "0 / 0";
    if (currentIndex < 0 || !steps[currentIndex]) {
      titleEl.textContent = "MEERA Study Board";
      pillEl.textContent = "ready";
      captionEl.textContent = "Ready to draw step-by-step diagrams.";
      renderCodePane(null);
      return;
    }
    const step = steps[currentIndex];
    titleEl.textContent = step.title || "MEERA Study Board";
    pillEl.textContent = String(step.diagram_type || "board").replace("_", " ");
    captionEl.textContent = step.caption || "Draw or circle any node to ask Meera.";
    renderCodePane(step);
  }

  function playStepAnimation() {
    if (animFrameId) cancelAnimationFrame(animFrameId);
    animProgress = 0;
    const start = performance.now();
    const dur = 320;
    const tick = (now) => {
      animProgress = Math.min(1, (now - start) / dur);
      drawFrame();
      if (animProgress < 1) animFrameId = requestAnimationFrame(tick);
      else animFrameId = null;
    };
    animFrameId = requestAnimationFrame(tick);
  }

  function normalizeStepToEditableScene(step) {
    if (!step || typeof step !== "object") return step;
    const hasElems = Array.isArray(step.elements) && step.elements.length > 0;
    const hasNodes = Array.isArray(step.nodes) && step.nodes.length > 0;
    const hasSvg = Boolean(step.svg && String(step.svg).trim());
    const hasNotes = Array.isArray(step.notes) && step.notes.some((n) => String(n || "").trim());
    if (!hasElems && !hasNodes && !hasSvg && hasNotes) {
      const converted = [];
      let y = 44;
      if (step.title && String(step.title).trim()) {
        converted.push(`text 54,${y}|${String(step.title).trim()}|24|#fbbf24`);
        y += 52;
      }
      for (const rawNote of step.notes) {
        const txt = String(rawNote || "").trim();
        if (!txt) continue;
        converted.push(`text 54,${y}|${txt}|19|#f8fafc`);
        const estLines = Math.max(1, Math.ceil((txt.length * 10.5) / 760));
        y += estLines * 30 + 14;
      }
      step.elements = converted;
      step.notes = [];
      step.diagram_type = "scene";
      if (!step.font_style) step.font_style = "handwritten";
    }
    return step;
  }

  function applyBoardPacket(payload) {
    if (!payload) return;
    normalizeStepToEditableScene(payload);
    notesScrollY = 0;
    notesMaxScroll = 0;
    if (payload.action === "close") return;
    if (payload.action === "clear") {
      steps.length = 0;
      inkPathsPerStep.clear();
      currentIndex = -1;
      resetCamera();
      updateHeaderAndFooter();
      drawFrame();
      redrawInk();
      return;
    }
    const existingIdx = steps.findIndex((s) => s.id === payload.id);
    if (existingIdx >= 0) {
      steps[existingIdx] = payload;
      currentIndex = existingIdx;
    } else {
      steps.push(payload);
      if (steps.length > 40) steps.shift();
      currentIndex = steps.length - 1;
    }
    updateHeaderAndFooter();
    if (!userMovedCamera) fitCameraToContent(false);
    else redrawInk();
    playStepAnimation();
  }

  function resizeCanvases() {
    const pane = document.getElementById("canvas-pane");
    const rect = pane.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    [diagramCanvas, inkCanvas].forEach((cv) => {
      cv.width = Math.max(100, Math.round(rect.width * dpr));
      cv.height = Math.max(100, Math.round(rect.height * dpr));
    });
    drawFrame();
    redrawInk();
  }

  // Ink pointer drawing + Infinite Pan / Ctrl+Scroll Zoom
  function getScreenPos(ev) {
    const r = inkCanvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - camPanX) / camZoom, y: (sy - camPanY) / camZoom };
  }

  function rdpSimplify(pts, eps) {
    if (pts.length <= 2) return pts;
    const first = pts[0], last = pts[pts.length - 1];
    const dx = last.x - first.x, dy = last.y - first.y;
    const len = Math.hypot(dx, dy) || 1;
    let maxDist = 0, idx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs(dy * pts[i].x - dx * pts[i].y + last.x * first.y - last.y * first.x) / len;
      if (d > maxDist) { maxDist = d; idx = i; }
    }
    if (maxDist > eps) {
      const left = rdpSimplify(pts.slice(0, idx + 1), eps);
      const right = rdpSimplify(pts.slice(idx), eps);
      return left.slice(0, -1).concat(right);
    }
    return [first, last];
  }

  function rdpSimplifyClosed(pts, eps) {
    if (!Array.isArray(pts) || pts.length < 4) return pts || [];
    const p0 = pts[0];
    let farIdx = 0, farDist = -1;
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i].x - p0.x, pts[i].y - p0.y);
      if (d > farDist) { farDist = d; farIdx = i; }
    }
    if (farIdx === 0 || farIdx === pts.length - 1) return rdpSimplify(pts, eps);
    const half1 = rdpSimplify(pts.slice(0, farIdx + 1), eps);
    const half2 = rdpSimplify(pts.slice(farIdx), eps);
    const combined = half1.slice(0, -1).concat(half2);
    if (combined.length > 3 && Math.hypot(combined[0].x - combined[combined.length - 1].x, combined[0].y - combined[combined.length - 1].y) < Math.max(22, eps * 2.5)) {
      combined.pop();
    }
    return combined;
  }

  function makeRegularPolyPoints(cx, cy, r, sides, startAngle) {
    const pts = [];
    for (let i = 0; i < sides; i++) {
      const a = startAngle + (i * 2 * Math.PI) / sides;
      pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
    return pts;
  }

  function makeStarPoints(cx, cy, outerR, innerR, startAngle) {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const a = startAngle + (i * Math.PI) / 5;
      const rad = i % 2 === 0 ? outerR : innerR;
      pts.push({ x: cx + Math.cos(a) * rad, y: cy + Math.sin(a) * rad });
    }
    return pts;
  }

  function hasRecentNearbyPenInk(step, strokePath, pts) {
    if (!step || !Array.isArray(pts) || pts.length === 0) return false;
    const arr = inkPathsPerStep.get(step.id) || [];
    const now = Date.now();
    let sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
    for (const p of pts) {
      if (p.x < sMinX) sMinX = p.x;
      if (p.y < sMinY) sMinY = p.y;
      if (p.x > sMaxX) sMaxX = p.x;
      if (p.y > sMaxY) sMaxY = p.y;
    }
    for (let i = Math.max(0, arr.length - 20); i < arr.length; i++) {
      const p = arr[i];
      if (!p || p === strokePath || p.tool !== "pen") continue;
      if (p.createdAt && now - p.createdAt > 4500) continue;
      const b = getInkPathBounds(p);
      if (!b) continue;
      if (b.maxX >= sMinX - 200 && b.minX <= sMaxX + 200 && b.maxY >= sMinY - 110 && b.minY <= sMaxY + 110) {
        return true;
      }
    }
    return false;
  }

  function recognizeRoughShape(pts, isHandwritingContext = false) {
    if (!Array.isArray(pts) || pts.length < 5) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const w = maxX - minX;
    const h = maxY - minY;
    const diag = Math.hypot(w, h);
    if (diag < 60) return null;
    if (isHandwritingContext && diag < 115) return null;

    const first = pts[0];
    const last = pts[pts.length - 1];
    const endDist = Math.hypot(last.x - first.x, last.y - first.y);

    // 1. Arrow check: straight shaft to a tip in last 45% + sharp backtrack arrowhead hook
    let tipIdx = pts.length - 1;
    let maxTipDist = 0;
    const searchStart = Math.max(2, Math.floor(pts.length * 0.45));
    for (let i = searchStart; i < pts.length; i++) {
      const d = Math.hypot(pts[i].x - first.x, pts[i].y - first.y);
      if (d > maxTipDist) { maxTipDist = d; tipIdx = i; }
    }
    if (tipIdx < pts.length - 2 && maxTipDist > diag * 0.70) {
      const tip = pts[tipIdx];
      const hookLen = Math.hypot(last.x - tip.x, last.y - tip.y);
      const sdx = tip.x - first.x, sdy = tip.y - first.y;
      const slen = Math.hypot(sdx, sdy) || 1;
      let maxShaftPerp = 0;
      for (let i = 0; i <= tipIdx; i++) {
        const perp = Math.abs(sdy * pts[i].x - sdx * pts[i].y + tip.x * first.y - tip.y * first.x) / slen;
        if (perp > maxShaftPerp) maxShaftPerp = perp;
      }
      const hdx = last.x - tip.x, hdy = last.y - tip.y;
      const dot = (sdx * hdx + sdy * hdy) / (slen * (hookLen || 1));
      if (maxShaftPerp < Math.max(10, slen * 0.11) && hookLen >= 8 && hookLen <= slen * 0.48 && dot < -0.15) {
        return { tool: "auto_arrow", x1: first.x, y1: first.y, x2: tip.x, y2: tip.y };
      }
    }

    // 2. Straight line check (skip short/medium handwriting strokes like I, l, 1, -, / unless >= 110px & isolated)
    if (!isHandwritingContext && diag >= 110 && endDist > diag * 0.78) {
      const dx = last.x - first.x;
      const dy = last.y - first.y;
      const len = Math.hypot(dx, dy) || 1;
      let maxPerp = 0;
      for (const p of pts) {
        const perp = Math.abs(dy * p.x - dx * p.y + last.x * first.y - last.y * first.x) / len;
        if (perp > maxPerp) maxPerp = perp;
      }
      if (maxPerp < Math.max(8, len * 0.065)) {
        return { tool: "auto_line", x1: first.x, y1: first.y, x2: last.x, y2: last.y };
      }
    }

    // 3. Open smooth curve/arc check (require large isolated arc >= 165px so letters C, U, V, J, S stay ink!)
    if (!isHandwritingContext && endDist >= 165 && endDist >= diag * 0.5) {
      const dx = last.x - first.x, dy = last.y - first.y;
      const chordLen = Math.hypot(dx, dy) || 1;
      let posMax = 0, negMax = 0, peakPt = pts[Math.floor(pts.length / 2)];
      for (const p of pts) {
        const signed = (dy * p.x - dx * p.y + last.x * first.y - last.y * first.x) / chordLen;
        if (signed > posMax) { posMax = signed; if (posMax >= negMax) peakPt = p; }
        if (-signed > negMax) { negMax = -signed; if (negMax > posMax) peakPt = p; }
      }
      const major = Math.max(posMax, negMax);
      const minor = Math.min(posMax, negMax);
      if (major > Math.max(14, chordLen * 0.10) && major < chordLen * 0.72 && minor < major * 0.25) {
        const cx = 2 * peakPt.x - 0.5 * (first.x + last.x);
        const cy = 2 * peakPt.y - 0.5 * (first.y + last.y);
        return { tool: "auto_curve", x1: first.x, y1: first.y, cx, cy, x2: last.x, y2: last.y };
      }
    }

    // 4. Closed shapes: Triangle, Rectangle, Diamond, Circle, Ellipse, Pentagon, Hexagon, Star
    if (endDist < Math.max(36, diag * 0.44) && w > 18 && h > 18) {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const radii = pts.map((p) => Math.hypot(p.x - cx, p.y - cy));
      const avgR = radii.reduce((a, b) => a + b, 0) / radii.length;
      const variance = radii.reduce((a, r) => a + Math.abs(r - avgR), 0) / radii.length;
      const aspect = Math.max(w, h) / Math.max(1, Math.min(w, h));

      const verts = rdpSimplifyClosed(pts, Math.max(7, diag * 0.055));

      if (verts.length === 3) {
        return { tool: "auto_poly", points: verts };
      }

      const edgeTol = Math.max(13, Math.min(w, h) * 0.24);
      const onEdgeCount = pts.filter((p) =>
        Math.abs(p.x - minX) < edgeTol || Math.abs(p.x - maxX) < edgeTol ||
        Math.abs(p.y - minY) < edgeTol || Math.abs(p.y - maxY) < edgeTol
      ).length;
      const edgeRatio = onEdgeCount / pts.length;
      const calcPolyArea = (vs) => {
        let a = 0;
        for (let i = 0; i < vs.length; i++) {
          const p1 = vs[i], p2 = vs[(i + 1) % vs.length];
          a += p1.x * p2.y - p2.x * p1.y;
        }
        return Math.abs(a) / 2;
      };
      const bboxArea = Math.max(1, w * h);
      const polyFillRatio = verts.length >= 3 ? calcPolyArea(verts) / bboxArea : 0;

      if (verts.length === 4) {
        const topV = verts.reduce((best, v) => (v.y < best.y ? v : best), verts[0]);
        const botV = verts.reduce((best, v) => (v.y > best.y ? v : best), verts[0]);
        const leftV = verts.reduce((best, v) => (v.x < best.x ? v : best), verts[0]);
        const rightV = verts.reduce((best, v) => (v.x > best.x ? v : best), verts[0]);
        const isDiamond = Math.abs(topV.x - cx) < w * 0.25 && Math.abs(botV.x - cx) < w * 0.25 &&
          Math.abs(leftV.y - cy) < h * 0.25 && Math.abs(rightV.y - cy) < h * 0.25;
        if (isDiamond) {
          return { tool: "auto_diamond", cx, cy, w, h };
        }
        if (edgeRatio >= 0.70 && polyFillRatio >= 0.72) {
          return { tool: "auto_rect", x: minX, y: minY, w, h };
        }
        return { tool: "auto_poly", points: verts };
      }

      if (verts.length >= 5 && verts.length <= 6 && edgeRatio >= 0.78 && polyFillRatio >= 0.74) {
        return { tool: "auto_rect", x: minX, y: minY, w, h };
      }

      // Smooth circle or ellipse check BEFORE polygon fallback so rough circles never turn into octagons
      if (aspect < 1.25 && avgR > 12 && variance / avgR < 0.16) {
        return { tool: "auto_circle", cx, cy, r: avgR };
      }

      // Star check (~8-12 alternating sharp radial peaks)
      if (verts.length >= 8 && verts.length <= 12) {
        const vRadii = verts.map((v) => Math.hypot(v.x - cx, v.y - cy));
        let outerSum = 0, outerCnt = 0, innerSum = 0, innerCnt = 0;
        let peakIdx = 0, peakR = 0;
        for (let i = 0; i < verts.length; i++) {
          const prev = vRadii[(i - 1 + verts.length) % verts.length];
          const next = vRadii[(i + 1) % verts.length];
          if (vRadii[i] > prev && vRadii[i] > next) {
            outerSum += vRadii[i]; outerCnt++;
            if (vRadii[i] > peakR) { peakR = vRadii[i]; peakIdx = i; }
          } else if (vRadii[i] < prev && vRadii[i] < next) {
            innerSum += vRadii[i]; innerCnt++;
          }
        }
        if (outerCnt === 5 && innerCnt >= 4 && (outerSum / outerCnt) / Math.max(1, innerSum / innerCnt) > 1.45) {
          const startAng = Math.atan2(verts[peakIdx].y - cy, verts[peakIdx].x - cx);
          return { tool: "auto_poly", points: makeStarPoints(cx, cy, outerSum / outerCnt, innerSum / innerCnt, startAng) };
        }
      }

      // Polygons with 5..8 corners (Pentagon, Hexagon, Heptagon, Octagon)
      if (verts.length >= 5 && verts.length <= 8) {
        const startAng = Math.atan2(verts[0].y - cy, verts[0].x - cx);
        if (aspect < 1.35 && variance / avgR < 0.24) {
          return { tool: "auto_poly", points: makeRegularPolyPoints(cx, cy, avgR, verts.length, startAng) };
        }
        return { tool: "auto_poly", points: verts };
      }

      if (aspect < 1.25 && avgR > 12 && variance / avgR < 0.20) {
        return { tool: "auto_circle", cx, cy, r: avgR };
      }
      const ellErrors = pts.map((p) => {
        const nx = (p.x - cx) / Math.max(1, w / 2);
        const ny = (p.y - cy) / Math.max(1, h / 2);
        return Math.abs(Math.hypot(nx, ny) - 1);
      });
      const avgEllErr = ellErrors.reduce((a, b) => a + b, 0) / ellErrors.length;
      if (avgEllErr < 0.22) {
        return { tool: "auto_ellipse", cx, cy, rx: w / 2, ry: h / 2 };
      }
    }
    return null;
  }

  function computeSceneLayoutInfo(step) {
    const dpr = window.devicePixelRatio || 1;
    const W = diagramCanvas.width / dpr || 900;
    const H = diagramCanvas.height / dpr || 560;
    const elems = Array.isArray(step && step.elements) ? step.elements : [];
    const shapeKinds = new Set(["rect", "box", "circle", "ellipse", "oval", "diamond", "line", "arrow", "curve", "poly", "polygon", "polyline"]);
    const firstShapeIdx = elems.findIndex((raw) => {
      const sp = parsePrimitiveSpec(raw);
      return shapeKinds.has(String(sp.type || sp.kind || "").toLowerCase());
    });
    const proseLimit = firstShapeIdx >= 0 ? firstShapeIdx : elems.length;
    const fontScale = notesFontPx / 17;
    let sMinX = Infinity, sMaxX = -Infinity, sMinY = Infinity, sMaxY = -Infinity;
    if (firstShapeIdx >= 0) {
      for (let i = firstShapeIdx; i < elems.length; i++) {
        const spec = parsePrimitiveSpec(elems[i]);
        const kind = String(spec.type || spec.kind || "").toLowerCase();
        const nums = spec.nums || [];
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        if (kind === "rect" || kind === "box") {
          x1 = Number(spec.x ?? nums[0] ?? 100); y1 = Number(spec.y ?? nums[1] ?? 100);
          x2 = x1 + Number(spec.w ?? spec.width ?? nums[2] ?? 120); y2 = y1 + Number(spec.h ?? spec.height ?? nums[3] ?? 60);
        } else if (kind === "circle") {
          const cx = Number(spec.cx ?? nums[0] ?? 450), cy = Number(spec.cy ?? nums[1] ?? 280), r = Number(spec.r ?? nums[2] ?? 45);
          x1 = cx - r; x2 = cx + r; y1 = cy - r; y2 = cy + r;
        } else if (kind === "ellipse" || kind === "oval") {
          const cx = Number(spec.cx ?? nums[0] ?? 450), cy = Number(spec.cy ?? nums[1] ?? 280), rx = Number(spec.rx ?? nums[2] ?? 80), ry = Number(spec.ry ?? nums[3] ?? 50);
          x1 = cx - rx; x2 = cx + rx; y1 = cy - ry; y2 = cy + ry;
        } else if (kind === "diamond") {
          const cx = Number(spec.cx ?? nums[0] ?? 450), cy = Number(spec.cy ?? nums[1] ?? 260), w = Number(spec.w ?? nums[2] ?? 120), h = Number(spec.h ?? nums[3] ?? 70);
          x1 = cx - w / 2; x2 = cx + w / 2; y1 = cy - h / 2; y2 = cy + h / 2;
        } else if (kind === "line" || kind === "arrow") {
          const ax = Number(spec.x1 ?? nums[0] ?? 100), ay = Number(spec.y1 ?? nums[1] ?? 100), bx = Number(spec.x2 ?? nums[2] ?? 300), by = Number(spec.y2 ?? nums[3] ?? 100);
          x1 = Math.min(ax, bx); x2 = Math.max(ax, bx); y1 = Math.min(ay, by); y2 = Math.max(ay, by);
        } else if (kind === "curve") {
          const ax = Number(spec.x1 ?? nums[0] ?? 100), ay = Number(spec.y1 ?? nums[1] ?? 260), cx = Number(spec.cx ?? nums[2] ?? 260), cy = Number(spec.cy ?? nums[3] ?? 120), bx = Number(spec.x2 ?? nums[4] ?? 420), by = Number(spec.y2 ?? nums[5] ?? 260);
          x1 = Math.min(ax, cx, bx); x2 = Math.max(ax, cx, bx); y1 = Math.min(ay, cy, by); y2 = Math.max(ay, cy, by);
        } else if (kind === "poly" || kind === "polygon" || kind === "polyline") {
          const prs = Array.isArray(spec.points)
            ? spec.points.map((pt) => [Number(pt[0] ?? pt.x), Number(pt[1] ?? pt.y)])
            : String(spec.coordStr || "").split(";").map((pr) => pr.trim().split(/[,\s]+/).map(Number)).filter((p) => p.length >= 2);
          if (prs.length >= 2) {
            x1 = Math.min(...prs.map((p) => p[0])); x2 = Math.max(...prs.map((p) => p[0]));
            y1 = Math.min(...prs.map((p) => p[1])); y2 = Math.max(...prs.map((p) => p[1]));
          } else continue;
        } else continue;
        if (x1 < sMinX) sMinX = x1;
        if (x2 > sMaxX) sMaxX = x2;
        if (y1 < sMinY) sMinY = y1;
        if (y2 > sMaxY) sMaxY = y2;
      }
    }
    const leftColMaxW = Number.isFinite(sMinX) && sMinX >= 440 ? sMinX - 28 : 0;
    const proseBoxes = [];
    let lastText = null;
    let maxWorldX = 900;
    let maxWorldY = 560;
    for (let i = 0; i < proseLimit; i++) {
      const spec = parsePrimitiveSpec(elems[i]);
      const kind = String(spec.type || spec.kind || "").toLowerCase();
      if (kind !== "text" && kind !== "label") continue;
      const nums = spec.nums || [];
      const x = Number(spec.x ?? nums[0] ?? 100);
      const rawY = Number(spec.y ?? nums[1] ?? 100);
      let y = rawY;
      const content = String(spec.text ?? spec.content ?? spec.p1 ?? "");
      const rawSz = parseFloat(String(spec.size ?? spec.p2 ?? ""));
      const sz = Math.max(12, (Number.isFinite(rawSz) && rawSz > 0 ? rawSz : 16) * fontScale);
      const elemFont = spec.fontStyle || spec.p4 ? boardFontFamily({ font_style: spec.fontStyle || spec.p4 }) : activeBoardFont;
      const isUserPlaced = Array.isArray(step.userElements) && step.userElements.includes(elems[i]);
      if (!isUserPlaced && lastText && Math.abs(x - lastText.x1) < 100 && y < lastText.y2 + 6) {
        y = lastText.y2 + 8;
      }
      ctx.font = `600 ${Math.round(sz)}px ${elemFont}`;
      const maxWrapW = leftColMaxW && x <= 140 && rawY > 68 ? Math.max(220, leftColMaxW - x) : Math.max(220, 900 - x - 24);
      const lines = wrapLines(ctx, content, maxWrapW);
      const lineH = Math.round(sz * 1.35);
      const bottomY = y + Math.max(1, lines.length) * lineH;
      const rightX = x + Math.min(maxWrapW, Math.max(40, ...lines.map((l) => measureTextWidth(ctx, l))));
      const box = { x1: x, y1: y, x2: rightX, y2: bottomY };
      proseBoxes.push(box);
      lastText = box;
      if (rightX + 24 > maxWorldX) maxWorldX = rightX + 24;
      if (bottomY + 24 > maxWorldY) maxWorldY = bottomY + 24;
    }
    let diagramShiftY = 0;
    if (firstShapeIdx >= 0 && Number.isFinite(sMinY)) {
      let maxOverlapBottom = -Infinity;
      for (const tb of proseBoxes) {
        if (tb.x1 <= sMaxX + 24 && tb.x2 >= sMinX - 24 && tb.y1 <= sMinY + 95 && tb.y2 > maxOverlapBottom) {
          maxOverlapBottom = tb.y2;
        }
      }
      if (Number.isFinite(maxOverlapBottom) && maxOverlapBottom + 20 > sMinY) {
        diagramShiftY = Math.ceil(maxOverlapBottom + 20 - sMinY);
      }
      if (sMaxX + 24 > maxWorldX) maxWorldX = sMaxX + 24;
      if (sMaxY + diagramShiftY + 24 > maxWorldY) maxWorldY = sMaxY + diagramShiftY + 24;
      // Measure post-shape text/label elements (with collision cascade) so right-column/bottom notes also expand bounds
      const placedTextBoxes = proseBoxes.map((b) => ({ x1: b.x1, y1: b.y1, rightX: b.x2, bottomY: b.y2 }));
      for (let i = firstShapeIdx; i < elems.length; i++) {
        const spec = parsePrimitiveSpec(elems[i]);
        const kind = String(spec.type || spec.kind || "").toLowerCase();
        if (kind !== "text" && kind !== "label") continue;
        const nums = spec.nums || [];
        const x = Number(spec.x ?? nums[0] ?? 100);
        const rawY = Number(spec.y ?? nums[1] ?? 100);
        let y = rawY + diagramShiftY;
        const content = String(spec.text ?? spec.content ?? spec.p1 ?? "").replace(/\\n/g, "\n");
        const rawSz = parseFloat(String(spec.size ?? spec.p2 ?? ""));
        const sz = Math.max(12, (Number.isFinite(rawSz) && rawSz > 0 ? rawSz : 16) * fontScale);
        const elemFont = spec.fontStyle || spec.p4 ? boardFontFamily({ font_style: spec.fontStyle || spec.p4 }) : activeBoardFont;
        ctx.font = `600 ${Math.round(sz)}px ${elemFont}`;
        const maxWrapW = leftColMaxW && x <= 140 && rawY > 68 ? Math.max(220, leftColMaxW - x) : Math.max(220, 900 - x - 24);
        const lines = wrapLines(ctx, content, maxWrapW);
        const lineH = Math.round(sz * 1.35);
        const isUserPlaced = Array.isArray(step.userElements) && step.userElements.includes(elems[i]);
        const textRightX = x + Math.min(maxWrapW, Math.max(40, ...lines.map((l) => measureTextWidth(ctx, l))));
        let textH = Math.max(1, lines.length) * lineH;
        if (!isUserPlaced && placedTextBoxes.length > 0) {
          let maxCollY = -Infinity;
          for (const pt of placedTextBoxes) {
            if (x <= pt.rightX + 12 && textRightX >= pt.x1 - 12 && y < pt.bottomY + 8 && y + textH > pt.y1 - 4 && pt.bottomY > maxCollY) {
              maxCollY = pt.bottomY;
            }
          }
          if (Number.isFinite(maxCollY)) y = maxCollY + 10;
        }
        const bottomY = y + textH;
        placedTextBoxes.push({ x1: x, y1: y, rightX: textRightX, bottomY });
        if (textRightX + 24 > maxWorldX) maxWorldX = textRightX + 24;
        if (bottomY + 24 > maxWorldY) maxWorldY = bottomY + 24;
      }
    }
    const worldW = 900;
    const worldH = 560;
    const contentW = Math.max(900, Math.ceil(maxWorldX));
    const contentH = Math.max(560, Math.ceil(maxWorldY));
    const fitScale = Math.min(W / worldW, H / worldH);
    const ox = (W - worldW * fitScale) / 2;
    const oy = (H - worldH * fitScale) / 2;
    return { W, H, worldW, worldH, contentW, contentH, fitScale, ox, oy, firstShapeIdx, diagramShiftY, leftColMaxW };
  }

  function getCanvasFitMetrics(step) {
    if (step && Array.isArray(step.elements) && step.elements.length > 0) {
      return computeSceneLayoutInfo(step);
    }
    const dpr = window.devicePixelRatio || 1;
    const W = diagramCanvas.width / dpr || 900;
    const H = diagramCanvas.height / dpr || 560;
    const fitScale = Math.min(W / 900, H / 560);
    const ox = (W - 900 * fitScale) / 2;
    const oy = (H - 560 * fitScale) / 2;
    return { W, H, worldW: 900, worldH: 560, contentW: 900, contentH: 560, fitScale, ox, oy, firstShapeIdx: -1, diagramShiftY: 0 };
  }

  function pointToSegDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function syncHighlightsToServer(step) {
    if (!step || !ws || ws.readyState !== WebSocket.OPEN) return;
    const paths = inkPathsPerStep.get(step.id) || [];
    const highlightedItems = extractHighlightedItems(step, paths);
    const { ox, oy, fitScale } = getCanvasFitMetrics(step);
    const highlightBoxes = paths
      .filter((p) => p && (p.tool === "highlight_shape" || (p.tool === "pen" && Array.isArray(p.points) && p.points.length > 2)))
      .map((p) => {
        if (p.tool === "highlight_shape") {
          const bx = p.kind === "circle" || p.kind === "ellipse" || p.kind === "diamond" ? (p.cx - (p.r || p.rx || p.w / 2 || 20)) : (p.x || 0);
          const by = p.kind === "circle" || p.kind === "ellipse" || p.kind === "diamond" ? (p.cy - (p.r || p.ry || p.h / 2 || 20)) : (p.y || 0);
          const bw = p.kind === "circle" ? (p.r * 2) : (p.kind === "ellipse" ? p.rx * 2 : (p.w || 40));
          const bh = p.kind === "circle" ? (p.r * 2) : (p.kind === "ellipse" ? p.ry * 2 : (p.h || 40));
          return { x: Math.round((bx - ox) / fitScale), y: Math.round((by - oy) / fitScale), w: Math.round(bw / fitScale), h: Math.round(bh / fitScale), label: p.label || "" };
        }
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const pt of p.points) {
          if (pt.x < minX) minX = pt.x; if (pt.y < minY) minY = pt.y;
          if (pt.x > maxX) maxX = pt.x; if (pt.y > maxY) maxY = pt.y;
        }
        return { x: Math.round((minX - ox) / fitScale), y: Math.round((minY - oy) / fitScale), w: Math.round((maxX - minX) / fitScale), h: Math.round((maxY - minY) / fitScale), label: "" };
      });
    ws.send(JSON.stringify({ type: "board_highlight_update", stepId: step.id, highlightedItems, highlightBoxes }));
  }

  function syncCurrentStep(step) {
    if (step && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "board_sync_step", step }));
    }
    if (step) syncHighlightsToServer(step);
  }

  function pushUndoSnapshot(step) {
    if (!step || !step.id) return;
    if (!undoHistoryPerStep.has(step.id)) undoHistoryPerStep.set(step.id, []);
    const stack = undoHistoryPerStep.get(step.id);
    const inkClone = (inkPathsPerStep.get(step.id) || []).map((p) => ({
      ...p,
      points: Array.isArray(p.points) ? p.points.map((pt) => ({ ...pt })) : undefined
    }));
    stack.push({
      elements: Array.isArray(step.elements) ? [...step.elements] : [],
      userElements: Array.isArray(step.userElements) ? [...step.userElements] : [],
      ink: inkClone
    });
    if (stack.length > 40) stack.shift();
  }

  function selectActiveTool(toolName, activeBtn) {
    document.querySelectorAll("#btn-pen, #btn-highlighter, #btn-text-tool, #btn-shape-tool, #btn-fill-tool, #btn-select, #btn-move, #btn-eraser, #btn-pan").forEach((b) => b.classList.remove("active"));
    if (activeBtn) activeBtn.classList.add("active");
    else if (toolName === "pen" && btnPen) btnPen.classList.add("active");
    inkCanvas.classList.toggle("pan-mode", toolName === "pan" || isSpacePressed);
    inkCanvas.classList.toggle("select-mode", toolName === "select");
    inkCanvas.classList.toggle("text-mode", toolName === "text");
    inkCanvas.classList.toggle("fill-mode", toolName === "fill");
    activeTool = toolName;
    syncColorUI();
    if (toolName !== "select") {
      clearSelection();
      redrawInk();
    } else if (captionEl) {
      captionEl.textContent = "Select active: click/drag items — recolor, Copy (Ctrl+C), Paste (Ctrl+V), Group (Ctrl+G), or drag.";
    }
    if (toolName === "text" && captionEl) {
      captionEl.textContent = "Text tool active: click anywhere on the board (or double-click with any tool) and start typing.";
    } else if (toolName === "highlighter" && captionEl) {
      captionEl.textContent = "Mark tool active: highlight text/diagrams using your chosen Mark color.";
    } else if (toolName === "shape" && captionEl) {
      captionEl.textContent = `Shapes (${activeShapeKind}) active: click or drag on the board to draw, then use Fill to color inside.`;
    } else if (toolName === "fill" && captionEl) {
      captionEl.textContent = "Fill tool active: pick any color and click inside any shape (Rect, Circle, Triangle, Diamond) to fill it.";
    }
  }

  function openBoardTextInput(sp) {
    if (activeTextEditor) {
      try {
        if (typeof activeTextEditor._commit === "function") activeTextEditor._commit();
        else activeTextEditor.remove();
      } catch {}
      activeTextEditor = null;
    }
    const worldPt = screenToWorld(sp.x, sp.y);
    const curStep = currentIndex >= 0 ? steps[currentIndex] : null;
    let editElemIdx = -1;
    let initialText = "";
    let initialColor = textColor || "#f8fafc";
    if (curStep && Array.isArray(curStep.elements)) {
      const boxes = getSceneElementBoxes(curStep);
      const hit = boxes.find((b) => typeof b.elemIdx === "number" && b.label && worldPt.x >= b.minX && worldPt.x <= b.maxX && worldPt.y >= b.minY && worldPt.y <= b.maxY);
      if (hit) {
        const spc = parsePrimitiveSpec(curStep.elements[hit.elemIdx]);
        const k = String(spc.type || spc.kind || "").toLowerCase();
        if (k === "text" || k === "label") {
          editElemIdx = hit.elemIdx;
          initialText = hit.label;
          const parsedSz = parseFloat(String(spc.size ?? spc.p2 ?? ""));
          const existingCol = spc.color ?? (Number.isFinite(parsedSz) ? spc.p3 : spc.p2);
          if (existingCol) initialColor = existingCol;
        }
      }
    }
    const inp = document.createElement("textarea");
    inp.rows = 1;
    inp.wrap = "soft";
    inp.spellcheck = false;
    inp.value = initialText;
    inp.placeholder = "Type on board...";
    const fam = userTextFontStyle === "serif"
      ? "'Times New Roman', Georgia, serif"
      : "'Segoe Print', 'Comic Sans MS', cursive, sans-serif";
    const fontSz = Math.max(16, Math.round(notesFontPx * camZoom));
    const paneW = canvasPaneEl ? canvasPaneEl.clientWidth : 900;
    const leftPx = Math.max(8, Math.min(Math.max(8, paneW - 220), Math.round(sp.x)));
    const topPx = Math.max(8, Math.round(sp.y));
    const maxAvailW = Math.max(220, paneW - leftPx - 18);
    const isPaper = document.body.dataset.boardTheme === "paper";
    inp.style.position = "absolute";
    inp.style.left = `${leftPx}px`;
    inp.style.top = `${topPx}px`;
    inp.style.zIndex = "50";
    inp.style.background = isPaper ? "rgba(255, 255, 255, 0.72)" : "rgba(15, 23, 42, 0.42)";
    inp.style.color = initialColor;
    inp.style.border = "1px dashed rgba(56, 189, 248, 0.55)";
    inp.style.borderRadius = "6px";
    inp.style.padding = "2px 6px";
    inp.style.font = `600 ${fontSz}px/1.35 ${fam}`;
    inp.style.width = `${Math.min(maxAvailW, 240)}px`;
    inp.style.minHeight = `${Math.round(fontSz * 1.45) + 6}px`;
    inp.style.resize = "none";
    inp.style.overflow = "hidden";
    inp.style.whiteSpace = "pre-wrap";
    inp.style.wordBreak = "break-word";
    inp.style.outline = "none";
    inp.style.userSelect = "text";

    const resizeEditor = () => {
      try {
        ctx.save();
        ctx.font = `600 ${fontSz}px ${fam}`;
        const lines = (inp.value || inp.placeholder).split(/\r?\n/);
        let widest = 180;
        for (const ln of lines) {
          widest = Math.max(widest, ctx.measureText(ln).width + 32);
        }
        ctx.restore();
        const nextW = Math.min(maxAvailW, Math.max(200, Math.ceil(widest)));
        inp.style.width = `${nextW}px`;
        inp.style.height = "auto";
        inp.style.height = `${Math.max(Math.round(fontSz * 1.45) + 6, inp.scrollHeight)}px`;
      } catch {}
    };

    const openedAt = Date.now();
    canvasPaneEl.appendChild(inp);
    activeTextEditor = inp;
    resizeEditor();
    if (captionEl) {
      captionEl.textContent = "Typing directly on board: Enter = next line • Ctrl+Enter or click outside when done.";
    }
    requestAnimationFrame(() => {
      setTimeout(() => {
        try {
          if (document.body.contains(inp)) {
            inp.focus();
            if (initialText) inp.select();
            resizeEditor();
          }
        } catch {}
      }, 10);
    });

    const curFontTag = userTextFontStyle;
    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      const val = inp.value.replace(/\r/g, "").trim();
      try { inp.remove(); } catch {}
      if (activeTextEditor === inp) activeTextEditor = null;
      if (editElemIdx >= 0 && curStep) {
        pushUndoSnapshot(curStep);
        const oldRaw = curStep.elements[editElemIdx];
        const oldGid = getElemGroupId(oldRaw);
        if (!val) {
          curStep.elements.splice(editElemIdx, 1);
        } else {
          const spc = parsePrimitiveSpec(oldRaw);
          const nums = spc.nums || [];
          const ex = Math.round(spc.x ?? nums[0] ?? worldPt.x);
          const ey = Math.round(spc.y ?? nums[1] ?? worldPt.y);
          const parsedSz = parseFloat(String(spc.size ?? spc.p2 ?? ""));
          const esz = Math.round(Number.isFinite(parsedSz) && parsedSz > 0 ? parsedSz : 18);
          const editCol = String(inp.dataset.pickedColor || spc.color || (Number.isFinite(parsedSz) ? spc.p3 : "") || textColor || "#f8fafc");
          const eFont = spc.p4 || curFontTag;
          const rebuilt = `text ${ex},${ey}|${val}|${esz}|${editCol}|${eFont}`;
          const nextRaw = oldGid ? setElemGroupId(rebuilt, oldGid) : rebuilt;
          curStep.elements[editElemIdx] = nextRaw;
          if (Array.isArray(curStep.userElements)) {
            const ui = curStep.userElements.indexOf(oldRaw);
            if (ui >= 0) curStep.userElements[ui] = nextRaw;
          }
        }
        syncCurrentStep(curStep);
        drawFrame();
        redrawInk();
        return;
      }
      if (!val) return;
      if (currentIndex < 0) {
        steps.push({ id: `free_${Date.now()}`, title: "My Notes", diagram_type: "scene", nodes: [], elements: [], caption: "" });
        currentIndex = 0;
        updateHeaderAndFooter();
      }
      const step = steps[currentIndex];
      pushUndoSnapshot(step);
      if (!Array.isArray(step.elements)) step.elements = [];
      const { ox, oy, fitScale } = getCanvasFitMetrics(step);
      const modelX = Math.round((worldPt.x - ox) / fitScale);
      const modelY = Math.round((worldPt.y - oy) / fitScale);
      const chosenTextCol = String(inp.dataset.pickedColor || textColor || "#f8fafc");
      const rawTxt = `text ${modelX},${modelY}|${val}|18|${chosenTextCol}|${userTextFontStyle}`;
      step.elements.push(rawTxt);
      if (!Array.isArray(step.userElements)) step.userElements = [];
      step.userElements.push(rawTxt);
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
    };
    inp._commit = commit;
    inp.addEventListener("input", resizeEditor);
    inp.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        commit();
      } else if (ev.key === "Escape") {
        committed = true;
        try { inp.remove(); } catch {}
        activeTextEditor = null;
      } else if (ev.key === "Enter") {
        setTimeout(resizeEditor, 0);
      }
    });
    inp.addEventListener("blur", () => {
      if (Date.now() - openedAt < 180) {
        setTimeout(() => { try { if (!committed && document.body.contains(inp)) inp.focus(); } catch {} }, 10);
        return;
      }
      commit();
    });
  }

  let draggingElemIdx = -1;
  let draggingInkIdx = -1;
  let dragLastWorld = null;
  let isErasing = false;
  let eraseDirty = false;

  function eraseAtWorldPoint(step, wx, wy) {
    if (!step) return false;
    let changed = false;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (let i = inkArr.length - 1; i >= 0; i--) {
      const p = inkArr[i];
      if (!p) continue;
      let hit = false;
      if (p.tool === "highlight_shape") {
        if (p.kind === "circle") hit = Math.hypot(wx - p.cx, wy - p.cy) <= p.r + 8;
        else if (p.kind === "ellipse") hit = Math.hypot((wx - p.cx) / Math.max(1, p.rx), (wy - p.cy) / Math.max(1, p.ry)) <= 1.15;
        else hit = wx >= p.x - 8 && wx <= p.x + p.w + 8 && wy >= p.y - 8 && wy <= p.y + p.h + 8;
      } else if (Array.isArray(p.points) && p.points.length > 0) {
        for (let k = 0; k < p.points.length; k++) {
          const pt = p.points[k];
          if (Math.hypot(wx - pt.x, wy - pt.y) <= 16) { hit = true; break; }
          if (k > 0 && pointToSegDist(wx, wy, p.points[k - 1].x, p.points[k - 1].y, pt.x, pt.y) <= 14) { hit = true; break; }
        }
      }
      if (hit) {
        inkArr.splice(i, 1);
        changed = true;
      }
    }
    const boxes = getSceneElementBoxes(step);
    const toRemove = [];
    for (const b of boxes) {
      if (typeof b.elemIdx !== "number") continue;
      let hit = false;
      if (b.kind === "line" || b.kind === "arrow") {
        hit = pointToSegDist(wx, wy, b.x1, b.y1, b.x2, b.y2) <= 14;
      } else if (b.kind === "circle") {
        hit = Math.hypot(wx - b.cx, wy - b.cy) <= b.r + 10;
      } else {
        hit = wx >= b.minX - 6 && wx <= b.maxX + 6 && wy >= b.minY - 6 && wy <= b.maxY + 6;
      }
      if (hit && !toRemove.includes(b.elemIdx)) toRemove.push(b.elemIdx);
    }
    if (toRemove.length > 0 && Array.isArray(step.elements)) {
      toRemove.sort((a, b) => b - a);
      for (const idx of toRemove) step.elements.splice(idx, 1);
      changed = true;
    }
    if (changed) {
      drawFrame();
      redrawInk();
    }
    return changed;
  }

  function transformElementSpec(raw, dx, dy, overrideColor = "", overrideFill = "__KEEP__") {
    const spc = parsePrimitiveSpec(raw);
    const gid = spc.groupId || getElemGroupId(raw);
    const k = String(spc.type || spc.kind || "").toLowerCase();
    const nums = spc.nums || [];
    const curFill = overrideFill === "__KEEP__" ? String(spc.fill || spc.p3 || "").trim() : String(overrideFill || "").trim();
    const fillSuffix = curFill ? `|${curFill}` : "";
    let next = raw;
    if (k === "text" || k === "label") {
      const x = Math.round((spc.x ?? nums[0] ?? 100) + dx);
      const y = Math.round((spc.y ?? nums[1] ?? 100) + dy);
      const content = spc.text ?? spc.content ?? spc.p1 ?? "";
      const rawSz = parseFloat(String(spc.size ?? spc.p2 ?? ""));
      const sz = Math.round(Number.isFinite(rawSz) && rawSz > 0 ? rawSz : 16);
      const col = overrideColor || spc.color || (Number.isFinite(rawSz) ? spc.p3 : spc.p2) || "#f8fafc";
      const fontTag = String(spc.fontStyle ?? (Number.isFinite(rawSz) ? spc.p4 : spc.p3) ?? "").trim();
      next = `text ${x},${y}|${content}|${sz}|${col}${fontTag ? `|${fontTag}` : ""}`;
    } else if (k === "rect" || k === "box") {
      const x = Math.round((spc.x ?? nums[0] ?? 100) + dx);
      const y = Math.round((spc.y ?? nums[1] ?? 100) + dy);
      const w = Math.round(spc.w ?? nums[2] ?? 140);
      const h = Math.round(spc.h ?? nums[3] ?? 60);
      next = `rect ${x},${y},${w},${h}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}${fillSuffix}`;
    } else if (k === "circle") {
      const cx = Math.round((spc.cx ?? nums[0] ?? 200) + dx);
      const cy = Math.round((spc.cy ?? nums[1] ?? 200) + dy);
      const r = Math.round(spc.r ?? nums[2] ?? 40);
      next = `circle ${cx},${cy},${r}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}${fillSuffix}`;
    } else if (k === "ellipse") {
      const cx = Math.round((spc.cx ?? nums[0] ?? 200) + dx);
      const cy = Math.round((spc.cy ?? nums[1] ?? 200) + dy);
      const rx = Math.round(spc.rx ?? nums[2] ?? 60);
      const ry = Math.round(spc.ry ?? nums[3] ?? 35);
      next = `ellipse ${cx},${cy},${rx},${ry}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}${fillSuffix}`;
    } else if (k === "diamond") {
      const cx = Math.round((spc.cx ?? nums[0] ?? 200) + dx);
      const cy = Math.round((spc.cy ?? nums[1] ?? 200) + dy);
      const w = Math.round(spc.w ?? nums[2] ?? 120);
      const h = Math.round(spc.h ?? nums[3] ?? 70);
      next = `diamond ${cx},${cy},${w},${h}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}${fillSuffix}`;
    } else if (k === "line" || k === "arrow") {
      const x1 = Math.round((spc.x1 ?? nums[0] ?? 100) + dx);
      const y1 = Math.round((spc.y1 ?? nums[1] ?? 100) + dy);
      const x2 = Math.round((spc.x2 ?? nums[2] ?? 300) + dx);
      const y2 = Math.round((spc.y2 ?? nums[3] ?? 100) + dy);
      next = k === "arrow"
        ? `arrow ${x1},${y1},${x2},${y2}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}`
        : `line ${x1},${y1},${x2},${y2}|${overrideColor || spc.color || spc.p1 || ""}`;
    } else if (k === "curve") {
      const x1 = Math.round((spc.x1 ?? nums[0] ?? 100) + dx);
      const y1 = Math.round((spc.y1 ?? nums[1] ?? 260) + dy);
      const cx = Math.round((spc.cx ?? nums[2] ?? 260) + dx);
      const cy = Math.round((spc.cy ?? nums[3] ?? 120) + dy);
      const x2 = Math.round((spc.x2 ?? nums[4] ?? 420) + dx);
      const y2 = Math.round((spc.y2 ?? nums[5] ?? 260) + dy);
      next = `curve ${x1},${y1},${cx},${cy},${x2},${y2}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}`;
    } else if (k === "poly" || k === "polygon" || k === "polyline") {
      const pts = Array.isArray(spc.points)
        ? spc.points.map((pt) => [Math.round((pt[0] ?? pt.x) + dx), Math.round((pt[1] ?? pt.y) + dy)])
        : String(spc.coordStr || "")
            .split(";")
            .map((pair) => pair.trim().split(/[,\s]+/).map(Number))
            .filter((p) => p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
            .map((p) => [Math.round(p[0] + dx), Math.round(p[1] + dy)]);
      if (pts.length >= 2) {
        next = `${k} ${pts.map((p) => `${p[0]},${p[1]}`).join(";")}|${spc.label ?? spc.p1 ?? ""}|${overrideColor || spc.color || spc.p2 || ""}${k !== "polyline" ? fillSuffix : ""}`;
      }
    }
    return gid ? setElemGroupId(next, gid) : next;
  }

  function isFillableShapeElem(raw) {
    const k = String(parsePrimitiveSpec(raw).kind || "").toLowerCase();
    return k === "rect" || k === "box" || k === "circle" || k === "ellipse" || k === "oval" || k === "diamond" || k === "poly" || k === "polygon";
  }

  function formatFillRgba(col) {
    return /^rgba?\(/i.test(String(col || "").trim()) ? String(col).trim() : hexToRgba(col, 0.42);
  }

  function fillShapeByIndex(step, elemIdx, col) {
    if (!step || !Array.isArray(step.elements) || !step.elements[elemIdx]) return false;
    const oldRaw = step.elements[elemIdx];
    if (!isFillableShapeElem(oldRaw)) return false;
    const nextRaw = transformElementSpec(oldRaw, 0, 0, "", formatFillRgba(col));
    step.elements[elemIdx] = nextRaw;
    if (Array.isArray(step.userElements)) {
      const ui = step.userElements.indexOf(oldRaw);
      if (ui >= 0) step.userElements[ui] = nextRaw;
    }
    return true;
  }

  function fillObjectAtWorldPoint(step, wp, col) {
    if (!step || !Array.isArray(step.elements)) return false;
    const boxes = getSceneElementBoxes(step);
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (typeof b.elemIdx !== "number" || !isFillableShapeElem(step.elements[b.elemIdx])) continue;
      const hit = b.kind === "circle"
        ? Math.hypot(wp.x - b.cx, wp.y - b.cy) <= b.r + 6
        : (wp.x >= b.minX - 4 && wp.x <= b.maxX + 4 && wp.y >= b.minY - 4 && wp.y <= b.maxY + 4);
      if (hit) {
        pushUndoSnapshot(step);
        fillShapeByIndex(step, b.elemIdx, col);
        syncCurrentStep(step);
        drawFrame();
        redrawInk();
        if (captionEl) captionEl.textContent = "Shape filled with selected color.";
        return true;
      }
    }
    if (captionEl) captionEl.textContent = "Click inside a closed shape (Rect, Circle, Oval, Triangle, Diamond) to fill color.";
    return false;
  }

  function fillSelectedShapes(col) {
    if (currentIndex < 0 || !steps[currentIndex] || selectedElemIndices.size === 0) return 0;
    const step = steps[currentIndex];
    let count = 0;
    const targets = [...selectedElemIndices].filter((idx) => step.elements?.[idx] && isFillableShapeElem(step.elements[idx]));
    if (targets.length === 0) return 0;
    pushUndoSnapshot(step);
    for (const idx of targets) {
      if (fillShapeByIndex(step, idx, col)) count++;
    }
    if (count > 0) {
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
      if (captionEl) captionEl.textContent = `Filled ${count} selected shape(s).`;
    }
    return count;
  }

  function copyCurrentSelection() {
    if (currentIndex < 0 || !steps[currentIndex]) return 0;
    const step = steps[currentIndex];
    const total = selectedInkIndices.size + selectedElemIndices.size;
    if (total === 0) {
      if (captionEl) captionEl.textContent = "Select an item first (click/drag with Select or left-click-hold), then Copy (Ctrl+C).";
      return 0;
    }
    const inkArr = inkPathsPerStep.get(step.id) || [];
    const inkItems = [...selectedInkIndices].sort((a, b) => a - b).map((idx) => {
      const p = inkArr[idx];
      if (!p) return null;
      return { ...p, points: Array.isArray(p.points) ? p.points.map((pt) => ({ ...pt })) : undefined };
    }).filter(Boolean);
    const elemItems = [...selectedElemIndices].sort((a, b) => a - b).map((idx) => {
      const raw = step.elements?.[idx];
      return raw ? { raw, isUser: Array.isArray(step.userElements) && step.userElements.includes(raw) } : null;
    }).filter(Boolean);
    boardClipboard = { inkItems, elemItems };
    pasteSerial = 0;
    const copiedCount = inkItems.length + elemItems.length;
    if (captionEl) captionEl.textContent = `Copied ${copiedCount} item(s) — press Ctrl+V or click Paste.`;
    return copiedCount;
  }

  function pasteClipboardItems() {
    if (!boardClipboard || (boardClipboard.inkItems.length === 0 && boardClipboard.elemItems.length === 0)) {
      if (captionEl) captionEl.textContent = "Nothing copied yet — select any shape/stroke/text and press Ctrl+C first.";
      return 0;
    }
    if (currentIndex < 0) {
      steps.push({ id: `free_${Date.now()}`, title: "My Notes", diagram_type: "scene", nodes: [], elements: [], caption: "" });
      currentIndex = 0;
      updateHeaderAndFooter();
    }
    const step = steps[currentIndex];
    pushUndoSnapshot(step);
    pasteSerial += 1;
    const offset = pasteSerial * 24;
    const gidMap = new Map();
    const mapGid = (oldGid) => {
      if (!oldGid) return "";
      if (!gidMap.has(oldGid)) gidMap.set(oldGid, `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`);
      return gidMap.get(oldGid);
    };

    clearSelection();
    if (!inkPathsPerStep.has(step.id)) inkPathsPerStep.set(step.id, []);
    const inkArr = inkPathsPerStep.get(step.id);
    for (const src of boardClipboard.inkItems) {
      const clone = { ...src, createdAt: Date.now(), points: Array.isArray(src.points) ? src.points.map((pt) => ({ x: pt.x + offset, y: pt.y + offset })) : undefined };
      if (clone.tool === "highlight_shape") {
        if (clone.kind === "circle" || clone.kind === "ellipse" || clone.kind === "diamond") { clone.cx += offset; clone.cy += offset; }
        else { clone.x += offset; clone.y += offset; }
      }
      if (clone.groupId) clone.groupId = mapGid(clone.groupId);
      inkArr.push(clone);
      selectedInkIndices.add(inkArr.length - 1);
    }

    if (!Array.isArray(step.elements)) step.elements = [];
    if (!Array.isArray(step.userElements)) step.userElements = [];
    const { fitScale } = getCanvasFitMetrics(step);
    const dxModel = offset / (fitScale || 1);
    for (const item of boardClipboard.elemItems) {
      let nextRaw = shiftElementSpec(item.raw, dxModel, dxModel);
      const oldGid = getElemGroupId(nextRaw);
      if (oldGid) nextRaw = setElemGroupId(nextRaw, mapGid(oldGid));
      step.elements.push(nextRaw);
      if (item.isUser) step.userElements.push(nextRaw);
      selectedElemIndices.add(step.elements.length - 1);
    }

    const total = selectedInkIndices.size + selectedElemIndices.size;
    syncCurrentStep(step);
    drawFrame();
    redrawInk();
    if (captionEl) captionEl.textContent = `Pasted ${total} item(s) — drag to position.`;
    return total;
  }

  function shiftElementSpec(raw, dx, dy) {
    return transformElementSpec(raw, dx, dy, "");
  }

  function recolorCurrentSelection(newColor) {
    if (currentIndex < 0 || !steps[currentIndex]) return false;
    const total = selectedInkIndices.size + selectedElemIndices.size;
    if (total === 0) return false;
    const step = steps[currentIndex];
    pushUndoSnapshot(step);
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (const idx of selectedInkIndices) {
      if (inkArr[idx]) inkArr[idx].color = newColor;
    }
    if (Array.isArray(step.elements)) {
      for (const idx of selectedElemIndices) {
        const oldRaw = step.elements[idx];
        if (!oldRaw) continue;
        const nextRaw = transformElementSpec(oldRaw, 0, 0, newColor);
        step.elements[idx] = nextRaw;
        if (Array.isArray(step.userElements)) {
          const ui = step.userElements.indexOf(oldRaw);
          if (ui >= 0) step.userElements[ui] = nextRaw;
        }
      }
    }
    syncCurrentStep(step);
    drawFrame();
    redrawInk();
    if (captionEl) captionEl.textContent = `Recolored ${total} selected item(s).`;
    return true;
  }

  function clearLongPressTimer() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressStartScreen = null;
  }

  function findObjectAtWorldPoint(step, wp, skipInkPath = null) {
    if (!step) return null;
    const inkArr = inkPathsPerStep.get(step.id) || [];
    for (let i = inkArr.length - 1; i >= 0; i--) {
      const p = inkArr[i];
      if (!p || p === skipInkPath) continue;
      if (p.tool === "highlight_shape") {
        const hit = p.kind === "circle"
          ? Math.hypot(wp.x - p.cx, wp.y - p.cy) <= p.r + 10
          : (wp.x >= p.x - 10 && wp.x <= p.x + (p.w || 20) + 10 && wp.y >= p.y - 10 && wp.y <= p.y + (p.h || 20) + 10);
        if (hit) return { inkIdx: i, elemIdx: -1 };
      } else if (Array.isArray(p.points) && p.points.some((pt) => Math.hypot(wp.x - pt.x, wp.y - pt.y) <= 16)) {
        return { inkIdx: i, elemIdx: -1 };
      }
    }
    const boxes = getSceneElementBoxes(step);
    const hitEl = boxes.find((b) => {
      if (b.kind === "line" || b.kind === "arrow") return pointToSegDist(wp.x, wp.y, b.x1, b.y1, b.x2, b.y2) <= 14;
      if (b.kind === "circle") return Math.hypot(wp.x - b.cx, wp.y - b.cy) <= b.r + 10;
      return wp.x >= b.minX - 6 && wp.x <= b.maxX + 6 && wp.y >= b.minY - 6 && wp.y <= b.maxY + 6;
    });
    if (hitEl && typeof hitEl.elemIdx === "number") {
      return { inkIdx: -1, elemIdx: hitEl.elemIdx };
    }
    return null;
  }

  inkCanvas.addEventListener("pointerdown", (ev) => {
    if (isLocked) return;
    clearLongPressTimer();
    isLongPressGrab = false;
    const sp = getScreenPos(ev);
    const wantsPan = activeTool === "pan" || isSpacePressed || ev.button === 1 || ev.button === 2;
    if (wantsPan) {
      isPanning = true;
      panLastScreen = sp;
      inkCanvas.classList.add("panning");
      try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
      return;
    }
    if (activeTool === "text") {
      ev.preventDefault();
      ev.stopPropagation();
      openBoardTextInput(sp);
      return;
    }
    if (activeTool === "fill" && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      fillObjectAtWorldPoint(steps[currentIndex], wp, fillColor);
      return;
    }
    if (activeTool === "shape") {
      if (currentIndex < 0) {
        steps.push({ id: `free_${Date.now()}`, title: "My Shapes", diagram_type: "scene", nodes: [], elements: [], caption: "Draw shapes or use Fill." });
        currentIndex = 0;
        updateHeaderAndFooter();
        drawFrame();
      }
      const startWp = screenToWorld(sp.x, sp.y);
      shapeDraft = { kind: activeShapeKind, x1: startWp.x, y1: startWp.y, x2: startWp.x, y2: startWp.y, color: penColor || "#fbbf24" };
      try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
      redrawInk();
      return;
    }
    if (activeTool === "select" && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      const step = steps[currentIndex];
      const selBox = !ev.shiftKey ? getSelectionBounds(step) : null;
      if (selBox && wp.x >= selBox.minX - 6 && wp.x <= selBox.maxX + 6 && wp.y >= selBox.minY - 6 && wp.y <= selBox.maxY + 6) {
        pushUndoSnapshot(step);
        isDraggingSelection = true;
        selectionDragLastWorld = wp;
        try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
        return;
      }
      if (!ev.shiftKey) clearSelection();
      const hit = findObjectAtWorldPoint(step, wp);
      const inkArr = inkPathsPerStep.get(step.id) || [];
      if (hit && hit.inkIdx >= 0) {
        selectedInkIndices.add(hit.inkIdx);
        if (inkArr[hit.inkIdx]?.groupId) selectGroupMembers(step, inkArr[hit.inkIdx].groupId);
        pushUndoSnapshot(step);
        isDraggingSelection = true;
        selectionDragLastWorld = wp;
      } else if (hit && hit.elemIdx >= 0) {
        selectedElemIndices.add(hit.elemIdx);
        const gid = getElemGroupId(step.elements[hit.elemIdx]);
        if (gid) selectGroupMembers(step, gid);
        pushUndoSnapshot(step);
        isDraggingSelection = true;
        selectionDragLastWorld = wp;
      } else {
        marqueeRect = { x1: wp.x, y1: wp.y, x2: wp.x, y2: wp.y };
      }
      try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
      redrawInk();
      return;
    }
    if (activeTool === "move" && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      const step = steps[currentIndex];
      const inkArr = inkPathsPerStep.get(step.id) || [];
      draggingInkIdx = -1;
      draggingElemIdx = -1;
      for (let i = inkArr.length - 1; i >= 0; i--) {
        const p = inkArr[i];
        if (!p) continue;
        if (p.tool === "highlight_shape") {
          const hit = p.kind === "circle"
            ? Math.hypot(wp.x - p.cx, wp.y - p.cy) <= p.r + 10
            : (wp.x >= p.x - 10 && wp.x <= p.x + p.w + 10 && wp.y >= p.y - 10 && wp.y <= p.y + p.h + 10);
          if (hit) { draggingInkIdx = i; break; }
        } else if (Array.isArray(p.points) && p.points.some((pt) => Math.hypot(wp.x - pt.x, wp.y - pt.y) <= 18)) {
          draggingInkIdx = i; break;
        }
      }
      const boxes = getSceneElementBoxes(step);
      const hit = boxes.find((b) => {
        if (b.kind === "line" || b.kind === "arrow") return pointToSegDist(wp.x, wp.y, b.x1, b.y1, b.x2, b.y2) <= 14;
        if (b.kind === "circle") return Math.hypot(wp.x - b.cx, wp.y - b.cy) <= b.r + 10;
        return wp.x >= b.minX && wp.x <= b.maxX && wp.y >= b.minY && wp.y <= b.maxY;
      });
      if (hit && typeof hit.elemIdx === "number") {
        draggingElemIdx = hit.elemIdx;
      }
      if (draggingInkIdx >= 0 || draggingElemIdx >= 0) {
        pushUndoSnapshot(step);
        dragLastWorld = wp;
        try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
      }
      return;
    }
    if (activeTool === "eraser") {
      if (currentIndex >= 0 && steps[currentIndex]) {
        pushUndoSnapshot(steps[currentIndex]);
        isErasing = true;
        const wp = screenToWorld(sp.x, sp.y);
        eraseDirty = eraseAtWorldPoint(steps[currentIndex], wp.x, wp.y);
        try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
      }
      return;
    }
    clearSelection();
    isDrawingInk = true;
    try { inkCanvas.setPointerCapture(ev.pointerId); } catch {}
    if (currentIndex < 0) {
      steps.push({ id: `free_${Date.now()}`, title: "My Rough Sketch", diagram_type: "scene", nodes: [], elements: [], caption: "Draw & click Show Meera." });
      currentIndex = 0;
      updateHeaderAndFooter();
      drawFrame();
    }
    const step = steps[currentIndex];
    pushUndoSnapshot(step);
    const stepId = step.id;
    if (!inkPathsPerStep.has(stepId)) inkPathsPerStep.set(stepId, []);
    const startWp = screenToWorld(sp.x, sp.y);
    currentInkPath = { tool: activeTool, color: getActiveColorForTool(activeTool), createdAt: Date.now(), points: [startWp] };
    inkPathsPerStep.get(stepId).push(currentInkPath);

    if (ev.button === 0 && (activeTool === "pen" || activeTool === "highlighter")) {
      const holdHit = findObjectAtWorldPoint(step, startWp, currentInkPath);
      if (holdHit) {
        const startedPath = currentInkPath;
        longPressStartScreen = { x: sp.x, y: sp.y };
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          if (!isDrawingInk || currentIndex < 0 || !steps[currentIndex] || steps[currentIndex].id !== stepId) return;
          const curArr = inkPathsPerStep.get(stepId) || [];
          const pIdx = curArr.indexOf(startedPath);
          if (pIdx >= 0) curArr.splice(pIdx, 1);
          const uStack = undoHistoryPerStep.get(stepId);
          if (uStack && uStack.length > 0) uStack.pop();
          isDrawingInk = false;
          currentInkPath = null;
          clearSelection();
          if (holdHit.inkIdx >= 0) {
            const targetIdx = pIdx >= 0 && holdHit.inkIdx > pIdx ? holdHit.inkIdx - 1 : holdHit.inkIdx;
            if (curArr[targetIdx]) {
              selectedInkIndices.add(targetIdx);
              if (curArr[targetIdx].groupId) selectGroupMembers(step, curArr[targetIdx].groupId);
            }
          } else if (holdHit.elemIdx >= 0) {
            selectedElemIndices.add(holdHit.elemIdx);
            const gid = getElemGroupId(step.elements[holdHit.elemIdx]);
            if (gid) selectGroupMembers(step, gid);
          }
          if (selectedInkIndices.size + selectedElemIndices.size > 0) {
            pushUndoSnapshot(step);
            isLongPressGrab = true;
            isDraggingSelection = true;
            selectionDragLastWorld = startWp;
            inkCanvas.classList.add("panning");
            if (captionEl) captionEl.textContent = "Grabbed! Drag to move, release to continue.";
            redrawInk();
          }
        }, 380);
      }
    }
  });

  inkCanvas.addEventListener("dblclick", (ev) => {
    if (isLocked) return;
    ev.preventDefault();
    ev.stopPropagation();
    const sp = getScreenPos(ev);
    if (currentIndex >= 0 && steps[currentIndex]) {
      if (smartOcrTimer) { clearTimeout(smartOcrTimer); smartOcrTimer = null; }
      const wp = screenToWorld(sp.x, sp.y);
      const arr = inkPathsPerStep.get(steps[currentIndex].id) || [];
      const now = Date.now();
      let cleaned = false;
      for (let i = arr.length - 1; i >= Math.max(0, arr.length - 3); i--) {
        const p = arr[i];
        const b = getInkPathBounds(p);
        if (p && p.tool === "pen" && (!p.createdAt || now - p.createdAt < 700) && b &&
            (b.maxX - b.minX) < 6 && (b.maxY - b.minY) < 6 &&
            Math.hypot((b.minX + b.maxX) / 2 - wp.x, (b.minY + b.maxY) / 2 - wp.y) < 18) {
          arr.splice(i, 1);
          cleaned = true;
        }
      }
      if (cleaned) redrawInk();
    }
    openBoardTextInput(sp);
  });

  inkCanvas.addEventListener("pointermove", (ev) => {
    const sp = getScreenPos(ev);
    if (shapeDraft) {
      const wp = screenToWorld(sp.x, sp.y);
      shapeDraft.x2 = wp.x;
      shapeDraft.y2 = wp.y;
      redrawInk();
      return;
    }
    if ((activeTool === "select" || isLongPressGrab) && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      if (isDraggingSelection && selectionDragLastWorld) {
        const dx = wp.x - selectionDragLastWorld.x;
        const dy = wp.y - selectionDragLastWorld.y;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
          shiftSelectionBy(steps[currentIndex], dx, dy);
          selectionDragLastWorld = wp;
          drawFrame();
          redrawInk();
        }
        return;
      }
      if (marqueeRect) {
        marqueeRect.x2 = wp.x;
        marqueeRect.y2 = wp.y;
        redrawInk();
        return;
      }
    }
    if (longPressTimer && longPressStartScreen && Math.hypot(sp.x - longPressStartScreen.x, sp.y - longPressStartScreen.y) > 6) {
      clearLongPressTimer();
    }
    if (isErasing && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      if (eraseAtWorldPoint(steps[currentIndex], wp.x, wp.y)) eraseDirty = true;
      return;
    }
    if ((draggingInkIdx >= 0 || draggingElemIdx >= 0) && dragLastWorld && currentIndex >= 0 && steps[currentIndex]) {
      const wp = screenToWorld(sp.x, sp.y);
      const dx = wp.x - dragLastWorld.x;
      const dy = wp.y - dragLastWorld.y;
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
        const step = steps[currentIndex];
        if (draggingInkIdx >= 0) {
          const inkArr = inkPathsPerStep.get(step.id) || [];
          const p = inkArr[draggingInkIdx];
          if (p) {
            if (p.tool === "highlight_shape") {
              if (p.kind === "circle" || p.kind === "ellipse" || p.kind === "diamond") { p.cx += dx; p.cy += dy; }
              else { p.x += dx; p.y += dy; }
            } else if (Array.isArray(p.points)) {
              for (const pt of p.points) { pt.x += dx; pt.y += dy; }
            }
          }
        }
        if (draggingElemIdx >= 0 && Array.isArray(step.elements) && step.elements[draggingElemIdx]) {
          const { fitScale } = getCanvasFitMetrics(step);
          const oldRaw = step.elements[draggingElemIdx];
          const nextRaw = shiftElementSpec(oldRaw, dx / fitScale, dy / fitScale);
          step.elements[draggingElemIdx] = nextRaw;
          if (Array.isArray(step.userElements)) {
            const ui = step.userElements.indexOf(oldRaw);
            if (ui >= 0) step.userElements[ui] = nextRaw;
          }
        }
        dragLastWorld = wp;
        drawFrame();
        redrawInk();
      }
      return;
    }
    if (isPanning && panLastScreen) {
      userMovedCamera = true;
      camPanX += sp.x - panLastScreen.x;
      camPanY += sp.y - panLastScreen.y;
      panLastScreen = sp;
      updateGridBackground();
      drawFrame();
      redrawInk();
      return;
    }
    if (!isDrawingInk || !currentInkPath) return;
    currentInkPath.points.push(screenToWorld(sp.x, sp.y));
    redrawInk();
  });

  inkCanvas.addEventListener("pointerup", () => {
    clearLongPressTimer();
    if (isLongPressGrab && currentIndex >= 0 && steps[currentIndex]) {
      isLongPressGrab = false;
      isDraggingSelection = false;
      selectionDragLastWorld = null;
      inkCanvas.classList.remove("panning");
      syncCurrentStep(steps[currentIndex]);
      if (captionEl) captionEl.textContent = "Moved! Keep drawing or long-press any item to move again.";
      redrawInk();
      return;
    }
    if (shapeDraft && currentIndex >= 0 && steps[currentIndex]) {
      const d = shapeDraft;
      shapeDraft = null;
      const step = steps[currentIndex];
      pushUndoSnapshot(step);
      if (!Array.isArray(step.elements)) step.elements = [];
      if (!Array.isArray(step.userElements)) step.userElements = [];
      const { ox, oy, fitScale } = getCanvasFitMetrics(step);
      const mx = (v) => Math.round((v - ox) / fitScale);
      const my = (v) => Math.round((v - oy) / fitScale);
      const ms = (v) => Math.max(12, Math.round(v / fitScale));
      let x1 = d.x1, y1 = d.y1, x2 = d.x2, y2 = d.y2;
      if (Math.hypot(x2 - x1, y2 - y1) < 10) {
        if (d.kind === "circle" || d.kind === "ellipse" || d.kind === "diamond" || d.kind === "triangle" || d.kind === "rect") {
          x1 -= 55; y1 -= 35; x2 += 55; y2 += 35;
        } else {
          x2 += 120;
        }
      }
      const rx = Math.min(x1, x2), ry = Math.min(y1, y2);
      const rw = Math.max(24, Math.abs(x2 - x1)), rh = Math.max(20, Math.abs(y2 - y1));
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
      const col = d.color || penColor || "#fbbf24";
      let newElem = "";
      if (d.kind === "circle") newElem = `circle ${mx(cx)},${my(cy)},${ms(Math.max(rw, rh) / 2)}||${col}`;
      else if (d.kind === "ellipse") newElem = `ellipse ${mx(cx)},${my(cy)},${ms(rw / 2)},${ms(rh / 2)}||${col}`;
      else if (d.kind === "triangle") newElem = `poly ${mx(cx)},${my(ry)};${mx(rx + rw)},${my(ry + rh)};${mx(rx)},${my(ry + rh)}||${col}`;
      else if (d.kind === "diamond") newElem = `diamond ${mx(cx)},${my(cy)},${ms(rw)},${ms(rh)}||${col}`;
      else if (d.kind === "arrow") newElem = `arrow ${mx(x1)},${my(y1)},${mx(x2)},${my(y2)}||${col}`;
      else if (d.kind === "line") newElem = `line ${mx(x1)},${my(y1)},${mx(x2)},${my(y2)}|${col}`;
      else newElem = `rect ${mx(rx)},${my(ry)},${ms(rw)},${ms(rh)}||${col}`;
      step.elements.push(newElem);
      step.userElements.push(newElem);
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
      return;
    }
    if (activeTool === "select" && currentIndex >= 0 && steps[currentIndex]) {
      const step = steps[currentIndex];
      if (isDraggingSelection) {
        isDraggingSelection = false;
        selectionDragLastWorld = null;
        syncCurrentStep(step);
        return;
      }
      if (marqueeRect) {
        const rx1 = Math.min(marqueeRect.x1, marqueeRect.x2);
        const ry1 = Math.min(marqueeRect.y1, marqueeRect.y2);
        const rx2 = Math.max(marqueeRect.x1, marqueeRect.x2);
        const ry2 = Math.max(marqueeRect.y1, marqueeRect.y2);
        marqueeRect = null;
        const inkArr = inkPathsPerStep.get(step.id) || [];
        inkArr.forEach((p, idx) => {
          const b = getInkPathBounds(p);
          if (b && b.maxX >= rx1 && b.minX <= rx2 && b.maxY >= ry1 && b.minY <= ry2) {
            selectedInkIndices.add(idx);
            if (p.groupId) selectGroupMembers(step, p.groupId);
          }
        });
        const boxes = getSceneElementBoxes(step);
        for (const b of boxes) {
          if (typeof b.elemIdx === "number" && b.maxX >= rx1 && b.minX <= rx2 && b.maxY >= ry1 && b.minY <= ry2) {
            selectedElemIndices.add(b.elemIdx);
            const gid = getElemGroupId(step.elements[b.elemIdx]);
            if (gid) selectGroupMembers(step, gid);
          }
        }
        redrawInk();
        return;
      }
    }
    if (isErasing) {
      isErasing = false;
      if (eraseDirty && currentIndex >= 0 && steps[currentIndex]) syncCurrentStep(steps[currentIndex]);
      eraseDirty = false;
      return;
    }
    if (draggingInkIdx >= 0 || draggingElemIdx >= 0) {
      draggingInkIdx = -1;
      draggingElemIdx = -1;
      dragLastWorld = null;
      if (currentIndex >= 0 && steps[currentIndex]) syncCurrentStep(steps[currentIndex]);
      return;
    }
    if (isPanning) {
      isPanning = false;
      panLastScreen = null;
      inkCanvas.classList.remove("panning");
      return;
    }
    if (isDrawingInk && currentInkPath && currentInkPath.tool === "highlighter" && currentIndex >= 0 && steps[currentIndex]) {
      // Keep the user's exact translucent highlighter brush stroke instead of wrapping the entire block in a big rectangle!
      const step = steps[currentIndex];
      redrawInk();
      syncHighlightsToServer(step);
    }
    if (isDrawingInk && currentInkPath && currentInkPath.tool === "pen" && currentIndex >= 0 && steps[currentIndex]) {
      const isWritingCtx = hasRecentNearbyPenInk(steps[currentIndex], currentInkPath, currentInkPath.points);
      const snapped = smartInkEnabled ? recognizeRoughShape(currentInkPath.points, isWritingCtx) : null;
      if (!snapped) {
        syncHighlightsToServer(steps[currentIndex]);
        scheduleSmartInkOcr(steps[currentIndex]);
      } else {
        const step = steps[currentIndex];
        const arr = inkPathsPerStep.get(step.id) || [];
        if (arr[arr.length - 1] === currentInkPath) arr.pop();
        if (!Array.isArray(step.elements)) step.elements = [];
        const { ox, oy, fitScale } = getCanvasFitMetrics(step);
        const mx = (v) => Math.round((v - ox) / fitScale);
        const my = (v) => Math.round((v - oy) / fitScale);
        const ms = (v) => Math.round(v / fitScale);
        const col = currentInkPath.color || "#fbbf24";
        let newElem = "";
        if (snapped.tool === "auto_circle") {
          newElem = `circle ${mx(snapped.cx)},${my(snapped.cy)},${ms(snapped.r)}||${col}`;
        } else if (snapped.tool === "auto_ellipse") {
          newElem = `ellipse ${mx(snapped.cx)},${my(snapped.cy)},${ms(snapped.rx)},${ms(snapped.ry)}||${col}`;
        } else if (snapped.tool === "auto_rect") {
          newElem = `rect ${mx(snapped.x)},${my(snapped.y)},${ms(snapped.w)},${ms(snapped.h)}||${col}`;
        } else if (snapped.tool === "auto_diamond") {
          newElem = `diamond ${mx(snapped.cx)},${my(snapped.cy)},${ms(snapped.w)},${ms(snapped.h)}||${col}`;
        } else if (snapped.tool === "auto_line") {
          newElem = `line ${mx(snapped.x1)},${my(snapped.y1)},${mx(snapped.x2)},${my(snapped.y2)}|${col}`;
        } else if (snapped.tool === "auto_arrow") {
          newElem = `arrow ${mx(snapped.x1)},${my(snapped.y1)},${mx(snapped.x2)},${my(snapped.y2)}||${col}`;
        } else if (snapped.tool === "auto_curve") {
          newElem = `curve ${mx(snapped.x1)},${my(snapped.y1)},${mx(snapped.cx)},${my(snapped.cy)},${mx(snapped.x2)},${my(snapped.y2)}||${col}`;
        } else if (snapped.tool === "auto_poly" && Array.isArray(snapped.points)) {
          const polyStr = snapped.points.map((pt) => `${mx(pt.x)},${my(pt.y)}`).join(";");
          newElem = `poly ${polyStr}||${col}`;
        }
        if (newElem) {
          step.elements.push(newElem);
          if (!Array.isArray(step.userElements)) step.userElements = [];
          step.userElements.push(newElem);
        }
        syncCurrentStep(step);
        drawFrame();
        redrawInk();
      }
    }
    isDrawingInk = false;
    currentInkPath = null;
  });

  inkCanvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

  btnLockMode.addEventListener("click", () => {
    isLocked = !isLocked;
    try {
      if (window.localStorage) window.localStorage.setItem("meera_board_locked", String(isLocked));
    } catch (e) {}
    updateLockUI();
  });

  if (btnSelect) btnSelect.addEventListener("click", () => selectActiveTool("select", btnSelect));
  if (btnGroup) btnGroup.addEventListener("click", groupCurrentSelection);
  if (btnUngroup) btnUngroup.addEventListener("click", ungroupCurrentSelection);
  if (btnSmartInk) {
    btnSmartInk.addEventListener("click", () => {
      smartInkEnabled = !smartInkEnabled;
      btnSmartInk.classList.toggle("active", smartInkEnabled);
      if (!smartInkEnabled) hideSmartInkChip();
    });
  }
  if (btnSmartDismiss) btnSmartDismiss.addEventListener("click", hideSmartInkChip);
  if (btnSmartApply) {
    btnSmartApply.addEventListener("click", () => {
      if (!pendingSmartCandidate || currentIndex < 0 || !steps[currentIndex]) return;
      const step = steps[currentIndex];
      if (step.id !== pendingSmartCandidate.stepId) return;
      pushUndoSnapshot(step);
      const arr = inkPathsPerStep.get(step.id) || [];
      for (const idx of [...pendingSmartCandidate.penIndices].sort((a, b) => b - a)) {
        arr.splice(idx, 1);
      }
      const { ox, oy, fitScale } = getCanvasFitMetrics(step);
      const mx = (v) => Math.round((v - ox) / fitScale);
      const my = (v) => Math.round((v - oy) / fitScale);
      const ms = (v) => Math.max(10, Math.round(v / fitScale));
      const wx = mx(pendingSmartCandidate.minX);
      const wy = my(pendingSmartCandidate.minY);
      const col = pendingSmartCandidate.kind === "shape" ? (penColor || "#fbbf24") : (textColor || "#f8fafc");
      if (!Array.isArray(step.elements)) step.elements = [];
      let newElem = "";
      if (pendingSmartCandidate.kind === "shape") {
        const sk = pendingSmartCandidate.shape;
        const bw = Math.max(24, pendingSmartCandidate.maxX - pendingSmartCandidate.minX);
        const bh = Math.max(24, pendingSmartCandidate.maxY - pendingSmartCandidate.minY);
        const cx = mx((pendingSmartCandidate.minX + pendingSmartCandidate.maxX) / 2);
        const cy = my((pendingSmartCandidate.minY + pendingSmartCandidate.maxY) / 2);
        if (sk === "circle") newElem = `circle ${cx},${cy},${ms(Math.max(bw, bh) / 2)}||${col}`;
        else if (sk === "ellipse" || sk === "oval") newElem = `ellipse ${cx},${cy},${ms(bw / 2)},${ms(bh / 2)}||${col}`;
        else if (sk === "diamond") newElem = `diamond ${cx},${cy},${ms(bw)},${ms(bh)}||${col}`;
        else if (sk === "triangle") newElem = `poly ${cx},${wy};${mx(pendingSmartCandidate.maxX)},${my(pendingSmartCandidate.maxY)};${wx},${my(pendingSmartCandidate.maxY)}||${col}`;
        else if (sk === "arrow") newElem = `arrow ${wx},${cy},${mx(pendingSmartCandidate.maxX)},${cy}||${col}`;
        else if (sk === "line") newElem = `line ${wx},${my(pendingSmartCandidate.maxY)},${mx(pendingSmartCandidate.maxX)},${wy}|${col}`;
        else newElem = `rect ${wx},${wy},${ms(bw)},${ms(bh)}||${col}`;
      } else {
        newElem = `text ${wx},${wy}|${pendingSmartCandidate.text}|${Math.max(16, notesFontPx)}|${col}|${userTextFontStyle}`;
      }
      step.elements.push(newElem);
      if (!Array.isArray(step.userElements)) step.userElements = [];
      step.userElements.push(newElem);
      hideSmartInkChip();
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
    });
  }
  window.addEventListener("keydown", (ev) => {
    if (ev.target && (ev.target.tagName === "TEXTAREA" || ev.target.tagName === "INPUT" || ev.target.tagName === "SELECT")) return;
    const mod = ev.ctrlKey || ev.metaKey;
    const key = ev.key.toLowerCase();
    if (mod && key === "g") {
      ev.preventDefault();
      if (ev.shiftKey) ungroupCurrentSelection(); else groupCurrentSelection();
    } else if (mod && key === "c") {
      if (selectedInkIndices.size + selectedElemIndices.size > 0) {
        ev.preventDefault();
        copyCurrentSelection();
      }
    } else if (mod && key === "v") {
      if (boardClipboard) {
        ev.preventDefault();
        pasteClipboardItems();
      }
    } else if (mod && key === "d") {
      if (selectedInkIndices.size + selectedElemIndices.size > 0) {
        ev.preventDefault();
        copyCurrentSelection();
        pasteClipboardItems();
      }
    } else if ((ev.key === "Delete" || ev.key === "Backspace") && (activeTool === "select" || selectedInkIndices.size + selectedElemIndices.size > 0) && currentIndex >= 0 && steps[currentIndex]) {
      const step = steps[currentIndex];
      if (selectedInkIndices.size + selectedElemIndices.size === 0) return;
      ev.preventDefault();
      pushUndoSnapshot(step);
      const arr = inkPathsPerStep.get(step.id) || [];
      for (const idx of [...selectedInkIndices].sort((a, b) => b - a)) arr.splice(idx, 1);
      if (Array.isArray(step.elements)) {
        for (const idx of [...selectedElemIndices].sort((a, b) => b - a)) step.elements.splice(idx, 1);
      }
      clearSelection();
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
    }
  });

  function applyPickedColor(col) {
    if (!col) return;
    if (activeTextEditor) {
      textColor = col;
      activeTextEditor.style.color = col;
      activeTextEditor.dataset.pickedColor = col;
      syncColorUI();
      return;
    }
    if (activeTool === "select" && selectedInkIndices.size + selectedElemIndices.size > 0) {
      recolorCurrentSelection(col);
      penColor = col;
      syncColorUI();
      return;
    }
    if (activeTool === "highlighter") {
      markColor = col;
    } else if (activeTool === "text") {
      textColor = col;
    } else if (activeTool === "fill") {
      fillColor = col;
      if (selectedElemIndices.size > 0) fillSelectedShapes(col);
    } else {
      penColor = col;
      if (activeTool !== "pen" && activeTool !== "shape") selectActiveTool("pen", btnPen);
    }
    syncColorUI();
  }

  if (btnPen) {
    btnPen.addEventListener("click", () => selectActiveTool("pen", btnPen));
  }

  document.querySelectorAll(".pen-btn").forEach((btn) => {
    btn.addEventListener("mousedown", (ev) => {
      if (activeTextEditor) ev.preventDefault();
    });
    btn.addEventListener("click", () => applyPickedColor(btn.dataset.color || "#fbbf24"));
  });

  if (customColorPicker) {
    customColorPicker.addEventListener("input", () => applyPickedColor(customColorPicker.value));
    customColorPicker.addEventListener("change", () => applyPickedColor(customColorPicker.value));
  }
  syncColorUI();

  if (btnHighlighter) {
    btnHighlighter.addEventListener("click", () => selectActiveTool("highlighter", btnHighlighter));
  }

  if (btnTextTool) {
    btnTextTool.addEventListener("click", () => selectActiveTool("text", btnTextTool));
  }

  if (btnShapeTool) {
    btnShapeTool.addEventListener("click", () => {
      if (shapeKindSelect && shapeKindSelect.value) activeShapeKind = shapeKindSelect.value;
      selectActiveTool("shape", btnShapeTool);
    });
  }

  if (shapeKindSelect) {
    shapeKindSelect.addEventListener("change", () => {
      activeShapeKind = shapeKindSelect.value || "rect";
      selectActiveTool("shape", btnShapeTool);
    });
  }

  if (btnFillTool) {
    btnFillTool.addEventListener("click", () => {
      const filledCount = selectedElemIndices.size > 0 ? fillSelectedShapes(fillColor) : 0;
      selectActiveTool("fill", btnFillTool);
      if (filledCount > 0 && captionEl) {
        captionEl.textContent = `Filled ${filledCount} shape(s). Click any other shape to fill it too.`;
      }
    });
  }

  if (btnCopy) btnCopy.addEventListener("click", copyCurrentSelection);
  if (btnPaste) btnPaste.addEventListener("click", pasteClipboardItems);

  if (btnEditSlide && editModal && editModalText) {
    btnEditSlide.addEventListener("click", () => {
      if (currentIndex < 0 || !steps[currentIndex]) return;
      const elems = Array.isArray(steps[currentIndex].elements) ? steps[currentIndex].elements : [];
      const textLines = [];
      for (const raw of elems) {
        const spc = parsePrimitiveSpec(raw);
        const k = String(spc.type || spc.kind || "").toLowerCase();
        if (k === "text" || k === "label") {
          textLines.push(String(spc.text ?? spc.content ?? spc.p1 ?? ""));
        }
      }
      editModalText.value = textLines.join("\n");
      editModal.style.display = "flex";
      setTimeout(() => { try { editModalText.focus(); } catch {} }, 0);
    });
    if (btnEditCancel) {
      btnEditCancel.addEventListener("click", () => { editModal.style.display = "none"; });
    }
    if (btnEditSave) {
      btnEditSave.addEventListener("click", () => {
        if (currentIndex < 0 || !steps[currentIndex]) return;
        const step = steps[currentIndex];
        const existingElems = Array.isArray(step.elements) ? step.elements : [];
        const defaultSz = Math.max(16, notesFontPx);
        const nonText = [];
        const oldTextMeta = [];
        let nextFallbackY = 60;
        for (const raw of existingElems) {
          const spc = parsePrimitiveSpec(raw);
          const k = String(spc.type || spc.kind || "").toLowerCase();
          if (k === "text" || k === "label") {
            const nums = Array.isArray(spc.nums) ? spc.nums : [];
            const x = Math.round(spc.x ?? nums[0] ?? 60);
            const yPos = Math.round(spc.y ?? nums[1] ?? nextFallbackY);
            const parsedSz = parseFloat(String(spc.size ?? spc.p2 ?? ""));
            const sz = Math.round(Number.isFinite(parsedSz) && parsedSz > 0 ? parsedSz : defaultSz);
            const col = String(spc.color ?? (Number.isFinite(parsedSz) ? spc.p3 : spc.p2) ?? "#f8fafc").trim() || "#f8fafc";
            const fontTag = String(spc.fontStyle || spc.p4 || "").trim();
            oldTextMeta.push({ raw, x, y: yPos, sz, col, fontTag });
            nextFallbackY = Math.max(nextFallbackY, yPos + Math.round(sz * 2.1));
          } else {
            nonText.push(raw);
          }
        }
        const newLines = editModalText.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        let appendY = nextFallbackY;
        const newTextElems = newLines.map((ln, idx) => {
          if (idx < oldTextMeta.length) {
            const m = oldTextMeta[idx];
            return m.fontTag
              ? `text ${m.x},${m.y}|${ln}|${m.sz}|${m.col}|${m.fontTag}`
              : `text ${m.x},${m.y}|${ln}|${m.sz}|${m.col}`;
          }
          const item = `text 60,${appendY}|${ln}|${defaultSz}|${textColor || "#f8fafc"}`;
          appendY += Math.round(defaultSz * 2.1);
          return item;
        });
        pushUndoSnapshot(step);
        if (Array.isArray(step.userElements)) {
          const matchedIdx = new Set();
          step.userElements = step.userElements.reduce((acc, uRaw) => {
            const uSpc = parsePrimitiveSpec(uRaw);
            const uk = String(uSpc.type || uSpc.kind || "").toLowerCase();
            if (uk !== "text" && uk !== "label") {
              acc.push(uRaw);
              return acc;
            }
            const mi = oldTextMeta.findIndex((m, idx) => !matchedIdx.has(idx) && m.raw === uRaw);
            if (mi >= 0) {
              matchedIdx.add(mi);
              if (mi < newTextElems.length) acc.push(newTextElems[mi]);
            }
            return acc;
          }, []);
        }
        step.elements = [...nonText, ...newTextElems];
        syncCurrentStep(step);
        editModal.style.display = "none";
        drawFrame();
        redrawInk();
      });
    }
  }

  if (btnMove) {
    btnMove.addEventListener("click", () => selectActiveTool("move", btnMove));
  }

  if (btnUserFont) {
    btnUserFont.addEventListener("click", () => {
      userTextFontStyle = userTextFontStyle === "handwritten" ? "serif" : "handwritten";
      btnUserFont.textContent = userTextFontStyle === "handwritten" ? "Font: ✍ Hand" : "Font: 𝐓 Times";
    });
  }

  if (btnNewSlide) {
    btnNewSlide.addEventListener("click", () => {
      const newStep = {
        id: `step_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        action: "draw",
        title: `Slide ${steps.length + 1}`,
        diagram_type: "scene",
        font_style: userTextFontStyle,
        elements: [],
        nodes: [],
        notes: [],
        caption: ""
      };
      steps.push(newStep);
      if (steps.length > 40) steps.shift();
      currentIndex = steps.length - 1;
      updateHeaderAndFooter();
      drawFrame();
      redrawInk();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "board_new_step", step: newStep }));
      }
    });
  }

  btnEraser.addEventListener("click", () => selectActiveTool("eraser", btnEraser));

  if (btnPan) {
    btnPan.addEventListener("click", () => selectActiveTool("pan", btnPan));
  }

  function isTypingInField() {
    const ae = document.activeElement;
    return !!(ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA"));
  }

  window.addEventListener("keydown", (ev) => {
    if (ev.code === "Space" && !isTypingInField()) {
      isSpacePressed = true;
      inkCanvas.classList.add("pan-mode");
    }
  });
  window.addEventListener("keyup", (ev) => {
    if (ev.code === "Space") {
      isSpacePressed = false;
      if (activeTool !== "pan") inkCanvas.classList.remove("pan-mode");
    }
  });

  function undoLastInk() {
    if (currentIndex < 0 || !steps[currentIndex]) return;
    const step = steps[currentIndex];
    const stack = undoHistoryPerStep.get(step.id);
    if (stack && stack.length > 0) {
      const prevSnap = stack.pop();
      step.elements = prevSnap.elements;
      if (Array.isArray(prevSnap.userElements)) step.userElements = prevSnap.userElements;
      inkPathsPerStep.set(step.id, prevSnap.ink);
      syncCurrentStep(step);
      drawFrame();
      redrawInk();
      return;
    }
    const arr = inkPathsPerStep.get(step.id);
    if (arr && arr.length > 0) {
      arr.pop();
      redrawInk();
    }
  }
  if (btnUndoInk) btnUndoInk.addEventListener("click", undoLastInk);
  window.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && !isTypingInField()) {
      ev.preventDefault();
      undoLastInk();
    }
  });

  btnClearInk.addEventListener("click", () => {
    if (currentIndex < 0 || !steps[currentIndex]) return;
    const step = steps[currentIndex];
    pushUndoSnapshot(step);
    inkPathsPerStep.delete(step.id);
    if (Array.isArray(step.elements)) {
      if (String(step.id || "").startsWith("free_")) {
        step.elements = [];
      } else if (Array.isArray(step.userElements) && step.userElements.length > 0) {
        for (const uRaw of step.userElements) {
          const idx = step.elements.indexOf(uRaw);
          if (idx >= 0) step.elements.splice(idx, 1);
        }
      }
    }
    step.userElements = [];
    syncCurrentStep(step);
    drawFrame();
    redrawInk();
  });

  btnClearAll.addEventListener("click", () => {
    applyBoardPacket({ action: "clear" });
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "board_clear_all" }));
    }
  });

  if (btnDelSlide) {
    btnDelSlide.addEventListener("click", () => {
      if (currentIndex < 0 || !steps[currentIndex]) return;
      const targetId = steps[currentIndex].id;
      inkPathsPerStep.delete(targetId);
      steps.splice(currentIndex, 1);
      if (currentIndex >= steps.length) currentIndex = steps.length - 1;
      notesScrollY = 0;
      notesMaxScroll = 0;
      updateHeaderAndFooter();
      drawFrame();
      redrawInk();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "board_delete_step", stepId: targetId }));
      }
    });
  }

  btnPrev.addEventListener("click", () => {
    if (currentIndex > 0) {
      currentIndex--;
      notesScrollY = 0;
      notesMaxScroll = 0;
      updateHeaderAndFooter();
      drawFrame();
      redrawInk();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "board_nav", index: currentIndex }));
      }
    }
  });

  btnNext.addEventListener("click", () => {
    if (currentIndex < steps.length - 1) {
      currentIndex++;
      notesScrollY = 0;
      notesMaxScroll = 0;
      updateHeaderAndFooter();
      drawFrame();
      redrawInk();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "board_nav", index: currentIndex }));
      }
    }
  });

  inkCanvas.addEventListener("wheel", (ev) => {
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      const sp = getScreenPos(ev);
      const factor = Math.abs(ev.deltaY || 0) >= 40
        ? ((ev.deltaY || 0) < 0 ? 1.12 : 1 / 1.12)
        : Math.exp(-(ev.deltaY || 0) * 0.01);
      zoomAtPoint(factor, sp.x, sp.y);
      return;
    }
    if (notesMaxScroll > 0) {
      ev.preventDefault();
      notesScrollY = Math.max(0, Math.min(notesMaxScroll, notesScrollY + Math.sign(ev.deltaY || 0) * 44));
      drawFrame();
      return;
    }
    ev.preventDefault();
    userMovedCamera = true;
    if (ev.shiftKey && Math.abs(ev.deltaX || 0) < 2) {
      camPanX -= (ev.deltaY || 0) * 0.85;
    } else {
      camPanX -= (ev.deltaX || 0) * 0.85;
      camPanY -= (ev.deltaY || 0) * 0.85;
    }
    updateGridBackground();
    drawFrame();
    redrawInk();
  }, { passive: false });

  function getCanvasCenterScreen() {
    const r = inkCanvas.getBoundingClientRect();
    return { x: (r.width || 880) / 2, y: (r.height || 520) / 2 };
  }
  if (btnZoomIn) btnZoomIn.addEventListener("click", () => {
    const c = getCanvasCenterScreen();
    zoomAtPoint(1.18, c.x, c.y);
  });
  if (btnZoomOut) btnZoomOut.addEventListener("click", () => {
    const c = getCanvasCenterScreen();
    zoomAtPoint(1 / 1.18, c.x, c.y);
  });
  if (btnZoomFit) btnZoomFit.addEventListener("click", () => fitCameraToContent(true));
  if (zoomLabelEl) zoomLabelEl.addEventListener("click", () => resetCamera(false));

  function adjustBoardFont(delta) {
    notesFontPx = Math.max(13, Math.min(24, notesFontPx + delta));
    try { if (window.localStorage) window.localStorage.setItem("meera_board_font_px", String(notesFontPx)); } catch {}
    const sidePx = `${Math.max(11, Math.min(22, notesFontPx - 3))}px`;
    codeBody.style.fontSize = sidePx;
    const notesSec = codePane.querySelector("#board-notes-section");
    if (notesSec) notesSec.style.fontSize = sidePx;
    drawFrame();
  }
  if (btnFontDown) btnFontDown.addEventListener("click", () => adjustBoardFont(-2));
  if (btnFontUp) btnFontUp.addEventListener("click", () => adjustBoardFont(2));

  if (btnExportPng) {
    btnExportPng.addEventListener("click", () => {
      const comp = document.createElement("canvas");
      comp.width = diagramCanvas.width;
      comp.height = diagramCanvas.height;
      const cctx = comp.getContext("2d");
      cctx.fillStyle = palette().bg;
      cctx.fillRect(0, 0, comp.width, comp.height);
      cctx.drawImage(diagramCanvas, 0, 0);
      cctx.drawImage(inkCanvas, 0, 0);
      const rawTitle = (currentIndex >= 0 && steps[currentIndex] && steps[currentIndex].title) || "study-board";
      const safeName = String(rawTitle).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "study-board";
      const link = document.createElement("a");
      link.download = `${safeName}.png`;
      link.href = comp.toDataURL("image/png");
      document.body.appendChild(link);
      link.click();
      link.remove();
    });
  }

  btnTheme.addEventListener("click", () => {
    const next = document.body.dataset.boardTheme === "paper" ? "chalk" : "paper";
    document.body.dataset.boardTheme = next;
    btnTheme.textContent = next === "paper" ? "🌙 Chalk" : "☀ Paper";
    if (next === "paper") {
      if (textColor.toLowerCase() === "#f8fafc") textColor = "#0f172a";
      if (penColor.toLowerCase() === "#f8fafc") penColor = "#0f172a";
    } else {
      if (textColor.toLowerCase() === "#0f172a") textColor = "#f8fafc";
      if (penColor.toLowerCase() === "#0f172a") penColor = "#f8fafc";
    }
    syncColorUI();
    drawFrame();
    redrawInk();
  });

  function getSceneElementBoxes(step) {
    if (!step) return [];
    const layout = getCanvasFitMetrics(step);
    const { worldW, fitScale, ox, oy, firstShapeIdx, diagramShiftY } = layout;
    const tx = (x) => ox + (Number(x) || 0) * fitScale;
    const ty = (y, idx = -1) => oy + ((Number(y) || 0) + (firstShapeIdx >= 0 && idx >= firstShapeIdx ? diagramShiftY : 0)) * fitScale;
    const fontScale = notesFontPx / 17;
    const out = [];
    const elems = Array.isArray(step.elements) ? step.elements : [];
    const placedTextBoxes = [];
    for (let elemIdx = 0; elemIdx < elems.length; elemIdx++) {
      const raw = elems[elemIdx];
      const spec = parsePrimitiveSpec(raw);
      const kind = String(spec.type || spec.kind || "").toLowerCase();
      const nums = spec.nums || [];
      if (kind === "text" || kind === "label") {
        const rawX = Number(spec.x ?? nums[0] ?? 100);
        const rawY = Number(spec.y ?? nums[1] ?? 100);
        const x = tx(rawX);
        let y = ty(rawY, elemIdx);
        const content = String(spec.text ?? spec.content ?? spec.p1 ?? "").replace(/\\n/g, "\n");
        const rawSz = parseFloat(String(spec.size ?? spec.p2 ?? ""));
        const sz = Math.max(12, Math.round((Number.isFinite(rawSz) && rawSz > 0 ? rawSz : 16) * fitScale * fontScale));
        const isUserPlaced = Array.isArray(step.userElements) && step.userElements.includes(raw);
        const isProse = !isUserPlaced && (firstShapeIdx < 0 || elemIdx < firstShapeIdx);
        const maxW = (layout.leftColMaxW && isProse && rawX <= 140 && rawY > 68)
          ? Math.max(220 * fitScale, (layout.leftColMaxW - rawX) * fitScale)
          : Math.max(220 * fitScale, (isUserPlaced ? layout.W - x - 24 : (ox + worldW * fitScale) - x - 24 * fitScale));
        const elemFont = spec.fontStyle || spec.p4 ? boardFontFamily({ font_style: spec.fontStyle || spec.p4 }) : activeBoardFont;
        ctx.save();
        ctx.font = `600 ${sz}px ${elemFont}`;
        const wrapped = wrapLines(ctx, content, maxW);
        const estW = Math.max(80, ...wrapped.map((ln) => measureTextWidth(ctx, ln)));
        ctx.restore();
        const estLines = Math.max(1, wrapped.length);
        const w = Math.min(estW, maxW);
        const h = estLines * Math.round(sz * 1.45);
        if (!isUserPlaced) {
          let maxCollY = -Infinity;
          for (const pt of placedTextBoxes) {
            if (x <= pt.rightX + 12 && x + w >= pt.x - 12 && y < pt.bottomY + 8 && y + h > pt.y - 4 && pt.bottomY > maxCollY) {
              maxCollY = pt.bottomY;
            }
          }
          if (Number.isFinite(maxCollY)) y = maxCollY + 10 * fitScale;
          placedTextBoxes.push({ x, y, rightX: x + w, bottomY: y + estLines * Math.round(sz * 1.35) });
        }
        out.push({ elemIdx, tool: "highlight_shape", kind: "rect", x: x - 8, y: y - 6, w: w + 16, h: h + 12, minX: x - 8, minY: y - 6, maxX: x + w + 8, maxY: y + h + 6, label: content });
      } else if (kind === "rect" || kind === "box") {
        const x = tx(spec.x ?? nums[0] ?? 100);
        const y = ty(spec.y ?? nums[1] ?? 100, elemIdx);
        const w = (spec.w ?? nums[2] ?? 140) * fitScale;
        const h = (spec.h ?? nums[3] ?? 60) * fitScale;
        out.push({ elemIdx, tool: "highlight_shape", kind: "rect", x: x - 4, y: y - 4, w: w + 8, h: h + 8, minX: x, minY: y, maxX: x + w, maxY: y + h, label: String(spec.label ?? spec.p1 ?? "box") });
      } else if (kind === "circle") {
        const cx = tx(spec.cx ?? nums[0] ?? 200);
        const cy = ty(spec.cy ?? nums[1] ?? 200, elemIdx);
        const r = (spec.r ?? nums[2] ?? 40) * fitScale + 4;
        out.push({ elemIdx, tool: "highlight_shape", kind: "circle", cx, cy, r, minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r, label: String(spec.label ?? spec.p1 ?? "circle") });
      } else if (kind === "ellipse") {
        const cx = tx(spec.cx ?? nums[0] ?? 200);
        const cy = ty(spec.cy ?? nums[1] ?? 200, elemIdx);
        const rx = (spec.rx ?? nums[2] ?? 60) * fitScale + 4;
        const ry = (spec.ry ?? nums[3] ?? 35) * fitScale + 4;
        out.push({ elemIdx, tool: "highlight_shape", kind: "ellipse", cx, cy, rx, ry, minX: cx - rx, minY: cy - ry, maxX: cx + rx, maxY: cy + ry, label: String(spec.label ?? spec.p1 ?? "ellipse") });
      } else if (kind === "diamond") {
        const cx = tx(spec.cx ?? nums[0] ?? 200);
        const cy = ty(spec.cy ?? nums[1] ?? 200, elemIdx);
        const w = (spec.w ?? nums[2] ?? 120) * fitScale + 8;
        const h = (spec.h ?? nums[3] ?? 70) * fitScale + 8;
        out.push({ elemIdx, tool: "highlight_shape", kind: "diamond", cx, cy, w, h, minX: cx - w / 2, minY: cy - h / 2, maxX: cx + w / 2, maxY: cy + h / 2, label: String(spec.label ?? spec.p1 ?? "diamond") });
      } else if (kind === "line" || kind === "arrow") {
        const x1 = tx(spec.x1 ?? nums[0] ?? 100);
        const y1 = ty(spec.y1 ?? nums[1] ?? 100, elemIdx);
        const x2 = tx(spec.x2 ?? nums[2] ?? 300);
        const y2 = ty(spec.y2 ?? nums[3] ?? 100, elemIdx);
        out.push({ elemIdx, tool: "highlight_shape", kind, x1, y1, x2, y2, x: Math.min(x1, x2) - 6, y: Math.min(y1, y2) - 6, w: Math.abs(x2 - x1) + 12, h: Math.abs(y2 - y1) + 12, minX: Math.min(x1, x2) - 8, minY: Math.min(y1, y2) - 8, maxX: Math.max(x1, x2) + 8, maxY: Math.max(y1, y2) + 8, label: String(spec.label ?? spec.p1 ?? kind) });
      } else if (kind === "curve") {
        const x1 = tx(spec.x1 ?? nums[0] ?? 100);
        const y1 = ty(spec.y1 ?? nums[1] ?? 260, elemIdx);
        const cx = tx(spec.cx ?? nums[2] ?? 260);
        const cy = ty(spec.cy ?? nums[3] ?? 120, elemIdx);
        const x2 = tx(spec.x2 ?? nums[4] ?? 420);
        const y2 = ty(spec.y2 ?? nums[5] ?? 260, elemIdx);
        const bx1 = Math.min(x1, cx, x2) - 6, by1 = Math.min(y1, cy, y2) - 6;
        const bx2 = Math.max(x1, cx, x2) + 6, by2 = Math.max(y1, cy, y2) + 6;
        out.push({ elemIdx, tool: "highlight_shape", kind: "rect", x: bx1, y: by1, w: bx2 - bx1, h: by2 - by1, minX: bx1, minY: by1, maxX: bx2, maxY: by2, label: String(spec.label ?? spec.p1 ?? "curve") });
      } else if (kind === "poly" || kind === "polygon" || kind === "polyline") {
        const pts = Array.isArray(spec.points)
          ? spec.points.map((pt) => ({ x: tx(pt[0] ?? pt.x), y: ty(pt[1] ?? pt.y, elemIdx) }))
          : String(spec.coordStr || "")
              .split(";")
              .map((pair) => pair.trim().split(/[,\s]+/).map(Number))
              .filter((p) => p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
              .map((p) => ({ x: tx(p[0]), y: ty(p[1], elemIdx) }));
        if (pts.length >= 2) {
          let bx1 = Infinity, by1 = Infinity, bx2 = -Infinity, by2 = -Infinity;
          for (const pt of pts) {
            if (pt.x < bx1) bx1 = pt.x;
            if (pt.y < by1) by1 = pt.y;
            if (pt.x > bx2) bx2 = pt.x;
            if (pt.y > by2) by2 = pt.y;
          }
          out.push({ elemIdx, tool: "highlight_shape", kind: "rect", x: bx1 - 6, y: by1 - 6, w: bx2 - bx1 + 12, h: by2 - by1 + 12, minX: bx1 - 6, minY: by1 - 6, maxX: bx2 + 6, maxY: by2 + 6, label: String(spec.label ?? spec.p1 ?? "polygon") });
        }
      }
    }
    return out;
  }

  function findElementsInRect(step, rx, ry, rw, rh) {
    const boxes = getSceneElementBoxes(step);
    return boxes.filter((b) => b.minX <= rx + rw && b.maxX >= rx && b.minY <= ry + rh && b.maxY >= ry);
  }

  function extractHighlightedItems(step, paths) {
    if (!step || !Array.isArray(paths) || paths.length === 0) return [];
    const hits = [];
    for (const p of paths) {
      if (p && p.tool === "highlight_shape" && p.label && !hits.includes(p.label)) {
        hits.push(p.label);
      }
    }
    const boxes = getSceneElementBoxes(step);
    const strokePaths = paths.filter((p) => p && (p.tool === "pen" || p.tool === "highlighter") && Array.isArray(p.points) && p.points.length > 0);
    for (const p of strokePaths) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const pt of p.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const pad = p.tool === "highlighter" ? 10 : 16;
      for (const b of boxes) {
        if (!b.label || b.minX > maxX + pad || b.maxX < minX - pad || b.minY > maxY + pad || b.maxY < minY - pad) continue;
        const lines = String(b.label).split(/\r?\n/);
        if (lines.length > 1) {
          const totalH = Math.max(1, b.maxY - b.minY);
          const lineH = totalH / lines.length;
          const startIdx = Math.max(0, Math.floor((minY - b.minY) / lineH));
          const endIdx = Math.min(lines.length - 1, Math.floor((maxY - b.minY) / lineH));
          const sliceTxt = lines.slice(startIdx, endIdx + 1).map((s) => s.trim()).filter(Boolean).join(" / ");
          const labelHit = sliceTxt || b.label;
          if (!hits.includes(labelHit)) hits.push(labelHit);
        } else if (!hits.includes(b.label)) {
          hits.push(b.label);
        }
      }
    }
    return hits;
  }

  askForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const comp = document.createElement("canvas");
    comp.width = diagramCanvas.width;
    comp.height = diagramCanvas.height;
    const cctx = comp.getContext("2d");
    cctx.fillStyle = palette().bg;
    cctx.fillRect(0, 0, comp.width, comp.height);
    cctx.drawImage(diagramCanvas, 0, 0);
    cctx.drawImage(inkCanvas, 0, 0);
    const jpegBase64 = comp.toDataURL("image/jpeg", 0.82).replace(/^data:image\/jpeg;base64,/, "");
    const curStep = currentIndex >= 0 ? steps[currentIndex] : null;
    const curPaths = curStep ? (inkPathsPerStep.get(curStep.id) || []) : [];
    const highlightedItems = extractHighlightedItems(curStep, curPaths);
    ws.send(JSON.stringify({
      type: "board_snapshot",
      image: jpegBase64,
      note: askInput.value.trim(),
      highlightedItems
    }));
    askInput.value = "";
  });

  function connectBoardSocket() {
    try {
      ws = new WebSocket("ws://127.0.0.1:3000/ws/board");
      ws.onopen = () => wsDot.classList.add("connected");
      ws.onclose = () => {
        wsDot.classList.remove("connected");
        setTimeout(connectBoardSocket, 1500);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "study_board_replay" && Array.isArray(msg.steps)) {
            steps.length = 0;
            for (const s of msg.steps) steps.push(normalizeStepToEditableScene(s));
            const hasIdx = typeof msg.activeIndex === "number" && msg.activeIndex >= 0 && msg.activeIndex < steps.length;
            currentIndex = hasIdx ? msg.activeIndex : steps.length - 1;
            updateHeaderAndFooter();
            drawFrame();
            redrawInk();
          } else if (msg.type === "study_board" && msg.payload) {
            applyBoardPacket(msg.payload);
          } else if (msg.type === "study_board_control" && msg.action) {
            const act = String(msg.action).toLowerCase();
            if (act === "undo") undoLastInk();
            else if (act === "clear_ink" && btnClearInk) btnClearInk.click();
            else if (act === "center") resetCamera();
            else if (act === "zoom") {
              const c = getCanvasCenterScreen();
              zoomAtPoint(Number(msg.zoom_level) || 1.25, c.x, c.y, true);
            } else if (act === "pan") {
              camPanX += Number(msg.dx || 0);
              camPanY += Number(msg.dy || 0);
              updateGridBackground();
              drawFrame();
              redrawInk();
            } else if (act === "font_size") {
              adjustBoardFont(Number(msg.font_delta) || 2);
            } else if (act === "theme") {
              const req = String(msg.theme || "toggle").toLowerCase();
              const next = req === "paper" || req === "chalk"
                ? req
                : (document.body.dataset.boardTheme === "paper" ? "chalk" : "paper");
              document.body.dataset.boardTheme = next;
              btnTheme.textContent = next === "paper" ? "🌙 Chalk" : "☀ Paper";
              drawFrame();
              redrawInk();
            } else if (act === "goto_index" && typeof msg.index === "number") {
              const idx = Math.max(0, Math.min(steps.length - 1, msg.index));
              if (steps.length > 0 && idx >= 0) {
                currentIndex = idx;
                notesScrollY = 0;
                notesMaxScroll = 0;
                updateHeaderAndFooter();
                drawFrame();
                redrawInk();
              }
            } else if (act === "highlight_target" && currentIndex >= 0 && steps[currentIndex]) {
              const step = steps[currentIndex];
              const q = String(msg.target || "").trim().toLowerCase();
              if (q) {
                const boxes = getSceneElementBoxes(step);
                const matches = /^\d+$/.test(q)
                  ? boxes.filter((b) => b.elemIdx === Number(q))
                  : boxes.filter((b) => String(b.label || "").toLowerCase().includes(q));
                if (matches.length > 0) {
                  if (!inkPathsPerStep.has(step.id)) inkPathsPerStep.set(step.id, []);
                  const arr = inkPathsPerStep.get(step.id);
                  for (const m of matches) arr.push(m);
                  redrawInk();
                } else {
                  step.highlight = String(msg.target || "");
                  drawFrame();
                }
              }
            } else if (act === "erase_target" && currentIndex >= 0 && steps[currentIndex]) {
              const step = steps[currentIndex];
              const q = String(msg.target || "").trim().toLowerCase();
              const arr = inkPathsPerStep.get(step.id);
              if (arr && q) {
                for (let i = arr.length - 1; i >= 0; i--) {
                  if (String(arr[i]?.label || "").toLowerCase().includes(q)) arr.splice(i, 1);
                }
                redrawInk();
              }
            } else if (act === "move_target" && currentIndex >= 0 && steps[currentIndex]) {
              const step = steps[currentIndex];
              const q = String(msg.target || "").trim().toLowerCase();
              const arr = inkPathsPerStep.get(step.id);
              if (arr && q) {
                const { fitScale } = getCanvasFitMetrics(step);
                const sdx = Number(msg.dx || 0) * fitScale;
                const sdy = Number(msg.dy || 0) * fitScale;
                for (const item of arr) {
                  if (item && String(item.label || "").toLowerCase().includes(q)) {
                    if (item.kind === "circle" || item.kind === "ellipse" || item.kind === "diamond") {
                      item.cx += sdx; item.cy += sdy;
                    } else if (typeof item.x === "number") {
                      item.x += sdx; item.y += sdy;
                    }
                  }
                }
                redrawInk();
              }
            } else if (act === "export_png" && btnExportPng) btnExportPng.click();
            else if (act === "new_slide" && btnNewSlide) btnNewSlide.click();
            else if (act === "delete_slide" && btnDelSlide) btnDelSlide.click();
          }
        } catch {}
      };
    } catch {}
  }

  if (window.meera && window.meera.onStudyBoardPayload) {
    window.meera.onStudyBoardPayload((payload) => applyBoardPacket(payload));
  }

  // Drag-resize support for the right-side Dry Run / Notes pane
  (function initSidePaneResizer() {
    const STORAGE_KEY = "meera_study_board_side_width";
    try {
      const saved = Number(window.localStorage && window.localStorage.getItem(STORAGE_KEY));
      if (saved >= 180 && saved <= 900) {
        codePane.style.width = `${saved}px`;
      }
    } catch {}

    if (!paneResizer || !boardStage) return;
    let resizing = false;

    function clampWidth(clientX) {
      const stageRect = boardStage.getBoundingClientRect();
      const totalW = Math.max(420, stageRect.width || 880);
      const maxAllowed = Math.max(220, Math.min(Math.round(totalW * 0.75), totalW - 220));
      const raw = (stageRect.right !== undefined ? stageRect.right : (stageRect.left || 0) + totalW) - clientX;
      return Math.max(180, Math.min(maxAllowed, Math.round(raw)));
    }

    paneResizer.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      resizing = true;
      paneResizer.classList.add("dragging");
      try { paneResizer.setPointerCapture(ev.pointerId); } catch {}
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    });

    function onMove(ev) {
      if (!resizing) return;
      const w = clampWidth(ev.clientX);
      codePane.style.width = `${w}px`;
      resizeCanvases();
    }

    function stopDrag(ev) {
      if (!resizing) return;
      resizing = false;
      paneResizer.classList.remove("dragging");
      if (ev && ev.pointerId !== undefined) {
        try { paneResizer.releasePointerCapture(ev.pointerId); } catch {}
      }
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try {
        const w = parseInt(codePane.style.width, 10);
        if (w >= 180 && window.localStorage) window.localStorage.setItem(STORAGE_KEY, String(w));
      } catch {}
      resizeCanvases();
    }

    paneResizer.addEventListener("pointermove", onMove);
    paneResizer.addEventListener("pointerup", stopDrag);
    paneResizer.addEventListener("pointercancel", stopDrag);
    paneResizer.addEventListener("dblclick", () => {
      codePane.style.width = "";
      try { if (window.localStorage) window.localStorage.removeItem(STORAGE_KEY); } catch {}
      resizeCanvases();
    });
  })();

  window.addEventListener("resize", resizeCanvases);
  new ResizeObserver(resizeCanvases).observe(document.getElementById("canvas-pane"));
  resizeCanvases();
  connectBoardSocket();
})();
