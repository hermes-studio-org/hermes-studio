// Activity / watches 单测（issue #157 P1a）。
//
// 守的是服务端路由规则，不起服务、不碰操作者数据（临时目录里的 Store）：
//   ① quiet hours 跨午夜、边界准确
//   ② watch 最小对象：按 key 幂等建、liveness 只更新状态、不自带调度
//   ③ progress digest 走服务端折叠 note、不进模型回合；chatDigest 关 / 全局关 / quiet 时丢弃
//   ④ attention 同指纹去重、quiet/snooze 推迟到窗口结束补一次、resolve/terminal 撤通知
//   ⑤ terminal 一次性摘要 + 写 note；结束后的迟到事件忽略
//   ⑥ 显式 reminder 单独命名空间：永不因全局关/watches off 被吞，quiet 只推迟一次
//
//   npx tsx scripts/qa/watch-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, type SessionRow } from "../../packages/server/src/store/store.ts";
import { WatchService, type WatchNotice } from "../../packages/server/src/watch/service.ts";
import { quietHoursActive, digestText } from "../../packages/server/src/watch/routing.ts";
import type { ProactivitySettings, ServerEvent } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const at = (h: number, m = 0, day = 19): number => new Date(2026, 11, day, h, m, 0, 0).getTime();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "watch-units-"));
const store = new Store(path.join(tmp, "test.sqlite"));
store.upsertSession({
  id: "s1", backend: "hermes" as SessionRow["backend"], acpSessionId: null, cwd: tmp,
  title: "watch-owner", status: "ready" as SessionRow["status"], pid: null,
  createdAt: 1, closedAt: null, archivedAt: null,
} as SessionRow);

let now = at(10, 0);
let proactivity: ProactivitySettings = { enabled: true, quietHours: { enabled: true, start: "22:00", end: "08:00" } };
const events: ServerEvent[] = [];
const notices: WatchNotice[] = [];
const dismissed: string[] = [];
const svc = new WatchService({
  store,
  emit: (e) => events.push(e),
  getProactivity: () => proactivity,
  publishNotice: (n) => notices.push(n),
  dismissNotice: (id) => dismissed.push(id),
  now: () => now,
  digestMs: 60_000,
});
const notes = (sid: string, category?: string): { seq: number; payload: Record<string, unknown> }[] =>
  store.messagesAfter(sid, 0, 500).filter((m) => m.kind === "note")
    .map((m) => ({ seq: m.seq, payload: m.payload as Record<string, unknown> }))
    .filter((n) => !category || n.payload.category === category);

// ---- ① quiet hours -------------------------------------------------------------------------
check("quiet 跨午夜：23:30 在窗口内", quietHoursActive(at(23, 30), proactivity.quietHours));
check("quiet 跨午夜：07:59 在窗口内", quietHoursActive(at(7, 59), proactivity.quietHours));
check("quiet 边界：08:00 已出窗", !quietHoursActive(at(8, 0), proactivity.quietHours));
check("quiet 边界：22:00 进窗", quietHoursActive(at(22, 0), proactivity.quietHours));
check("quiet：白天不在窗内", !quietHoursActive(at(12, 0), proactivity.quietHours));
check("quiet disabled → 永不静默", !quietHoursActive(at(23, 30), { enabled: false, start: "22:00", end: "08:00" }));
check("quiet 非跨午夜窗口", quietHoursActive(at(13, 30), { enabled: true, start: "13:00", end: "14:00" })
  && !quietHoursActive(at(14, 0), { enabled: true, start: "13:00", end: "14:00" }));

// ---- ② create / liveness -------------------------------------------------------------------
const created = svc.create({ title: "盯构建", key: "build-1", ownerSessionId: "s1", chatDigest: true, staleAfterMs: 1e12, escalateAfterMs: 1e12 });
const w1 = created.watch;
check("创建 watch：active / revision 1 / chatDigest", w1.state === "active" && w1.revision === 1 && w1.chatDigest === true);
const again = svc.create({ title: "重复建", key: "build-1" });
check("同 key 幂等返回同一个 watch", again.created === false && again.watch.id === w1.id && again.watch.title === "盯构建");
let res = svc.emitEvent(w1.id, { kind: "liveness", summary: "还活着", targets: [{ id: "ci", state: "running" }] });
check("liveness 更新状态 + revision 递增", res?.watch.revision === 2 && res?.watch.lastEventAt === now && res.watch.targets[0]?.id === "ci");
check("liveness：不通知、不写 note", notices.length === 0 && notes("s1").length === 0);
check("liveness 也记一条事件（有迹可循）", store.listWatchEvents(w1.id).some((e) => e.kind === "liveness"));

// ---- ③ progress digest ---------------------------------------------------------------------
res = svc.emitEvent(w1.id, { kind: "progress", progress: "3/10 步", summary: "跑到第 3 步" });
check("progress 更新 progress 字段", res?.watch.progress === "3/10 步");
svc.tick(now + 30_000);
check("digest 窗口未到 → 还不写 note", notes("s1", "watch-digest").length === 0);
svc.tick(now + 60_000);
let digests = notes("s1", "watch-digest");
check("digest 窗口到 → 服务端写一条折叠 note", digests.length === 1 && String(digests[0].payload.text).includes("3/10 步"));
check("digest note 的 category = watch-digest 且 hits=1", digests[0]?.payload.category === "watch-digest" && digests[0]?.payload.hits === 1);
check("digest 走 message 帧（不发模型回合）", events.some((e) => e.t === "message"));
// second window: folds into the same note (appendNote hits+1)
now += 120_000;
svc.emitEvent(w1.id, { kind: "progress", progress: "7/10 步" });
now += 60_000;
svc.tick(now);
digests = notes("s1", "watch-digest");
check("连续两窗各留一行（v0.60.0：每窗 digest ≤1，不再折叠进同一行）", digests.length === 2
  && String(digests[0].payload.text).includes("3/10 步") && String(digests[1].payload.text).includes("7/10 步"), JSON.stringify(digests));

// chatDigest=false: no note
const noDigest = svc.create({ title: "只进面板", ownerSessionId: "s1", chatDigest: false, staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
svc.emitEvent(noDigest.id, { kind: "progress", progress: "不该进聊天" });
now += 61_000;
svc.tick(now);
check("chatDigest=false → 不写 digest note", notes("s1", "watch-digest").length === 2);

// global off: no note
proactivity = { ...proactivity, enabled: false };
const offWatch = svc.create({ title: "全局关时", ownerSessionId: "s1", chatDigest: true, staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
svc.emitEvent(offWatch.id, { kind: "progress", progress: "关着不写" });
now += 61_000;
svc.tick(now);
check("全局 enabled=false → 不写 digest note（状态仍记录）", notes("s1", "watch-digest").length === 2
  && store.getWatch(offWatch.id)?.progress === "关着不写");
proactivity = { ...proactivity, enabled: true };

// quiet hours: digest dropped; next window carries latest state
const quietWatch = svc.create({ title: "静默窗", ownerSessionId: "s1", chatDigest: true, staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
now = at(23, 30);
svc.emitEvent(quietWatch.id, { kind: "progress", progress: "静默期间旧状态" });
now = at(23, 40);
svc.tick(now);
check("quiet hours → progress digest 排队不丢（窗口结束才发）", notes("s1", "watch-digest").length === 2);
now = at(8, 5, 20);
svc.emitEvent(quietWatch.id, { kind: "progress", progress: "出窗后最新状态" });
now = at(8, 7, 20);
svc.tick(now);
const lastDigest = notes("s1", "watch-digest").at(-1);
check("出窗下一窗带最新状态", String(lastDigest?.payload.text).includes("出窗后最新状态"), JSON.stringify(lastDigest));
check("digest 文案拼接", digestText(store.getWatch(quietWatch.id)!).includes("静默窗"));

// ---- ④ attention: dedupe / quiet / snooze / resolve ---------------------------------------
now = at(11, 0);
notices.length = 0;
res = svc.emitEvent(w1.id, { kind: "attention", fingerprint: "disk", summary: "磁盘只剩 3%" });
const attnRev = res?.watch.revision ?? 0;
check("attention 立即通知一次", notices.length === 1 && notices[0].kind === "watch_attention" && notices[0].activityId === `watch:${w1.id}:disk`);
check("attention 出现在 open attentions", res?.watch.attentions.some((a) => a.fingerprint === "disk" && a.notifiedAt === now));
const dup = svc.emitEvent(w1.id, { kind: "attention", fingerprint: "disk", summary: "磁盘只剩 3%" });
check("同指纹未解决前不重报、不涨 revision", dup?.deduped === true && dup?.watch.revision === attnRev && notices.length === 1);

// quiet hours defer attention until window end, exactly once
now = at(23, 30);
svc.emitEvent(w1.id, { kind: "attention", fingerprint: "net", summary: "网络掉了" });
check("quiet 内新 attention 不通知但记状态", notices.length === 1
  && store.getWatch(w1.id)!.attentions.some((a) => a.fingerprint === "net" && a.notifiedAt == null));
now = at(23, 45);
svc.tick(now);
check("quiet 期间 tick 仍不通知", notices.length === 1);
now = at(8, 0, 20);
svc.tick(now);
check("quiet 结束补一次（仅一次）", notices.length === 2 && notices[1].activityId === `watch:${w1.id}:net`);
svc.tick(at(8, 5, 20));
check("补发后不重复", notices.length === 2);

// resolve dismisses the notified activity
svc.resolveAttention(w1.id, "disk");
check("resolve → 撤掉已通知的卡", dismissed.includes(`watch:${w1.id}:disk`));
check("resolve → 从 open attentions 移除", !store.getWatch(w1.id)!.attentions.some((a) => a.fingerprint === "disk"));
check("未通知的 attention 撤卡不发 dismiss", !dismissed.includes(`watch:${w1.id}:net:${now}`));

// snooze holds a new attention until snooze ends
now = at(11, 0, 20);
const snz = svc.create({ title: "可暂停", ownerSessionId: "s1", staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
svc.snooze(snz.id, { minutes: 60 });
notices.length = 0;
svc.emitEvent(snz.id, { kind: "attention", fingerprint: "stall", summary: "卡住了" });
check("snooze 内不通知", notices.length === 0);
svc.tick(now + 30 * 60_000);
check("snooze 未到仍不通知", notices.length === 0);
svc.tick(now + 61 * 60_000);
check("snooze 结束补一次", notices.length === 1 && notices[0].activityId === `watch:${snz.id}:stall`);

// terminal resolves open attentions + writes one-time note
notices.length = 0;
now = at(11, 10, 20);
res = svc.emitEvent(snz.id, { kind: "terminal", summary: "终于好了" });
check("terminal → state done + summary", res?.watch.state === "done" && res?.watch.summary === "终于好了");
check("terminal → open attentions 清空", res?.watch.attentions.length === 0);
check("terminal → 撤掉已通知的 attention 卡", dismissed.includes(`watch:${snz.id}:stall`));
check("terminal → 写一条 watch-terminal note", notes("s1", "watch-terminal").at(-1)?.payload.text === "监督「可暂停」完成：终于好了");
const ignored = svc.emitEvent(snz.id, { kind: "progress", progress: "迟到" });
check("done 后的迟到事件被忽略", ignored?.ignored === true && (store.getWatch(snz.id)?.progress ?? "") !== "迟到");

// ---- ⑤ 显式 reminder 单独命名空间 ----------------------------------------------------------
proactivity = { ...proactivity, enabled: false };
notices.length = 0;
const beforeReminderNotes = notes("s1", "watch-reminder").length;
const rr = svc.createReminder({ text: "接孩子", ownerSessionId: "s1" });
now = at(12, 0, 20);
svc.tick(now);
check("全局 proactivity 关闭时显式 reminder 仍送达", notes("s1", "watch-reminder").length === beforeReminderNotes + 1
  && notices.some((n) => n.kind === "watch_reminder" && n.activityId === `reminder:${rr.id}`));
check("reminder 文案", notes("s1", "watch-reminder").at(-1)?.payload.text === "提醒：接孩子");
check("reminder 落库 deliveredAt", store.listReminders().find((r) => r.id === rr.id)?.deliveredAt === now);
proactivity = { ...proactivity, enabled: true };

// quiet hours reminder: deferred, then delivered once at window end
notices.length = 0;
const rq = svc.createReminder({ text: "夜里提醒", ownerSessionId: "s1" });
const deliveredBefore = store.listReminders().find((r) => r.id === rq.id)?.deliveredAt ?? null;
now = at(23, 50, 20);
svc.tick(now);
check("quiet 期间 reminder 不送达", (store.listReminders().find((r) => r.id === rq.id)?.deliveredAt ?? null) === deliveredBefore && !notices.some((n) => n.activityId === `reminder:${rq.id}`));
now = at(8, 1, 21);
svc.tick(now);
check("quiet 结束 reminder 补一次", (store.listReminders().find((r) => r.id === rq.id)?.deliveredAt ?? null) === now
  && notices.filter((n) => n.activityId === `reminder:${rq.id}`).length === 1);
svc.tick(at(8, 5, 21));
check("reminder 补一次后不重复", notices.filter((n) => n.activityId === `reminder:${rq.id}`).length === 1);

// ---- ⑥ 全局关时 terminal 不写 note，但状态照记 ---------------------------------------------
proactivity = { ...proactivity, enabled: false };
const offTerm = svc.create({ title: "关着结束", ownerSessionId: "s1", staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
const termNotes = notes("s1", "watch-terminal").length;
svc.emitEvent(offTerm.id, { kind: "terminal", summary: "结束" });
check("全局关：terminal 仍改状态但不写 note", store.getWatch(offTerm.id)?.state === "done"
  && notes("s1", "watch-terminal").length === termNotes);
proactivity = { ...proactivity, enabled: true };

// ---- ⑦ stop ---------------------------------------------------------------------------------
const st = svc.create({ title: "手动停", ownerSessionId: "s1", staleAfterMs: 1e12, escalateAfterMs: 1e12 }).watch;
svc.stop(st.id);
check("stop → state stopped + stoppedAt", store.getWatch(st.id)?.state === "stopped" && Boolean(store.getWatch(st.id)?.stoppedAt));
check("stopped 后事件忽略", svc.emitEvent(st.id, { kind: "liveness", summary: "x" })?.ignored === true);

svc.close();
store.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nwatch-units: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
