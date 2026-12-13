import {
  AgentScheduleRecord,
  dbDeleteAgentSchedule,
  dbGetAgentSchedule,
  dbListAgentSchedules,
  dbUpsertAgentSchedule
} from "./server_db";

const MIN_INTERVAL_MINUTES = 15;

function parseCronField(field: string, min: number, max: number, wrapSunday = false): Set<number> | null {
  const out = new Set<number>();
  const parts = String(field || "").trim().split(",");
  if (parts.length === 0) return null;

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;

    let rangeExpr = part;
    let step = 1;
    if (part.includes("/")) {
      const split = part.split("/");
      if (split.length !== 2) return null;
      rangeExpr = split[0].trim();
      step = Number(split[1].trim());
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start = min;
    let end = max;
    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2) return null;
      start = Number(bounds[0].trim());
      end = Number(bounds[1].trim());
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    } else {
      start = Number(rangeExpr);
      end = part.includes("/") ? max : start;
      if (!Number.isInteger(start)) return null;
    }

    if (start < min || end > (wrapSunday ? max + 1 : max)) return null;
    for (let v = start; v <= end; v += step) {
      out.add(wrapSunday && v === 7 ? 0 : v);
    }
  }

  return out.size > 0 ? out : null;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export function parseCronExpression(expr: string): ParsedCron | null {
  const fields = String(expr || "").trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const daysOfWeek = parseCronField(fields[4], 0, 6, true);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: fields[2].trim() === "*",
    dowWildcard: fields[4].trim() === "*"
  };
}

function matchesCron(parsed: ParsedCron, d: Date): boolean {
  if (!parsed.months.has(d.getMonth() + 1)) return false;
  if (!parsed.hours.has(d.getHours())) return false;
  if (!parsed.minutes.has(d.getMinutes())) return false;

  const domMatch = parsed.daysOfMonth.has(d.getDate());
  const dowMatch = parsed.daysOfWeek.has(d.getDay());
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

export function computeNextCronDate(expr: string, afterDate: Date = new Date()): Date | null {
  const parsed = parseCronExpression(expr);
  if (!parsed) return null;

  const cursor = new Date(afterDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  // Scan up to 366 days forward minute-by-minute (fast jumps on non-matching hours/days).
  const maxMs = afterDate.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (cursor.getTime() <= maxMs) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(cursor.getDate());
    const dowMatch = parsed.daysOfWeek.has(cursor.getDay());
    const dayOk = parsed.domWildcard && parsed.dowWildcard
      ? true
      : parsed.domWildcard
        ? dowMatch
        : parsed.dowWildcard
          ? domMatch
          : (domMatch || dowMatch);
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (matchesCron(parsed, cursor)) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export function validateScheduleInterval(expr: string): { ok: true; nextRun: Date } | { ok: false; error: string } {
  const parsed = parseCronExpression(expr);
  if (!parsed) {
    return { ok: false, error: "Invalid 5-field cron expression (e.g. '0 9 * * *' for daily 9 AM, or '*/30 * * * *' every 30 min)." };
  }
  const first = computeNextCronDate(expr, new Date());
  if (!first) {
    return { ok: false, error: "Cron expression never fires within the next 366 days." };
  }
  const second = computeNextCronDate(expr, first);
  if (second) {
    const diffMins = (second.getTime() - first.getTime()) / 60000;
    if (diffMins < MIN_INTERVAL_MINUTES) {
      return {
        ok: false,
        error: `Cron triggers every ${diffMins} minute(s). Minimum allowed interval is ${MIN_INTERVAL_MINUTES} minutes to protect Gemini free-tier quota.`
      };
    }
  }
  return { ok: true, nextRun: first };
}

export async function manageSchedulesAction(params: {
  action: string;
  id?: string;
  label?: string;
  cron_expr?: string;
  target?: string;
  prompt?: string;
  max_runs?: number;
}, onRunNow?: (schedule: AgentScheduleRecord) => Promise<void>): Promise<any> {
  const action = String(params.action || "list").trim().toLowerCase();

  if (action === "list") {
    const items = await dbListAgentSchedules(50);
    return {
      ok: true,
      schedules: items.map((s) => ({
        id: s.id,
        label: s.label,
        cron_expr: s.cron_expr,
        target: s.target,
        enabled: Boolean(s.enabled),
        run_count: s.run_count,
        max_runs: s.max_runs,
        last_status: s.last_status || undefined,
        last_run_at: s.last_run_at || undefined,
        next_run_at: s.next_run_at,
        prompt: s.prompt
      }))
    };
  }

  if (action === "create") {
    const label = String(params.label || "").trim().slice(0, 100);
    const cronExpr = String(params.cron_expr || "").trim();
    const prompt = String(params.prompt || "").trim().slice(0, 1000);
    const target = String(params.target || "ben").trim().toLowerCase() === "meera" ? "meera" : "ben";
    if (!label || !cronExpr || !prompt) {
      return { ok: false, error: "label, cron_expr, and prompt are required for action='create'." };
    }
    const check = validateScheduleInterval(cronExpr);
    if (!check.ok) return check;

    const now = new Date().toISOString();
    const record: AgentScheduleRecord = {
      id: `sch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      label,
      cron_expr: cronExpr,
      target,
      prompt,
      enabled: 1,
      max_runs: Math.max(0, Number(params.max_runs) || 0),
      run_count: 0,
      consecutive_errors: 0,
      last_status: "scheduled",
      last_error: "",
      last_run_at: "",
      next_run_at: check.nextRun.toISOString(),
      created_at: now,
      updated_at: now
    };
    await dbUpsertAgentSchedule(record);
    return { ok: true, created: true, schedule: record };
  }

  const schedId = String(params.id || "").trim();
  if (!schedId) return { ok: false, error: "id is required for pause/resume/delete/run_now." };
  const existing = await dbGetAgentSchedule(schedId);
  if (!existing) return { ok: false, error: `Schedule '${schedId}' not found.` };

  if (action === "delete") {
    await dbDeleteAgentSchedule(schedId);
    return { ok: true, deleted: true, id: schedId };
  }

  if (action === "pause") {
    existing.enabled = 0;
    existing.updated_at = new Date().toISOString();
    await dbUpsertAgentSchedule(existing);
    return { ok: true, paused: true, schedule: existing };
  }

  if (action === "resume") {
    const nextRun = computeNextCronDate(existing.cron_expr, new Date());
    if (!nextRun) return { ok: false, error: "Cannot resume: cron expression has no upcoming trigger." };
    existing.enabled = 1;
    existing.consecutive_errors = 0;
    existing.next_run_at = nextRun.toISOString();
    existing.updated_at = new Date().toISOString();
    await dbUpsertAgentSchedule(existing);
    return { ok: true, resumed: true, schedule: existing };
  }

  if (action === "run_now") {
    if (!onRunNow) return { ok: false, error: "Immediate execution handler unavailable in this context." };
    await onRunNow(existing);
    return { ok: true, triggered: true, id: existing.id, label: existing.label, target: existing.target };
  }

  return { ok: false, error: `Unknown schedule action '${action}'. Use create, list, pause, resume, delete, or run_now.` };
}
