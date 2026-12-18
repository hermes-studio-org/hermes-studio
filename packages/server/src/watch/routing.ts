// Pure helpers for the Activity / watches surface (issue #157). Kept out of the service and the
// DOM so the routing rules — quiet hours, note wording — can be asserted without a server.
import type { ProactivitySettings, WatchView, WatchReminderView } from "../../../shared/src/index.js";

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

export function clampText(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

export function digestText(w: WatchView): string {
  const body = (w.progress || w.summary || "").trim();
  return `监督「${w.title}」进度：${body || "有进度更新"}`;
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
