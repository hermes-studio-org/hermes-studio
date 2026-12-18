// Activity / watches API 端到端（issue #157 P1a），起一个临时数据目录的真服务：
//   ① WS 连接即收到 watch-snapshot
//   ② POST /api/watches 幂等（key）+ GET 列表/详情
//   ③ liveness 只推 watch 帧；progress 折成会话里的 note（服务端写，不进模型回合）
//   ④ attention：立即通知（web notify 帧 + notify events）、同指纹不重报
//   ⑤ quiet hours：attention 推迟，窗口结束补一次
//   ⑥ 全局开关关闭：显式 reminder 仍送达（note + notify）；terminal 写一次性 note 并清 attention
//   ⑦ 详情 events、停止后迟到事件被忽略
//
//   npx tsx scripts/qa/watch-api-e2e.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const PORT = 8937;
const data = fs.mkdtempSync(path.join(os.tmpdir(), `watch-api-e2e-${PORT}-`));
const child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
  cwd: REPO,
  env: {
    ...process.env,
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_WATCH_DIGEST_MS: "300", HERMES_STUDIO_WATCH_TICK_MS: "120",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (b) => { log += String(b); });
child.stderr.on("data", (b) => { log += String(b); });
const token = (): string => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const frames: any[] = [];
const waitFor = async (pred: (f: any) => boolean, ms = 5000, from = 0): Promise<any> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = frames.slice(from).find(pred);
    if (hit) return hit;
    await sleep(80);
  }
  return null;
};

try {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-800)}`);
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) break; } catch { /* not up */ }
    await sleep(200);
  }
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token())}`);
  await new Promise<void>((res, rej) => { ws.on("open", () => res()); ws.on("error", rej); });
  ws.on("message", (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* ignore */ } });
  check("连接即收到 watch-snapshot", Boolean(await waitFor((f) => f.t === "watch-snapshot")));

  // owner session (mock backend): only needed so the server-side note has a real session to land in.
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "watch-qa" }) });
  const sid = made.body?.id as string | undefined;
  for (let i = 0; i < 80 && sid; i++) {
    if ((await api("/api/sessions")).body.live?.some((r: any) => r.id === sid && r.status === "ready")) break;
    await sleep(150);
  }
  check("owner 会话就绪（mock）", Boolean(sid));

  // ---- ② create idempotent + snapshot/detail ----
  const created = await api("/api/watches", { method: "POST", body: JSON.stringify({ title: "API 监督", ownerSessionId: sid, chatDigest: true, key: "qa-w1" }) });
  const w = created.body?.watch;
  check("POST /api/watches → 201 + active", created.status === 201 && w?.state === "active" && w?.revision === 1);
  const again = await api("/api/watches", { method: "POST", body: JSON.stringify({ title: "另一个", key: "qa-w1" }) });
  check("同 key 再次 POST → 200 复用同一个 watch", again.status === 200 && again.body?.watch?.id === w?.id && again.body?.created === false);
  const snap = await api("/api/watches");
  check("GET /api/watches 快照含 watch + proactivity", snap.body?.watches?.some((x: any) => x.id === w?.id) && snap.body?.proactivity?.enabled === true);
  check("WS 收到 watch 帧", Boolean(await waitFor((f) => f.t === "watch" && f.watch?.id === w?.id)));

  // ---- ③ liveness + progress digest ----
  const live = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "liveness", summary: "还在跑" }) });
  check("liveness 返回更新后的 watch（revision 递增）", live.status === 200 && live.body?.watch?.revision >= 2 && live.body?.watch?.summary === "还在跑");
  const fromProgress = frames.length;
  const prog = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "progress", progress: "60% 完成" }) });
  check("progress 更新 progress", prog.status === 200 && prog.body?.watch?.progress === "60% 完成");
  await sleep(650);
  const msgs = await api(`/api/sessions/${sid}/messages`);
  const note = (msgs.body?.messages ?? []).find((m: any) => m.kind === "note" && m.payload?.category === "watch-digest");
  check("progress 折成会话里的 watch-digest note（含 60%）", Boolean(note) && String(note?.payload?.text).includes("60% 完成"), JSON.stringify(note)?.slice(0, 200));
  check("digest 以 message 帧推到页面（不是模型回合）", Boolean(await waitFor((f) => f.t === "message" && f.message?.payload?.category === "watch-digest", 1500, fromProgress)));
  const modelTurns = (msgs.body?.messages ?? []).filter((m: any) => m.kind === "agent" || m.kind === "user");
  check("进度 digest 没有唤起模型回合（会话无 agent/user 行）", modelTurns.length === 0, `rows=${modelTurns.length}`);

  // ---- ④ attention: web notify + notify events + dedupe ----
  const fromAttn = frames.length;
  const attn = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "attention", fingerprint: "fail-1", summary: "构建挂在第 3 步" }) });
  check("attention 出现在 open attentions", attn.status === 200 && attn.body?.watch?.attentions?.some((a: any) => a.fingerprint === "fail-1"));
  const notice = await waitFor((f) => f.t === "notify" && f.notice?.kind === "watch_attention" && f.notice?.noticeId === `watch:${w.id}:fail-1`, 2500, fromAttn);
  check("attention 立即推 web notify 帧", Boolean(notice), JSON.stringify(frames.slice(fromAttn).filter((f) => f.t === "notify")).slice(0, 300));
  const evs = await api("/api/notify/events");
  const act = (evs.body?.events ?? evs.body?.activities ?? []).find((e: any) => e.activity?.activityId === `watch:${w.id}:fail-1` || e.activityId === `watch:${w.id}:fail-1`);
  check("notify 中心有 watch_attention activity", Boolean(act) && (act.activity?.kind ?? act.kind) === "watch_attention", JSON.stringify(act ?? evs.body)?.slice(0, 200));
  const dup = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "attention", fingerprint: "fail-1", summary: "构建挂在第 3 步" }) });
  check("同指纹不重报", dup.status === 200 && dup.body?.deduped === true);

  // ---- ⑤ quiet hours: attention deferred, delivered once at window end ----
  const putQ = await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { enabled: true, quietHours: { enabled: true, start: "00:00", end: "23:59" } } }) });
  check("PUT /api/settings 保存 quietHours", putQ.status === 200 && putQ.body?.proactivity?.quietHours?.enabled === true);
  const fromQuiet = frames.length;
  await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "attention", fingerprint: "quiet-1", summary: "静默期间的事" }) });
  await sleep(500);
  check("quiet 内不推 notify", !frames.slice(fromQuiet).some((f) => f.t === "notify" && f.notice?.noticeId === `watch:${w.id}:quiet-1`));
  const openNow = await api(`/api/watches/${w.id}`);
  check("quiet 内 attention 仍是 open、未标已通知", openNow.body?.attentions?.some((a: any) => a.fingerprint === "quiet-1" && a.notifiedAt == null));
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { enabled: true, quietHours: { enabled: false, start: "22:00", end: "08:00" } } }) });
  const quietNotice = await waitFor((f) => f.t === "notify" && f.notice?.noticeId === `watch:${w.id}:quiet-1`, 2500, fromQuiet);
  check("quiet 结束补一次 notify", Boolean(quietNotice));
  await sleep(400);
  check("补发仅一次", frames.filter((f) => f.t === "notify" && f.notice?.noticeId === `watch:${w.id}:quiet-1`).length === 1);

  // ---- ⑥ global off: reminder still delivered; terminal writes note & clears attentions ----
  const off = await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { enabled: false } }) });
  check("全局 proactivity 关", off.status === 200 && off.body?.proactivity?.enabled === false);
  const fromRem = frames.length;
  const rem = await api("/api/reminders", { method: "POST", body: JSON.stringify({ text: "喝水", ownerSessionId: sid }) });
  check("POST /api/reminders → 201", rem.status === 201 && typeof rem.body?.id === "string");
  const remNote = await waitFor((f) => f.t === "notify" && f.notice?.kind === "watch_reminder" && f.notice?.noticeId === `reminder:${rem.body?.id}`, 2500, fromRem);
  check("全局关时 reminder 仍推 notify", Boolean(remNote));
  const msgs2 = await api(`/api/sessions/${sid}/messages`);
  check("全局关时 reminder 仍写会话 note", (msgs2.body?.messages ?? []).some((m: any) => m.kind === "note" && m.payload?.category === "watch-reminder" && m.payload?.text === "提醒：喝水"));

  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { enabled: true } }) });
  const fromTerm = frames.length;
  const term = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "terminal", summary: "全部跑完" }) });
  check("terminal → state done、attentions 清空", term.status === 200 && term.body?.watch?.state === "done" && term.body?.watch?.attentions?.length === 0);
  check("terminal 写一次性 note", (await api(`/api/sessions/${sid}/messages`)).body?.messages?.some((m: any) => m.kind === "note" && m.payload?.category === "watch-terminal" && String(m.payload?.text).includes("全部跑完")));
  check("terminal 触发 notify 撤卡（dismiss frame）", Boolean(await waitFor((f) => f.t === "notify" && f.notice?.op === "dismiss" && f.notice?.noticeId === `watch:${w.id}:fail-1`, 2000, fromTerm)));
  const late = await api(`/api/watches/${w.id}/events`, { method: "POST", body: JSON.stringify({ kind: "progress", progress: "迟到" }) });
  check("done 后迟到事件 ignored", late.status === 200 && late.body?.ignored === true);

  // ---- ⑦ detail events + stop ----
  const detail = await api(`/api/watches/${w.id}`);
  check("详情带 events 轨迹", Array.isArray(detail.body?.events) && detail.body.events.some((e: any) => e.kind === "terminal"));
  const w2 = (await api("/api/watches", { method: "POST", body: JSON.stringify({ title: "待停止" }) })).body?.watch;
  const stopped = await api(`/api/watches/${w2.id}/stop`, { method: "POST", body: JSON.stringify({}) });
  check("stop → stopped", stopped.status === 200 && stopped.body?.state === "stopped");
  const s2 = await api(`/api/watches/${w2.id}/events`, { method: "POST", body: JSON.stringify({ kind: "liveness" }) });
  check("stopped 后事件 ignored", s2.body?.ignored === true);

  // snooze + PATCH chatDigest + reminder list
  const snoozed = await api(`/api/watches/${w2.id}/snooze`, { method: "POST", body: JSON.stringify({ minutes: 30 }) });
  check("snooze 写入 snoozeUntil", snoozed.status === 200 && typeof snoozed.body?.snoozeUntil === "number" && snoozed.body.snoozeUntil > Date.now());
  const w3 = (await api("/api/watches", { method: "POST", body: JSON.stringify({ title: "改 chatDigest" }) })).body?.watch;
  const pat = await api(`/api/watches/${w3.id}`, { method: "PATCH", body: JSON.stringify({ chatDigest: true }) });
  check("PATCH chatDigest", pat.status === 200 && pat.body?.chatDigest === true);
  const rems = await api("/api/reminders");
  check("GET /api/reminders 含已送达记录", rems.body?.reminders?.some((r: any) => r.id === rem.body?.id && r.deliveredAt != null));

  // cleanup
  await api(`/api/sessions/${sid}`, { method: "DELETE" });
  ws.close();
} catch (e) {
  fail++;
  console.log(`FAIL  harness: ${String((e as Error)?.stack ?? e)}`);
  console.log(log.slice(-1200));
} finally {
  child.kill("SIGTERM");
  await sleep(800);
  fs.rmSync(data, { recursive: true, force: true });
}
console.log(`\nwatch-api-e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
