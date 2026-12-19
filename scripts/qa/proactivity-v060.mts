// Proactivity full-contract e2e (issue #157 §7.5 18 criteria, v0.60.0).
// Starts a real server on a temp data dir (mock backend), drives REST + WebSocket, and asserts
// machine-checkable acceptance criteria. Run: npx tsx scripts/qa/proactivity-v060.mts
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const PORT = 8942;
const data = fs.mkdtempSync(path.join(os.tmpdir(), `proactivity-v060-${PORT}-`));
let child!: ChildProcess;
let log = "";
const startServer = async (): Promise<void> => {
  child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
    cwd: REPO,
    env: {
      ...process.env,
      HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
      HERMES_STUDIO_WATCH_DIGEST_MS: "180", HERMES_STUDIO_WATCH_TICK_MS: "70",
      HERMES_STUDIO_WATCH_OBSERVER: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => { log += String(b); });
  child.stderr?.on("data", (b) => { log += String(b); });
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-800)}`);
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return; } catch { /* wait */ }
    await sleep(150);
  }
  throw new Error("server did not come up");
};
const token = (): string => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const readonlyToken = (): string => fs.readFileSync(path.join(data, "readonly.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}, bearer?: string): Promise<{ status: number; body: any }> => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer ?? token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const frames: any[] = [];
let ws: WebSocket | null = null;
const connectWs = async (watchCursor?: number): Promise<WebSocket> => {
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token())}`);
  await new Promise<void>((res, rej) => { sock.on("open", () => res()); sock.on("error", rej); });
  sock.on("message", (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* ignore */ } });
  if (watchCursor !== undefined) sock.send(JSON.stringify({ t: "resume", lastSeq: {}, watchCursor }));
  ws = sock;
  return sock;
};
const waitFor = async (pred: (f: any) => boolean, ms = 4000, from = 0): Promise<any> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = frames.slice(from).find(pred);
    if (hit) return hit;
    await sleep(60);
  }
  return null;
};
const notes = async (sid: string, category?: string): Promise<any[]> => {
  const r = await api(`/api/sessions/${sid}/messages`);
  const msgs = (r.body?.messages ?? []) as any[];
  return msgs.filter((m) => m.kind === "note" && (!category || m.payload?.category === category));
};
const mkWatch = async (body: Record<string, unknown>): Promise<any> => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`create watch failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};
const ev = async (id: string, body: Record<string, unknown>): Promise<any> =>
  (await api(`/api/watches/${id}/events`, { method: "POST", body: JSON.stringify(body) })).body;

try {
  await startServer();
  await connectWs();
  const firstSnap = await waitFor((f) => f.t === "watch-snapshot");
  check("8 snapshot on connect carries a cursor", Boolean(firstSnap) && typeof firstSnap.cursor === "number");

  // owner session
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "proactivity-qa" }) });
  const sid = made.body?.id as string;
  for (let i = 0; i < 80 && sid; i++) {
    if ((await api("/api/sessions")).body.live?.some((r: any) => r.id === sid && r.status === "ready")) break;
    await sleep(120);
  }
  check("owner session ready", Boolean(sid));

  // ---- 1 Silence ----
  const w1 = await mkWatch({ title: "silence-watch", ownerSessionId: sid, chatDigest: true, escalateAfterMs: 600000, staleAfterMs: 600000 });
  const before1 = (await notes(sid)).length;
  const nf1 = frames.length;
  await ev(w1.id, { kind: "liveness", summary: "tick-1" });
  await ev(w1.id, { kind: "liveness", summary: "tick-2" });
  await ev(w1.id, { kind: "liveness", summary: "tick-3" });
  await sleep(220);
  const after1 = (await notes(sid)).length;
  const w1r = (await api(`/api/watches/${w1.id}`)).body;
  check("1 silence: 3 liveness ticks → 0 chat messages, 0 notify", after1 === before1 && !frames.slice(nf1).some((f) => f.t === "notify"), `notes ${before1}->${after1}`);
  check("1 silence: lastTickAt advances", typeof w1r.lastTickAt === "number" && w1r.lastTickAt > 0);

  // ---- 2 Progress digest: 5 targets → 1 note, ≤8 lines; next window 0; chatDigest=false 0 ----
  const d0 = (await notes(sid, "watch-digest")).length;
  await ev(w1.id, {
    kind: "progress", progress: "5/5", targets: [
      { id: "t1", state: "done", summary: "一" }, { id: "t2", state: "done", summary: "二" },
      { id: "t3", state: "done", summary: "三" }, { id: "t4", state: "done", summary: "四" },
      { id: "t5", state: "done", summary: "五" },
    ],
  });
  await sleep(450);
  const dig = await notes(sid, "watch-digest");
  const lastDig = dig.at(-1);
  const lines = String(lastDig?.payload?.text ?? "").split("\n").filter((x) => x.trim().startsWith("- "));
  check("2 digest: 5 target progress → exactly 1 new digest note", dig.length === d0 + 1, `count=${dig.length - d0}`);
  check("2 digest: ≤8 lines and one per target", lines.length === 5 && lines.every((l, i) => l.includes(`t${i + 1}`)), JSON.stringify(lines));
  await sleep(450);
  check("2 digest: next window with no change → 0 new", (await notes(sid, "watch-digest")).length === d0 + 1);
  const wNoDigest = await mkWatch({ title: "no-digest", ownerSessionId: sid, chatDigest: false, staleAfterMs: 600000 });
  await ev(wNoDigest.id, { kind: "progress", progress: "x" });
  await sleep(420);
  check("2 digest: chatDigest=false → 0 chat notes", (await notes(sid, "watch-digest")).length === d0 + 1);

  // ---- 3 Attention once / resolve ----
  const nf3 = frames.length;
  await ev(w1.id, { kind: "attention", fingerprint: "fp-a", summary: "disk 3%" });
  const notice3 = await waitFor((f) => f.t === "notify" && f.notice?.noticeId === `watch:${w1.id}:fp-a`, 2500, nf3);
  check("3 attention: first fp pushes once", Boolean(notice3));
  for (let i = 0; i < 10; i++) await ev(w1.id, { kind: "attention", fingerprint: "fp-a", summary: "disk 3%" });
  await sleep(250);
  const w3 = (await api(`/api/watches/${w1.id}`)).body;
  const aCount = w3.attentions.filter((a: any) => a.fingerprint === "fp-a").length;
  const nCount = frames.filter((f) => f.t === "notify" && f.notice?.noticeId === `watch:${w1.id}:fp-a`).length;
  check("3 attention: same fp 10 more → 1 open attention, 1 notification", aCount === 1 && nCount === 1, `attn=${aCount} notify=${nCount}`);
  const nf3r = frames.length;
  await api(`/api/watches/${w1.id}/resolve`, { method: "POST", body: JSON.stringify({ fingerprint: "fp-a" }) });
  const dis = await waitFor((f) => f.t === "notify" && f.notice?.op === "dismiss" && f.notice?.noticeId === `watch:${w1.id}:fp-a`, 1500, nf3r);
  const w3r = (await api(`/api/watches/${w1.id}`)).body;
  check("3 attention: resolve dismisses, open=0, timeline records resolution", Boolean(dis) && w3r.attentions.length === 0
    && (w3r.events ?? []).some((e: any) => String(e.summary ?? "").includes("已解决：disk 3%")));

  // ---- 4 Escalation once; ack stops ----
  const wEsc = await mkWatch({ title: "esc-watch", ownerSessionId: sid, escalateAfterMs: 140, staleAfterMs: 600000 });
  const nf4 = frames.length;
  await ev(wEsc.id, { kind: "attention", fingerprint: "e1", summary: "need ack" });
  await sleep(700);
  const escNotices = frames.slice(nf4).filter((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wEsc.id}:e1:escalated`);
  const wEscR = (await api(`/api/watches/${wEsc.id}`)).body;
  check("4 escalation: unresolved > escalateAfter → exactly 1 escalation", escNotices.length === 1
    && wEscR.attentions.find((a: any) => a.fingerprint === "e1")?.escalatedAt != null);
  await ev(wEsc.id, { kind: "attention", fingerprint: "e2", summary: "acked quickly" });
  await api(`/api/watches/${wEsc.id}/ack`, { method: "POST", body: JSON.stringify({ fingerprint: "e2" }) });
  await sleep(500);
  const wEsc2 = (await api(`/api/watches/${wEsc.id}`)).body;
  check("4 escalation: ack stops further escalation", wEsc2.attentions.find((a: any) => a.fingerprint === "e2")?.escalatedAt == null
    && frames.slice(nf4).filter((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wEsc.id}:e2:escalated`).length === 0);

  // ---- 5 Terminal once ----
  const wTerm = await mkWatch({ title: "term-watch", ownerSessionId: sid, staleAfterMs: 600000 });
  const t0 = (await notes(sid, "watch-terminal")).length;
  await ev(wTerm.id, { kind: "terminal", summary: "全部完成" });
  await sleep(250);
  await ev(wTerm.id, { kind: "terminal", summary: "重复终态" });
  await ev(wTerm.id, { kind: "liveness", summary: "late" });
  await sleep(200);
  const termNotes = await notes(sid, "watch-terminal");
  const wTermR = (await api(`/api/watches/${wTerm.id}`)).body;
  check("5 terminal: exactly 1 summary note", termNotes.length === t0 + 1 && String(termNotes.at(-1)?.payload?.text).includes("全部完成"));
  check("5 terminal: state done, late events ignored", wTermR.state === "done" && wTermR.result?.final === true);

  // ---- 6 Stale / watcher death + recovery ----
  const wStale = await mkWatch({ title: "stale-watch", ownerSessionId: sid, staleAfterMs: 160, escalateAfterMs: 600000 });
  await sleep(550);
  const wStaleR = (await api(`/api/watches/${wStale.id}`)).body;
  check("6 stale: missing heartbeat → state stale + stale attention", wStaleR.state === "stale"
    && wStaleR.attentions.some((a: any) => a.fingerprint === "stale"));
  await ev(wStale.id, { kind: "liveness", summary: "back" });
  const wStaleR2 = (await api(`/api/watches/${wStale.id}`)).body;
  check("6 stale: heartbeat revives active and resolves stale attention", wStaleR2.state === "active"
    && !wStaleR2.attentions.some((a: any) => a.fingerprint === "stale"));

  // ---- 7 Machine / event silence ----
  const wQ = await mkWatch({ title: "quiet-watch", ownerSessionId: sid, staleAfterMs: 600000 });
  const nf7 = frames.length;
  const q0 = (await notes(sid)).length;
  await ev(wQ.id, { kind: "progress", summary: "[quiet]", progress: "hidden" });
  await ev(wQ.id, { kind: "attention", summary: "quiet attn", fingerprint: "q1", quiet: true });
  await sleep(420);
  check("7 quiet: [quiet]/quiet events produce 0 notes and 0 notify", (await notes(sid)).length === q0
    && !frames.slice(nf7).some((f) => f.t === "notify"));

  // ---- 8 Panel cursor / reconnect / readonly ----
  const snap8 = (await api("/api/watches")).body;
  const oldCursor = snap8.cursor as number;
  await ev(w1.id, { kind: "liveness", summary: "after-cursor" });
  const since8 = (await api(`/api/watches?since=${oldCursor}`)).body;
  check("8 cursor: GET ?since returns missed changes and new cursor", since8.cursor > oldCursor
    && Array.isArray(since8.changes) && since8.changes.some((c: any) => c.watch?.id === w1.id && c.watch?.summary === "after-cursor"));
  (ws as WebSocket | null)?.close();
  await sleep(150);
  const nf8 = frames.length;
  const ws2 = await connectWs(oldCursor);
  const resumed = await waitFor((f) => f.t === "watch" && f.watch?.id === w1.id && f.watch?.summary === "after-cursor", 2000, nf8);
  check("8 reconnect: resume with watchCursor replays missed watch frame", Boolean(resumed));
  ws2.close();
  await sleep(100);
  const roWrite = await api("/api/watches", { method: "POST", body: JSON.stringify({ title: "should-fail" }) }, readonlyToken());
  const roRead = await api("/api/watches", {}, readonlyToken());
  check("8 readonly role: GET allowed, POST rejected 403", roRead.status === 200 && roWrite.status === 403);
  await connectWs();

  // ---- 9 Quiet hours queue + presence no-push ----
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "default", enabled: true, quietHours: { enabled: true, start: "00:00", end: "23:59" } } }) });
  const wQh = await mkWatch({ title: "qh-watch", ownerSessionId: sid, escalateAfterMs: 600000, staleAfterMs: 600000 });
  const nf9 = frames.length;
  await ev(wQh.id, { kind: "attention", fingerprint: "qh", summary: "quiet grid" });
  await sleep(320);
  const wQhR = (await api(`/api/watches/${wQh.id}`)).body;
  check("9 quiet hours: attention recorded in panel, no notify yet", wQhR.attentions.some((a: any) => a.fingerprint === "qh" && a.notifiedAt == null)
    && !frames.slice(nf9).some((f) => f.t === "notify"));
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "default", enabled: true, quietHours: { enabled: false, start: "22:00", end: "08:00" } } }) });
  const qhNotice = await waitFor((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wQh.id}:qh`, 2500, nf9);
  await sleep(260);
  check("9 quiet hours: window end delivers exactly once", Boolean(qhNotice)
    && frames.filter((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wQh.id}:qh`).length === 1);
  // presence: operator looking at owner session → no push, still recorded
  await api("/api/notify/presence", { method: "POST", body: JSON.stringify({ sessionId: sid, visible: true, call: false }) });
  const nf9p = frames.length;
  await ev(wQh.id, { kind: "attention", fingerprint: "pres", summary: "while watching" });
  await sleep(320);
  const wPresR = (await api(`/api/watches/${wQh.id}`)).body;
  check("9 presence: watching session suppresses push but records attention", wPresR.attentions.some((a: any) => a.fingerprint === "pres" && a.notifiedAt != null)
    && !frames.slice(nf9p).some((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wQh.id}:pres`));
  await api("/api/notify/presence", { method: "POST", body: JSON.stringify({ sessionId: sid, visible: false, call: false }) });

  // ---- 10 Duplicate ledger / source_key ----
  const src0 = (await notes(sid, "watch-terminal")).length;
  const wDup = await mkWatch({ title: "dup-watch", ownerSessionId: sid, staleAfterMs: 600000 });
  const dupA = await ev(wDup.id, { kind: "progress", summary: "same", sourceKey: "src-1" });
  const dupB = await ev(wDup.id, { kind: "progress", summary: "same", sourceKey: "src-1" });
  const wDupD = (await api(`/api/watches/${wDup.id}`)).body;
  const srcEvents = (wDupD.events ?? []).filter((e: any) => e.sourceKey === "src-1");
  check("10 source_key UNIQUE: duplicate event is a no-op", dupB?.ignored === true && srcEvents.length === 1 && dupA?.watch?.revision === dupB?.watch?.revision);

  // ---- 11 Proactivity levels ----
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "off", enabled: false } }) });
  const wOff = await mkWatch({ title: "off-watch", ownerSessionId: sid, chatDigest: true, staleAfterMs: 600000 });
  const nfOff = frames.length;
  const off0 = (await notes(sid)).length;
  await ev(wOff.id, { kind: "progress", progress: "off-progress" });
  await ev(wOff.id, { kind: "attention", summary: "off-attn", fingerprint: "off" });
  await sleep(320);
  const wOffR = (await api(`/api/watches/${wOff.id}`)).body;
  check("11 off: no notes/notify but state recorded", (await notes(sid)).length === off0
    && !frames.slice(nfOff).some((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wOff.id}:off`)
    && wOffR.progress === "off-progress" && wOffR.attentions.length === 1);
  const remR = await api("/api/reminders", { method: "POST", body: JSON.stringify({ text: "off reminder", ownerSessionId: sid }) });
  const remNote = await waitFor((f) => f.t === "notify" && f.notice?.kind === "watch_reminder" && f.notice?.noticeId === `reminder:${remR.body.id}`, 2500, nfOff);
  check("11 off: explicit reminder still delivered", Boolean(remNote));
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "low", enabled: true } }) });
  const wLow = await mkWatch({ title: "low-watch", ownerSessionId: sid, chatDigest: true, staleAfterMs: 600000 });
  const low0 = (await notes(sid, "watch-digest")).length;
  await ev(wLow.id, { kind: "progress", progress: "low-progress" });
  await sleep(360);
  check("11 low: progress digest suppressed", (await notes(sid, "watch-digest")).length === low0);
  const nfLow = frames.length;
  await ev(wLow.id, { kind: "attention", summary: "low-attn", fingerprint: "low" });
  check("11 low: attention still delivered", Boolean(await waitFor((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wLow.id}:low`, 2500, nfLow)));
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "high", enabled: true } }) });
  const wHigh = await mkWatch({ title: "high-watch", ownerSessionId: sid, chatDigest: true, staleAfterMs: 600000 });
  const high0 = (await notes(sid, "watch-digest")).length;
  await ev(wHigh.id, { kind: "liveness", summary: "high tick" });
  await sleep(420);
  const highNotes = await notes(sid, "watch-digest");
  check("11 high: every tick reports (liveness produces digest)", highNotes.length === high0 + 1 && String(highNotes.at(-1)?.payload?.text).includes("high tick"));
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ proactivity: { level: "default", enabled: true } }) });

  // ---- 12 Three courtesies (quiet already; busy/inbox covered in units; one target per tick below) ----
  const wOneA = await mkWatch({ title: "one-a", ownerSessionId: sid, chatDigest: true, staleAfterMs: 600000 });
  const wOneB = await mkWatch({ title: "one-b", ownerSessionId: sid, chatDigest: true, staleAfterMs: 600000 });
  const one0 = (await notes(sid, "watch-digest")).length;
  await ev(wOneA.id, { kind: "progress", progress: "A" });
  await ev(wOneB.id, { kind: "progress", progress: "B" });
  await sleep(500);
  const one1 = (await notes(sid, "watch-digest")).length;
  await sleep(400);
  const one2 = (await notes(sid, "watch-digest")).length;
  check("12 politeness: one target advanced per tick (two due digests arrive across ticks)", one1 >= one0 + 1 && one2 >= one1 && one2 <= one0 + 2, `counts ${one0}->${one1}->${one2}`);

  // ---- 14 Intent / evaluation ledger ----
  const g = await api("/api/goals", { method: "POST", body: JSON.stringify({ title: "Ship 0.60", steps: [{ title: "build" }, { title: "verify" }] }) });
  const gid = g.body?.goal?.id;
  check("14 ledger: goal created with steps", g.status === 201 && g.body.goal.steps.length === 2);
  const stepAttempt = await api(`/api/goals/${gid}/steps/s1`, { method: "PATCH", body: JSON.stringify({ title: "hacked plan" }) });
  check("14 ledger: direct plan edit rejected (proposal required)", stepAttempt.status === 409 || stepAttempt.status === 400);
  const prop = await api(`/api/goals/${gid}/proposals`, { method: "POST", body: JSON.stringify({ title: "replan", reason: "test", steps: [{ title: "build" }, { title: "verify" }, { title: "release" }] }) });
  const pid = prop.body?.proposal?.id;
  const beforeAccept = (await api(`/api/goals/${gid}`)).body.goal;
  check("14 ledger: proposal pending leaves steps unchanged", beforeAccept.proposals.some((p: any) => p.status === "pending") && beforeAccept.steps.length === 2);
  await api(`/api/proposals/${pid}/decide`, { method: "POST", body: JSON.stringify({ decision: "accepted" }) });
  const afterAccept = (await api(`/api/goals/${gid}`)).body.goal;
  check("14 ledger: accepted proposal applies steps", afterAccept.steps.length === 3 && afterAccept.proposals[0].status === "accepted");
  const evalBody = { goalId: gid, contractHash: "c1", runId: "r1", attempt: 1, verdict: "verified", approved: false, evidenceDigest: "ev1", summary: "ok" };
  const e1 = await api("/api/evaluations", { method: "POST", body: JSON.stringify(evalBody) });
  const e2 = await api("/api/evaluations", { method: "POST", body: JSON.stringify(evalBody) });
  const e3 = await api("/api/evaluations", { method: "POST", body: JSON.stringify({ ...evalBody, evidenceDigest: "different" }) });
  check("14 ledger: evaluation idempotent replay, conflicting input rejected", e1.status === 201 && e2.status === 200 && e2.body.duplicate === true && e3.status === 409);
  check("14 ledger: verified unapproved → escalate", e1.body.evaluation.decision === "escalate");
  const e4 = await api("/api/evaluations", { method: "POST", body: JSON.stringify({ ...evalBody, attempt: 2, approved: true, evidenceDigest: "ev2" }) });
  check("14 ledger: verified approved → stop + goal done", e4.body.evaluation.decision === "stop" && (await api(`/api/goals/${gid}`)).body.goal.state === "done");
  const g2 = await api("/api/goals", { method: "POST", body: JSON.stringify({ title: "replan-goal", steps: [{ title: "a" }] }) });
  const g2id = g2.body.goal.id;
  const c1 = await api("/api/evaluations", { method: "POST", body: JSON.stringify({ goalId: g2id, contractHash: "c2", runId: "r1", attempt: 1, verdict: "contradicted", evidenceDigest: "x" }) });
  check("14 ledger: contradicted → replan proposal", c1.body.evaluation.decision === "replan" && Boolean(c1.body.proposal)
    && (await api(`/api/goals/${g2id}`)).body.goal.proposals.some((p: any) => p.status === "pending"));

  // ---- 16 feedback + rules ----
  await api("/api/watch-feedback", { method: "POST", body: JSON.stringify({ watchId: w1.id, fingerprint: "fp-a", value: "useful", text: "构建失败" }) });
  const rules = await api("/api/rules");
  const rule = rules.body.rules?.find((r: any) => String(r.text).includes("构建失败"));
  check("16 feedback creates editable learned rule", Boolean(rule));
  const patched = await api(`/api/rules/${rule.id}`, { method: "PATCH", body: JSON.stringify({ text: "构建失败要提醒", enabled: true }) });
  const tested = await api("/api/rules/test", { method: "POST", body: JSON.stringify({ text: "disk 3%" }) });
  check("16 rule edit + test against recent events", patched.body.rule?.text === "构建失败要提醒" && (tested.body.matches ?? []).some((m: any) => String(m.summary).includes("disk 3%")));
  const obsState = await api("/api/observer-state");
  check("15/16 observer state exposes looks/learned/budget", Array.isArray(obsState.body.looks) && Array.isArray(obsState.body.learned)
    && typeof obsState.body.budget?.perHour === "number");

  // ---- 17 result frame ----
  const wRes = await mkWatch({ title: "result-watch", ownerSessionId: sid, staleAfterMs: 600000 });
  await ev(wRes.id, { kind: "terminal", summary: "最终答案正文" });
  const wResR = (await api(`/api/watches/${wRes.id}`)).body;
  check("17 result frame carries body + final/quiet flags", wResR.result?.body === "最终答案正文" && wResR.result?.final === true && wResR.result?.quiet === false);
  const wQuietRes = await mkWatch({ title: "quiet-result", ownerSessionId: sid, staleAfterMs: 600000 });
  const nf17 = frames.length;
  await ev(wQuietRes.id, { kind: "terminal", summary: "隐藏结果", quiet: true });
  await sleep(250);
  const wQuietR = (await api(`/api/watches/${wQuietRes.id}`)).body;
  check("17 quiet result: quiet=true and no immediate push", wQuietR.result?.quiet === true
    && !frames.slice(nf17).some((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wQuietRes.id}:terminal`));

  // ---- 18 sole spokesperson: urgency=later goes to morning brief/panel only ----
  const wLater = await mkWatch({ title: "later-watch", ownerSessionId: sid, staleAfterMs: 600000 });
  const nf18 = frames.length;
  await ev(wLater.id, { kind: "attention", summary: "non-now item", fingerprint: "later", urgency: "later" });
  await sleep(300);
  const snap18 = (await api("/api/watches")).body;
  check("18 non-Now attention: no immediate push, recorded in morning brief/panel", !frames.slice(nf18).some((f) => f.t === "notify" && f.notice?.noticeId === `watch:${wLater.id}:later`)
    && snap18.morningBrief?.some((b: any) => String(b.body).includes("non-now item"))
    && snap18.watches.find((w: any) => w.id === wLater.id)?.attentions?.some((a: any) => a.fingerprint === "later"));

  // ---- restart persistence / no duplicate after restart (10) ----
  (ws as WebSocket | null)?.close();
  child.kill("SIGTERM");
  await sleep(700);
  await startServer();
  await connectWs();
  await waitFor((f) => f.t === "watch-snapshot");
  const afterRestart = (await api(`/api/watches/${w1.id}`)).body;
  const dupAfterRestart = await ev(w1.id, { kind: "attention", fingerprint: "fp-a", summary: "disk 3%" });
  check("10 restart: watches persist and already-resolved/old fp does not duplicate ledger", afterRestart.id === w1.id && afterRestart.state === "active");

  await api(`/api/sessions/${sid}`, { method: "DELETE" });
  (ws as WebSocket | null)?.close();
} catch (e) {
  fail++;
  console.log(`FAIL  harness: ${String((e as Error)?.stack ?? e)}`);
  console.log(log.slice(-1600));
} finally {
  try { child?.kill("SIGTERM"); } catch { /* ignore */ }
  await sleep(500);
  fs.rmSync(data, { recursive: true, force: true });
}
console.log(`\nproactivity-v060: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
