// 记忆页的纯函数单测（0.44.0）。
//
// 这个页面会悄悄坏掉的地方全在两处：**切天**（东八区 vs UTC，少一天/多一天）和**几何**
// （点数为 0、点数超过 9、日期和格子错位）。代码照样跑、页面照样出图，所以坐标和边界
// 必须被断言。上游 Hindsight 的返回形状也在这里钉住 —— 面板不猜字段名。
//
//   npx tsx scripts/qa/memory-units.mts
import {
  allocateDots, buildCalendar, dayIndex, dotCount, weekdayMondayFirst, clockOf, DOTS_PER_CELL,
} from "../../packages/web/src/memory-calendar.js";
import {
  assembleCalendar, attachRecall, buildRecallIndex, clampDays, clampLimit, clampOffset, clampTz,
  localDayIndex, localDayKey, localDayStart, normalizeItem, normalizeRecallText, recallKey, recallMatches,
  resolveTarget, weekdayMondayFirst as serverWeekday,
} from "../../packages/server/src/memory/hindsight.js";
import { Store } from "../../packages/server/src/store/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MemoryDay } from "../../packages/shared/src/index.js";

let passed = 0;
const failures: string[] = [];
function check(ok: boolean, name: string, detail = ""): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
}

// ---- 1. 切天：本地日 vs UTC ----------------------------------------------------------------
// 东八区 2026-12-06 00:30 = UTC 2026-12-05 16:30。如果按 UTC 切，这条记忆会掉到「昨天」。
const CST = 480;
const utcLate = Date.parse("2026-12-05T16:30:00.000Z");
check(localDayKey(localDayIndex(utcLate, CST)) === "2026-12-06", "00:30 CST 属于本地 12-06");
check(localDayKey(localDayIndex(Date.parse("2026-12-05T15:59:00.000Z"), CST)) === "2026-12-05", "23:59 CST 仍属 12-05");
check(localDayKey(localDayIndex(utcLate, 0)) === "2026-12-05", "同一时刻按 UTC 是 12-05（对照）");
check(localDayStart(localDayIndex(utcLate, CST), CST) === Date.parse("2026-12-05T16:00:00.000Z"), "本地日 00:00 = UTC 前一天 16:00");
check(serverWeekday(dayIndex("2026-12-07")) === 0, "2026-12-07 是周一");
check(serverWeekday(dayIndex("2026-12-06")) === 6, "2026-12-06 是周日");
check(weekdayMondayFirst(dayIndex("2026-12-06")) === 6, "web 与 server 的周一起算一致");

// ---- 2. 参数边界 --------------------------------------------------------------------------
check(clampDays("999") === 90 && clampDays("0") === 1 && clampDays("x") === 30, "days 夹到 1..90，坏值回 30");
check(clampDays(null) === 30 && clampDays(undefined) === 30 && clampDays("") === 30, "缺 days / 空串 = 没给（不是 1 天）");
check(clampTz(null) === -new Date().getTimezoneOffset(), "缺 tz 回落到服务端时区，不是 UTC");
check(clampLimit(null) === 30 && clampLimit(undefined) === 30, "缺 limit = 30（不是 1 条）");
check(clampTz("480") === 480 && clampTz("99999") === 840 && clampTz("-99999") === -840, "tz 夹到 ±840");
check(clampLimit("0") === 1 && clampLimit("999") === 100 && clampLimit("x") === 30, "limit 夹到 1..100，默认 30");
check(clampOffset("-5") === 0 && clampOffset("99999999") === 1_000_000, "offset 夹到 0..1e6");

// ---- 3. 点阵几何 --------------------------------------------------------------------------
check(dotCount(0, 100) === 0, "0 条 = 0 个点");
check(dotCount(1, 2140) === 1, "1 条也有 1 个点（重尾下小日子不消失）");
check(dotCount(2140, 2140) === DOTS_PER_CELL, "单日最大 = 9 个点");
let monotone = true;
for (let n = 1; n < 2140; n += 17) {
  if (dotCount(n, 2140) > dotCount(n + 17, 2140)) monotone = false;
}
check(monotone, "点数随条数单调不减");

const split = allocateDots({ world: 5, experience: 3, observation: 2 }, 9);
check(split.length === 9, "分配的槽位数严格等于请求数", `实际 ${split.length}`);
check(new Set(split).size === 3, "三类都分到点", split.join(","));
check(split.filter((x) => x === "world").length >= split.filter((x) => x === "observation").length, "多的类型拿得多");
const tight = allocateDots({ world: 1, experience: 1, observation: 7 }, 2);
check(tight.length === 2 && tight.includes("observation"), "槽位不够时先给最大的类型", tight.join(","));
const one = allocateDots({ world: 0, experience: 0, observation: 3 }, 9);
check(one.length === 9 && one.every((x) => x === "observation"), "单类型占满所有槽位");
check(allocateDots({ world: 0, experience: 0, observation: 0 }, 5).length === 0, "全 0 不画点");

// ---- 4. 日历对齐：周一开头 / 不丢日期 / 不串行 ------------------------------------------------
const days: MemoryDay[] = [];
for (let i = 0; i < 30; i += 1) {
  const key = localDayKey(dayIndex("2026-11-07") + i);
  days.push({ date: key, world: i, experience: i % 3, observation: 0, total: i + (i % 3), invalidated: i === 4 ? 2 : 0 });
}
const cal = buildCalendar(days);
check(cal.first === "2026-11-07" && cal.last === "2026-12-06", "范围端点是服务端给的第一/最后一天", `${cal.first}..${cal.last}`);
check(cal.weeks.length === 5, "30 天从周六起 → 恰好 5 行", String(cal.weeks.length));
check(cal.weeks[0].days[0] === null, "11-07 是周六：周一开头会先空 5 格");
const flat = cal.weeks.flatMap((w) => w.days).filter((c): c is NonNullable<typeof c> => Boolean(c));
check(flat.length === 30, "30 天一格不少", `实际 ${flat.length}`);
check(flat.every((c, i) => c.date === days[i].date), "格子顺序与日期严格一致");
check(flat.every((c) => c.dots.length <= DOTS_PER_CELL), "没有一格超过 9 个点");
check(flat[4].invalidated === 2, "失效条数透传到格子");
check(cal.weeks.length >= 5, "30 天至少 5 行（5 周）");

const cross = buildCalendar([
  { date: "2026-11-29", world: 1, experience: 0, observation: 0, total: 1, invalidated: 0 },
  { date: "2026-11-30", world: 2, experience: 0, observation: 0, total: 2, invalidated: 0 },
  { date: "2026-12-01", world: 3, experience: 0, observation: 0, total: 3, invalidated: 0 },
]);
const months = cross.weeks.flatMap((w) => w.days).filter((c): c is NonNullable<typeof c> => Boolean(c));
check(months.find((c) => c.date === "2026-11-29")?.monthLabel === "11 月", "11-29 是窗口首格 → 标 11 月");
check(months.find((c) => c.date === "2026-12-01")?.monthLabel === "12 月", "同一条跨月行里的 12-01 自己带 12 月");
check(months.filter((c) => c.monthLabel).length === 2, "一次跨月只出现两个月份标签", String(months.filter((c) => c.monthLabel).length));
check(buildCalendar([]).weeks.length === 0, "空窗口不造格子");

// 服务端漏回一天时补 0，不许让后面的日期整体串位。
const gap = buildCalendar([
  { date: "2026-11-01", world: 1, experience: 0, observation: 0, total: 1, invalidated: 0 },
  { date: "2026-11-03", world: 2, experience: 0, observation: 0, total: 2, invalidated: 0 },
]);
const gapFlat = gap.weeks.flatMap((w) => w.days).filter((c): c is NonNullable<typeof c> => Boolean(c));
check(gapFlat.map((c) => c.date).join(",") === "2026-11-01,2026-11-02,2026-11-03", "缺一天时补在正确位置", gapFlat.map((c) => c.date).join(","));
check(gapFlat[1].total === 0 && gapFlat[2].total === 2, "补出来的那天是 0 条，后面的点没有前移");

// ---- 5. overview 拼装 ---------------------------------------------------------------------
const merged = assembleCalendar([{ date: "2026-12-06", world: 1, experience: 2, observation: 3, invalidated: 1 }]);
check(merged[0].total === 6, "total = 三个类型之和");
check(merged[0].invalidated === 1, "invalidated 不被算进 total");

// ---- 6. list 行归一 -------------------------------------------------------------------
const item = normalizeItem({
  id: "abc", text: "用户偏好中文", fact_type: "observation", state: "valid",
  entities: "Hermes, Studio", tags: ["session:x"], mentioned_at: "2026-12-06T05:30:19.050000+00:00",
  proof_count: 2,
});
check(item.type === "observation" && item.state === "valid", "类型/状态原样透出");
check(item.entities.length === 2 && item.entities[0] === "Hermes", "entities 逗号串拆成数组");
check(item.tags.length === 1 && item.proofCount === 2, "tags/proof_count 透出");
check(item.at === Date.parse("2026-12-06T05:30:19.050000+00:00"), "at 取 mentioned_at");
const noState = normalizeItem({ id: "x", text: "t", fact_type: "world" });
check(noState.state === "valid" && noState.at === null, "缺字段有诚实的默认值");

// ---- 7. 召回：只是「可能匹配」 -------------------------------------------------------------
check(normalizeRecallText("A  | When: 2026-12-06 | Involving: B") === "a", "去掉 Hindsight 的 When 尾巴");
check(recallKey("短句") === null, "太短的召回文本不建键");
const long = "用户要求 Hermes Agent 做只读调研，不改任何代码、不提交、不动 live，并给出中文结论";
const key = recallKey(long);
check(Boolean(key) && key!.length === 48, "前缀键长度 48", String(key?.length));
const index = buildRecallIndex([{ at: 1, items: [{ text: long }, { text: long }, { text: "无关的另一条很长的记忆文本内容用于凑长度" }] }]);
check(recallMatches(long, index) === 2, "同一前缀出现两次 → 2");
check(recallMatches("完全不同的一条记忆，长度也够但是前缀不一样所以不该命中", index) === 0, "前缀不同不命中");
const withRecall = attachRecall([{ ...item, text: long }, { ...noState, text: "没有召回的一条" }], index, 7);
check(withRecall[0].recall?.matches === 2 && withRecall[0].recall.windowDays === 7, "命中时挂上可能匹配");
check(withRecall[1].recall === undefined, "未命中不挂字段");
check(attachRecall([item], index, 0)[0].recall === undefined, "窗口 0 时不挂（没查过）");

// ---- 8. 目标解析：浏览器永远拿不到这些 ------------------------------------------------------
const t1 = resolveTarget({ HERMES_STUDIO_HINDSIGHT_URL: "http://mem.local:9999/" } as NodeJS.ProcessEnv, {});
check(t1.baseUrl === "http://mem.local:9999" && t1.source === "env", "env 优先且去掉尾斜杠");
const t2 = resolveTarget({} as NodeJS.ProcessEnv, { api_url: "http://127.0.0.1:7000", bank_id: "work" });
check(t2.baseUrl === "http://127.0.0.1:7000" && t2.bank === "work" && t2.source === "config", "config 次之");
const t3 = resolveTarget({} as NodeJS.ProcessEnv, {});
check(t3.baseUrl === "http://127.0.0.1:9177" && t3.bank === "hermes" && !t3.token, "默认 9177 / bank hermes / 无 token");

// ---- 9. 时刻显示 -------------------------------------------------------------------------
check(clockOf(null) === "—", "没有时刻显示 —");
check(/^\d{2}:\d{2}$/.test(clockOf(Date.parse("2026-12-06T05:30:00Z"))), "有时刻显示 HH:MM");

// ---- 10. 召回行的 SQL：category 必须先过滤 ---------------------------------------------------
// 旧写法 `kind='note' ... limit 800` 会先被 bg-done/压缩行占满，memory 行被挤出窗口；这条
// 用例把 40 条别的 note 排在更晚的位置，再要求 memory 行仍然在结果里。
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-units-"));
const store = new Store(path.join(dbDir, "store.sqlite"));
try {
  const now = Date.now();
  const wireText = "用户要求只读调研，不改任何代码、不提交、不动 live，并给出中文结论";
  store.appendNote("s-mem", { category: "memory", text: "recalled 1", items: [{ text: wireText }], createdAt: now });
  for (let i = 0; i < 40; i += 1) {
    store.appendNote(`s-bg-${i}`, { category: "bg-done", text: `bg ${i}`, createdAt: now + 1000 + i });
  }
  store.appendNote("s-old", { category: "memory", text: "old", items: [{ text: wireText }], createdAt: now - 8 * 86_400_000 });
  const notes = store.recentRecallNotes(now - 7 * 86_400_000, 5);
  check(notes.length === 1, "limit 先按 category 过滤：40 条 bg note 挤不掉 memory 行", String(notes.length));
  check(notes[0]?.items?.[0]?.text === wireText, "memory 行的 items 原样带出");
  check(notes[0]?.at === now, "at 取 created_at（不被折叠改写）");
} finally {
  store.close();
  fs.rmSync(dbDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f}`);
  process.exit(1);
}
