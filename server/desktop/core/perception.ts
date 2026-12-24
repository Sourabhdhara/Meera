import { type UIElement, UIAutomationEngine } from "./uia";
import { ScreenEngine } from "./screen";

/**
 * Shared Set-of-Marks filter used by both click_by_vision and Desktop Pilot so
 * badge numbering and eligible UIA/MSAA controls stay identical across modes.
 */
export function filterClickableSomElements(elements: UIElement[], screenWidth: number, newIds?: Set<number>): UIElement[] {
  const sw = screenWidth || 1920;
  const filtered = (elements || [])
    .filter((el) =>
      el.is_enabled &&
      el.bounds.width > 2 &&
      el.bounds.height > 2 &&
      el.bounds.width <= sw * 0.9 &&
      !(el.type === "Pane" && !el.is_taskbar && !el.name) &&
      el.type !== "Text" &&
      el.type !== "Window"
    );
  if (newIds && newIds.size > 0) {
    filtered.sort((a, b) => Number(newIds.has(b.id)) - Number(newIds.has(a.id)));
  }
  return filtered.slice(0, 150);
}

export interface UnifiedPerceptionMatch {
  found: boolean;
  cx?: number;
  cy?: number;
  bounds?: { x: number; y: number; width: number; height: number };
  label: string;
  method: string;
  score: number;
  uiaCount: number;
  ocrCount: number;
  isTaskbar?: boolean;
  fgElements: UIElement[];
  fgTitle: string;
}

/**
 * Shared Two-Tier Perception Engine:
 * 1) Taskbar MSAA + Foreground Windows UI Automation
 * 2) 2x Upscaled Windows Native OCR (unless UIA already matched near-exact)
 */
export async function resolveUiaThenOcrTarget(
  uia: UIAutomationEngine,
  screen: ScreenEngine,
  target: string,
  ordinal?: string,
  precomputedUia?: { ok: boolean; title?: string; elements: UIElement[] }
): Promise<UnifiedPerceptionMatch> {
  const targetLabelFallback = target || ordinal || "item";
  let targetCx: number | undefined;
  let targetCy: number | undefined;
  let targetBounds: { x: number; y: number; width: number; height: number } | undefined;
  let targetLabel = targetLabelFallback;
  let perceptionMethod = "none";
  let bestScore = -1;
  let uiaCount = 0;
  let ocrCount = 0;
  let isTaskbar = false;

  const uiaScan = precomputedUia ?? await uia.getForegroundElements().catch(() => ({ ok: false, title: "", elements: [] as UIElement[] }));
  if (uiaScan.ok && uiaScan.elements.length > 0) {
    uiaCount = uiaScan.elements.length;
    const uiaMatch = uia.resolveTarget(uiaScan.elements, target, ordinal);
    if (uiaMatch.found && uiaMatch.cx !== undefined && uiaMatch.cy !== undefined) {
      targetCx = uiaMatch.cx;
      targetCy = uiaMatch.cy;
      targetBounds = uiaMatch.element?.bounds;
      isTaskbar = Boolean(uiaMatch.element?.is_taskbar);
      targetLabel = `${uiaMatch.element?.name || targetLabelFallback} [${uiaMatch.element?.type || "Control"}]`;
      perceptionMethod = `Windows UI Automation (${uiaMatch.strategy || "direct"})`;
      bestScore = uiaMatch.score ?? 0.9;
    }
  }

  if (bestScore < 0.92) {
    const ocrScan = await screen.getScreenElements().catch(() => ({ ok: false, elements: [] as any[] }));
    if (ocrScan.ok && ocrScan.elements.length > 0) {
      ocrCount = ocrScan.elements.length;
      const ocrMatch = screen.resolveTarget(ocrScan.elements, target, ordinal);
      const ocrScore = ocrMatch.score ?? 0.85;
      if (ocrMatch.found && ocrMatch.cx !== undefined && ocrMatch.cy !== undefined && ocrScore > bestScore) {
        targetCx = ocrMatch.cx;
        targetCy = ocrMatch.cy;
        isTaskbar = false;
        const b: any = ocrMatch.element?.bounds || ocrMatch.element;
        if (b && b.width && b.height) {
          targetBounds = {
            x: Number(b.x || 0),
            y: Number(b.y || 0),
            width: Number(b.width || 0),
            height: Number(b.height || 0)
          };
        } else {
          targetBounds = undefined;
        }
        targetLabel = `${ocrMatch.element?.name || targetLabelFallback} [OCR]`;
        perceptionMethod = `Windows Native OCR (${ocrMatch.strategy || "direct"})`;
        bestScore = ocrScore;
      }
    }
  }

  return {
    found: targetCx !== undefined && targetCy !== undefined,
    cx: targetCx,
    cy: targetCy,
    bounds: targetBounds,
    label: targetLabel,
    method: perceptionMethod,
    score: bestScore,
    uiaCount,
    ocrCount,
    isTaskbar,
    fgElements: uiaScan.elements || [],
    fgTitle: String(uiaScan.title || "")
  };
}
