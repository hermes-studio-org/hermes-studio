// Pure helpers for the Activity / watches surface (issue #157). Kept out of the service and the
// DOM so the routing rules — quiet hours, note wording, level resolution — can be asserted without
// a server.
import type { ProactivityLevel, ProactivitySettings, WatchView, WatchReminderView } from "../../../shared/src/index.js";

export type QuietHours = ProactivitySettings["quietHours"];

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHHMM(s: string): number | null {
  const m = HHMM.exec(s);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Minutes since local midnight for `nowMs` (server local time; the operator's machine). */
export function localMinutes(nowMs: number): number {
  const d = new Date(nowMs);
  return d.getHours() * 60 + d.getMinutes();
}

/** True when `nowMs` falls inside the quiet-hours window. The window may cross midnight
 *  (22:00 -> 08:00). Disabled entries, invalid times, and start===end are never quiet. */
export function quietHoursActive(nowMs: number, qh: QuietHours): boolean {
  if (!qh?.enabled) return false;
  const start = parseHHMM(qh.start);
  const end = parseHHMM(qh.end);
  if (start === null || end === null || start === end) return false;
  const m = localMinutes(nowMs);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** Milliseconds until the next quiet-window end (0 when not quiet / invalid). Used by the outbox
 *  to queue a delivery for exactly one retry after the window closes. */
export function quietHoursRemaining(nowMs: number, qh: QuietHours): number {
  if (!quietHoursActive(nowMs, qh)) return 0;
  const end = parseHHMM(qh.end);
  if (end === null) return 0;
  const d = new Date(nowMs);
  const candidate = new Date(nowMs);
  candidate.setHours(Math.floor(end / 60), end % 60, 0, 0);
  if (candidate.getTime() <= nowMs) candidate.setDate(candidate.getDate() + 1);
  // Guard DST weirdness by never returning a non-positive wait.
  if (candidate.getTime() <= d.getTime()) return 60_000;
  return candidate.getTime() - nowMs;
}

export function clampText(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

export function digestText(w: WatchView): string {
  const body = (w.progress || w.summary || "").trim();
  return `监督「${w.title}」进度：${body || "有进度更新"}`;
}

/** Multi-target digest: one line per changed target, capped at 8 lines (issue #157 §7.5 #2). */
export function digestLinesText(title: string, lines: string[]): string {
  const capped = lines.map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 8);
  if (!capped.length) return `监督「${title}」进度更新`;
  return `监督「${title}」进度：\n${capped.map((l) => `- ${l}`).join("\n")}`;
}

export function terminalText(w: WatchView): string {
  const body = (w.summary || "").trim();
  return `监督「${w.title}」完成${body ? `：${body}` : ""}`;
}

export function reminderText(r: WatchReminderView): string {
  return `提醒：${r.text}`;
}

export function attentionTitle(w: WatchView): string {
  return `需要处理：${w.title}`;
}

export const PROACTIVITY_LEVELS: ProactivityLevel[] = ["off", "low", "default", "high"];

/** Per-watch override wins; legacy calls that only set `enabled:false` resolve to "off". */
export function effectiveLevel(w: Pick<WatchView, "level"> | null | undefined, global: ProactivitySettings): ProactivityLevel {
  if (w?.level && PROACTIVITY_LEVELS.includes(w.level)) return w.level;
  if (!global.enabled) return "off";
  return PROACTIVITY_LEVELS.includes(global.level) ? global.level : "default";
}

/** `quiet` is a property of the event payload or an explicit `[quiet]` / `[SILENT]` reply. */
export function eventIsQuiet(raw: Record<string, unknown>): boolean {
  if (raw.quiet === true) return true;
  const s = typeof raw.summary === "string" ? raw.summary.trim() : "";
  return /^\[(?:quiet|silent)\]$/i.test(s);
}
