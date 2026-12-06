/**
 * 记忆日历的**版式**，纯函数 —— 不碰 DOM、不发请求（和 `topology-layout.ts` 同一个理由：
 * 点阵会不会悄悄坏掉全在几何里：少一格、串行、点时对不上日期，代码照样跑、页面照样出）。
 *
 * 一格 = 一天，格内最多 9 个点（3×3）。点数按当天记忆条数**非线性**缩放：记忆是重尾的
 * （本机一天 5 条、另一天 2140 条），线性缩放下小日子永远是 0 个点。用 0.4 次幂压一下，
 * 5/2140 仍有 1 个点，500/2140 有 6 个。颜色按当天三个 fact_type 的占比分配，失效的日子
 * 由 `invalidated` 单独标出（CSS 画空心/变暗），不占点的名额。
 */
import type { MemoryDay } from "../../shared/src/index.js";

export const DOTS_PER_CELL = 9;
export const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
const DAY_MS = 86_400_000;

export type DotType = "world" | "experience" | "observation";

export interface MemoryCalendarCell {
  date: string;
  /** 当月第几天（1..31） */
  day: number;
  total: number;
  invalidated: number;
  /** 该格是「这个月的第一天」时给「12 月」；跨月的那一行靠它标出新月，而不是行首。 */
  monthLabel: string;
  /** 长度 ≤ DOTS_PER_CELL；颜色顺序没有含义（渲染按颜色分组也无妨）。 */
  dots: DotType[];
}

export interface MemoryCalendarWeek {
  /** 这一周第一天的月份（1..12）；行首的月份标签靠它决定要不要换。 */
  month: number;
  year: number;
  /** 7 格，周一开头；窗口外的格子是 null。 */
  days: Array<MemoryCalendarCell | null>;
}

export interface MemoryCalendarModel {
  weeks: MemoryCalendarWeek[];
  /** 窗口里单日最大条数（空窗口 = 0）。图例的刻度用它。 */
  maxTotal: number;
  /** 日期范围（服务端给的，原样透出）。 */
  first: string;
  last: string;
}

/** YYYY-MM-DD → 自 epoch 起的天序号（按 UTC 解析，日期本身无时区）。 */
export function dayIndex(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return NaN;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.floor(t / DAY_MS);
}

/** 周一起算（0 = 周一）。1970-01-01 是周四，+3 把它挪到周一。 */
export function weekdayMondayFirst(index: number): number {
  return ((index + 3) % 7 + 7) % 7;
}

/** 今天这一天该有几个点。0 条 = 0 个；否则至少 1 个，最多 DOTS_PER_CELL。 */
export function dotCount(total: number, maxTotal: number): number {
  if (!(total > 0) || !(maxTotal > 0)) return 0;
  const ratio = Math.min(1, total / maxTotal);
  return Math.max(1, Math.min(DOTS_PER_CELL, Math.ceil(DOTS_PER_CELL * Math.pow(ratio, 0.4))));
}

/** 把 `slots` 个点按三个类型的占比分掉（最大余数法）。
 *  - 数量 > 0 的类型尽量至少 1 个点（槽位不够时按数量取前几个）；
 *  - 结果长度严格等于 slots，且不出现「有记忆却 0 个点」的类型（除非槽位真的不够）。
 */
export function allocateDots(day: Pick<MemoryDay, "world" | "experience" | "observation">, slots: number): DotType[] {
  const counts: Array<[DotType, number]> = [
    ["world", Math.max(0, day.world)],
    ["experience", Math.max(0, day.experience)],
    ["observation", Math.max(0, day.observation)],
  ];
  const positive = counts.filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (slots <= 0 || !positive.length) return [];

  // 槽位比类型还少：只画最大的那几类，各 1 个。
  if (slots < positive.length) {
    return positive.slice(0, slots).flatMap(([k]) => [k]);
  }

  const total = positive.reduce((s, [, n]) => s + n, 0);
  const out: DotType[] = positive.map(([k]) => k); // 每类先占 1
  let left = slots - out.length;
  if (left <= 0) return out.slice(0, slots);

  // 余下的槽位按占比分：先给整数份额，再按小数部分从大到小补。
  const shares = positive.map(([k, n]) => {
    const exact = (n / total) * slots;
    const floor = Math.floor(exact);
    return { k, n, exact, floor, frac: exact - floor };
  });
  // 每类已得 1 个，先把它从 floor 里扣掉（floor 可能为 0，扣成负的按 0 算）。
  let assigned = 0;
  const extra = shares.map((s) => {
    const got = Math.min(left, Math.max(0, s.floor - 1));
    assigned += got;
    return got;
  });
  left -= assigned;
  const order = shares.map((s, i) => ({ i, frac: s.frac })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (left <= 0) break;
    extra[i] += 1;
    left -= 1;
  }
  shares.forEach((s, i) => {
    for (let n = 0; n < extra[i]; n += 1) out.push(s.k);
  });
  // 浮点/舍入兜底：多了截断，少了用最大类补。
  while (out.length > slots) out.pop();
  while (out.length < slots) out.push(positive[0][0]);
  return out;
}

/** 把服务端给的按天数组排成「周一开头、一周一行」的日历。 */
export function buildCalendar(days: MemoryDay[]): MemoryCalendarModel {
  if (!days.length) return { weeks: [], maxTotal: 0, first: "", last: "" };
  const maxTotal = days.reduce((m, d) => Math.max(m, d.total), 0);
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const first = sorted[0].date;
  const last = sorted[sorted.length - 1].date;
  // 先按天序号铺平：服务端少回一天时补一个 0 条的日子，否则后面所有格子整体串位
  // （日期和星期错开、点挂在别的日子上），而页面照样渲染。上限 400 天防止坏输入跑爆。
  const start = dayIndex(first);
  const end = dayIndex(last);
  const dense: MemoryDay[] = [];
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 400) {
    const byDate = new Map(sorted.map((d) => [d.date, d]));
    for (let i = start; i <= end; i += 1) {
      const key = new Date(i * DAY_MS).toISOString().slice(0, 10);
      dense.push(byDate.get(key) ?? { date: key, world: 0, experience: 0, observation: 0, total: 0, invalidated: 0 });
    }
  } else {
    dense.push(...sorted);
  }
  const lead = weekdayMondayFirst(dayIndex(first));
  const slots: Array<MemoryDay | null> = [
    ...Array.from({ length: lead }, () => null),
    ...dense,
  ];
  while (slots.length % 7 !== 0) slots.push(null);

  // 月份标签挂在「这个月第一格」上：跨月的那一行里，11-30 和 12-01 同处一行，
  // 只按行首月份标会让 12 月整月没有名字。
  const monthLabels = new Map<string, string>();
  dense.forEach((d, i) => {
    const m = Number(d.date.slice(5, 7));
    const prevM = i > 0 ? Number(dense[i - 1].date.slice(5, 7)) : 0;
    if (m !== prevM) monthLabels.set(d.date, `${m} 月`);
  });

  const weeks: MemoryCalendarWeek[] = [];
  for (let i = 0; i < slots.length; i += 7) {
    const row = slots.slice(i, i + 7);
    const anchor = row.find((d): d is MemoryDay => Boolean(d)) ?? null;
    const index = anchor ? dayIndex(anchor.date) : NaN;
    const date = Number.isFinite(index) ? new Date(index * DAY_MS) : null;
    weeks.push({
      month: date ? date.getUTCMonth() + 1 : 0,
      year: date ? date.getUTCFullYear() : 0,
      days: row.map((d) => d && {
        date: d.date,
        day: Number(d.date.slice(8, 10)),
        total: d.total,
        invalidated: d.invalidated,
        monthLabel: monthLabels.get(d.date) ?? "",
        dots: allocateDots(d, dotCount(d.total, maxTotal)),
      }),
    });
  }
  return { weeks, maxTotal, first, last };
}

/** 抽屉里的时刻：本地 HH:MM（`at` 是绝对毫秒）。 */
export function clockOf(at: number | null): string {
  if (at === null || !Number.isFinite(at)) return "—";
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
