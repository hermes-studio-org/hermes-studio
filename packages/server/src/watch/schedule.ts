// v0.61.0 schedule helpers: persistent watch schedules (onceAt / interval / 5-field cron + timezone).
// No timers live here — the runtime persists nextRunAt and claims due rows exactly once via runKey.
import type { WatchSchedule } from "../../../shared/src/index.js";

const MIN = 60_000;

/** Validate a schedule object. Throws with `field:"schedule"` so the API answers 400. */
export function validateSchedule(raw: unknown, now: number): WatchSchedule | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw Object.assign(new Error("schedule must be an object"), { field: "schedule" });
  }
  const o = raw as Record<string, unknown>;
  const out: WatchSchedule = {};
  if (o.onceAt !== undefined && o.onceAt !== null) {
    let t: number | null = null;
    if (typeof o.onceAt === "number" && Number.isFinite(o.onceAt)) t = o.onceAt;
    else if (typeof o.onceAt === "string") {
      const parsed = Date.parse(o.onceAt);
      if (Number.isFinite(parsed)) t = parsed;
    }
    if (t == null) throw Object.assign(new Error("schedule.onceAt must be epoch ms or ISO date"), { field: "schedule" });
    out.onceAt = t;
  }
  if (o.cron !== undefined && o.cron !== null) {
    if (typeof o.cron !== "string" || !o.cron.trim()) throw Object.assign(new Error("schedule.cron must be a 5-field cron string"), { field: "schedule" });
    validateCron(o.cron);
    out.cron = o.cron.trim();
  }
  if (o.intervalMs !== undefined && o.intervalMs !== null) {
    const v = Number(o.intervalMs);
    if (!Number.isFinite(v) || v < 60_000) throw Object.assign(new Error("schedule.intervalMs must be >= 60000 (one minute)"), { field: "schedule" });
    out.intervalMs = Math.floor(v);
  }
  if (o.timezone !== undefined && o.timezone !== null) {
    if (typeof o.timezone !== "string" || !o.timezone.trim()) throw Object.assign(new Error("schedule.timezone must be an IANA zone"), { field: "schedule" });
    try { new Intl.DateTimeFormat("en-US", { timeZone: o.timezone }); } catch {
      throw Object.assign(new Error(`unknown timezone: ${o.timezone}`), { field: "schedule" });
    }
    out.timezone = o.timezone;
  }
  if (o.missedPolicy !== undefined) {
    if (o.missedPolicy !== "run_once" && o.missedPolicy !== "skip") {
      throw Object.assign(new Error("schedule.missedPolicy must be run_once|skip"), { field: "schedule" });
    }
    out.missedPolicy = o.missedPolicy;
  }
  if (out.onceAt == null && out.cron == null && out.intervalMs == null) {
    throw Object.assign(new Error("schedule needs onceAt, cron or intervalMs"), { field: "schedule" });
  }
  if (out.onceAt != null && out.onceAt <= now - 1000 && out.missedPolicy !== "run_once") {
    // A past one-shot is accepted (missedPolicy run_once by default) but wait: default is run once.
  }
  if (!out.missedPolicy) out.missedPolicy = "run_once";
  return out;
}

export function scheduleHash(s: WatchSchedule): string {
  if (s.onceAt != null) return `once:${s.onceAt}`;
  if (s.cron) return `cron:${s.cron}:${s.timezone ?? ""}`;
  if (s.intervalMs) return `interval:${s.intervalMs}`;
  return "none";
}

/** The next instant strictly AFTER `from` (or due exactly now for a one-shot that has arrived). */
export function nextRunAtForSchedule(s: WatchSchedule, from: number): number | null {
  if (s.onceAt != null) return s.onceAt;
  if (s.intervalMs != null) return from + s.intervalMs;
  if (s.cron) return nextCronAfter(s.cron, from, s.timezone ?? undefined);
  return null;
}

// ---- 5-field cron: minute hour day-of-month month day-of-week --------------------------------
interface CronSpec { minutes: Set<number>; hours: Set<number>; dom: Set<number> | null; months: Set<number>; dow: Set<number> | null }

function parseField(raw: string, min: number, max: number, allowNumericDow = false): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) throw new Error("empty cron field");
    const [base, stepRaw] = p.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error("bad cron step");
    let lo: number; let hi: number;
    if (base === "*" || base === "?") { lo = min; hi = max; }
    else if (base.includes("-")) {
      const [a, b] = base.split("-").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error("bad cron range");
      lo = a; hi = b;
    } else {
      const n = Number(base);
      if (!Number.isInteger(n)) throw new Error("bad cron value");
      if (allowNumericDow && n === 7) { lo = 7; hi = 7; }
      else { lo = n; hi = stepRaw === undefined ? n : max; }
    }
    if (lo < min || hi > max || lo > hi) throw new Error("cron field out of range");
    for (let v = lo; v <= hi; v += step) out.add(allowNumericDow && v === 7 ? 0 : v);
  }
  return out;
}

export function validateCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw Object.assign(new Error("cron must have 5 fields: minute hour day month weekday"), { field: "schedule" });
  try {
    const minutes = parseField(fields[0], 0, 59);
    const hours = parseField(fields[1], 0, 23);
    const dom = fields[2] === "*" || fields[2] === "?" ? null : parseField(fields[2], 1, 31);
    const months = parseField(fields[3], 1, 12);
    const dow = fields[4] === "*" || fields[4] === "?" ? null : parseField(fields[4], 0, 6, true);
    return { minutes, hours, dom, months, dow };
  } catch (e) {
    throw Object.assign(new Error(`invalid cron: ${String((e as Error)?.message ?? e)}`), { field: "schedule" });
  }
}

function zonedParts(ms: number, timeZone?: string): { minute: number; hour: number; day: number; month: number; weekday: number } {
  if (!timeZone) {
    const d = new Date(ms);
    return { minute: d.getMinutes(), hour: d.getHours(), day: d.getDate(), month: d.getMonth() + 1, weekday: d.getDay() };
  }
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, minute: "numeric", hour: "numeric", hourCycle: "h23",
    day: "numeric", month: "numeric", weekday: "short",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    minute: Number(get("minute")), hour: Number(get("hour")),
    day: Number(get("day")), month: Number(get("month")),
    weekday: wdMap[get("weekday")] ?? 0,
  };
}

function specMatches(spec: CronSpec, p: { minute: number; hour: number; day: number; month: number; weekday: number }): boolean {
  if (!spec.minutes.has(p.minute) || !spec.hours.has(p.hour) || !spec.months.has(p.month)) return false;
  const domOk = !spec.dom || spec.dom.has(p.day);
  const dowOk = !spec.dow || spec.dow.has(p.weekday);
  // Standard cron: if both day fields are restricted, either may match; otherwise both must match.
  if (spec.dom && spec.dow) return domOk || dowOk;
  return domOk && dowOk;
}

/** Next matching minute in the schedule's timezone strictly after `from` (bounded 366 days). */
export function nextCronAfter(expr: string, from: number, timeZone?: string): number {
  const spec = validateCron(expr);
  let t = Math.floor(from / MIN) * MIN + MIN; // next minute boundary
  const limit = t + 366 * 24 * 60 * MIN;
  while (t <= limit) {
    if (specMatches(spec, zonedParts(t, timeZone))) return t;
    t += MIN;
  }
  return limit;
}
