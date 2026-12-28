// Issue #179 Studio UI acceptance — structured compaction status.
//
// Three layers, all against the real code (no hand-rolled imitation):
//   1. the server parser (`compactionOf`): strict contract, malformed/missing → old text path;
//   2. the client store (`cockpit.apply`): one in-place row per compaction id, duplicate frames
//      idempotent, attach snapshot re-seeds exactly one row, legacy frames untouched;
//   3. the live server + mock ACP agent: field pass-through to the `status` event, same id across
//      phases, replay dedupe, reconnect snapshot, legacy compatibility.
//
//   npx tsx scripts/qa/compaction-status.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { compactionOf } from "../../packages/server/src/acp/session-manager.ts";
import { compactionStatusLine, formatCompactionDuration } from "../../packages/web/src/compaction.ts";
import type { CompactionStatus } from "../../packages/shared/src/index.ts";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const PORT = Number(process.env.COMPACTION_SWEEP_PORT ?? 8943);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const frame = (compaction: unknown, text = "🗜️ Compacting context", statusKind: string | undefined = "compaction") => ({
  sessionUpdate: "agent_thought_chunk",
  _meta: { hermes: { kind: "status", statusKind, text, compaction } },
  content: { type: "text", text: "" },
});
const base = (over: Partial<CompactionStatus> = {}): CompactionStatus => ({
  id: "cmp-1", phase: "started", method: "native_inline", fallbackReason: null,
  elapsedMs: 0, adopted: false, retained: null, retryable: null, ...over,
});

// ── 1. parser ──────────────────────────────────────────────────────────────────────────────────
console.log("\n[1] server parser: strict contract, malformed → null (old path)");
{
  const ok = compactionOf(frame(base()) as never);
  check("a complete valid object parses to the contract", ok != null && ok.id === "cmp-1" && ok.phase === "started"
    && ok.method === "native_inline" && ok.fallbackReason === null && ok.elapsedMs === 0
    && ok.adopted === false && ok.retained === null && ok.retryable === null, JSON.stringify(ok));
  check("all four methods parse", ["native_inline", "native_checkpoint", "local_summary", "prepared_summary"]
    .every((m) => compactionOf(frame(base({ method: m as CompactionStatus["method"] })) as never)?.method === m));
  check("all seven phases parse", ["started", "waiting", "fallback", "completed", "resumed", "failed", "cancelled"]
    .every((p) => compactionOf(frame(base({ phase: p as CompactionStatus["phase"] })) as never)?.phase === p));
  check("fallbackReason string survives", compactionOf(frame(base({ phase: "fallback", fallbackReason: "checkpoint timeout" })) as never)?.fallbackReason === "checkpoint timeout");
  check("retained + retryable survive", (() => {
    const c = compactionOf(frame(base({ phase: "failed", retained: "new_input", retryable: true })) as never);
    return c?.retained === "new_input" && c?.retryable === true;
  })());
  check("adopted=true only survives on completed (sanitised elsewhere)",
    compactionOf(frame(base({ phase: "completed", adopted: true })) as never)?.adopted === true
    && compactionOf(frame(base({ phase: "started", adopted: true })) as never)?.adopted === false
    && compactionOf(frame(base({ phase: "resumed", adopted: true })) as never)?.adopted === false);

  const missing = ["id", "phase", "method", "fallbackReason", "elapsedMs", "adopted", "retained", "retryable"];
  for (const key of missing) {
    const c = { ...base() } as Record<string, unknown>;
    delete c[key];
    check(`missing ${key} → null (falls back to old text path)`, compactionOf(frame(c) as never) === null);
  }
  check("invalid phase → null", compactionOf(frame(base({ phase: "bogus" as never })) as never) === null);
  check("invalid method → null", compactionOf(frame(base({ method: "magic" as never })) as never) === null);
  check("negative / non-numeric elapsedMs → null", compactionOf(frame(base({ elapsedMs: -1 })) as never) === null
    && compactionOf(frame(base({ elapsedMs: "12" as never })) as never) === null);
  check("non-boolean adopted → null", compactionOf(frame(base({ adopted: "yes" as never })) as never) === null);
  check("invalid retained → null", compactionOf(frame(base({ retained: "everything" as never })) as never) === null);
  check("non-boolean retryable → null", compactionOf(frame(base({ retryable: "yes" as never })) as never) === null);
  check("no compaction object → null (legacy frame)", compactionOf({
    sessionUpdate: "agent_thought_chunk",
    _meta: { hermes: { kind: "status", statusKind: "compacting", text: "🗜️ Compacting context" } },
  } as never) === null);
  check("non-status carrier kind → null", compactionOf({
    sessionUpdate: "agent_thought_chunk",
    _meta: { hermes: { kind: "background", text: "x", compaction: base() } },
  } as never) === null);
}

// ── 2. client state store ──────────────────────────────────────────────────────────────────────
console.log("\n[2] client store: one in-place row per id, idempotent, reconnect snapshot");
{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).window ??= { setTimeout, clearTimeout, addEventListener: () => {} };
  const { cockpit } = await import("../../packages/web/src/state.ts");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const store = cockpit as any;
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }] } as never);
  store.setActive("s1");
  const view = () => store.byId.get("s1");
  const notes = () => view().notes as Array<{ key: string; kind?: string; text: string; at: number; compaction?: CompactionStatus; compactionAt?: number }>;

  // legacy frame still follows the old path
  store.apply({ t: "status", sessionId: "s1", text: "🗜️ Compacting context", statusKind: "compacting" } as never);
  store.apply({ t: "status", sessionId: "s1", text: "🗜️ still summarizing", statusKind: "compacting" } as never);
  check("legacy frame (no compaction) still coalesces by statusKind", notes().length === 1 && notes()[0].text === "🗜️ still summarizing"
    && notes()[0].compaction === undefined, JSON.stringify(notes().map((n) => n.text)));

  const ev = (phase: CompactionStatus["phase"], over: Partial<CompactionStatus> = {}) => ({
    t: "status", sessionId: "s1", text: "agent sentence", statusKind: "compaction",
    compaction: base({ id: "cmp-native", phase, ...over }),
  });
  store.apply(ev("started") as never);
  const first = notes().find((n) => n.compaction?.id === "cmp-native");
  check("structured event adds one compaction row with its fields", Boolean(first)
    && first?.compaction?.phase === "started" && first?.compaction?.method === "native_inline",
    JSON.stringify(first?.compaction ?? null));
  const key0 = first?.key, at0 = first?.at;

  store.apply(ev("waiting", { elapsedMs: 1200 }) as never);
  check("same id next phase UPDATES the same row (no second row)", notes().filter((n) => n.compaction?.id === "cmp-native").length === 1
    && notes().find((n) => n.compaction?.id === "cmp-native")?.compaction?.phase === "waiting");
  check("the row keeps its key and original clock (position + started-at)", notes().find((n) => n.compaction?.id === "cmp-native")?.key === key0
    && notes().find((n) => n.compaction?.id === "cmp-native")?.at === at0);

  const snap = JSON.stringify(notes().find((n) => n.compaction?.id === "cmp-native"));
  store.apply(ev("waiting", { elapsedMs: 1200 }) as never);
  check("replayed identical frame is a no-op (same row, same timestamp)", JSON.stringify(notes().find((n) => n.compaction?.id === "cmp-native")) === snap);

  store.apply(ev("fallback", { method: "local_summary", fallbackReason: "checkpoint timeout", elapsedMs: 2500 }) as never);
  store.apply(ev("completed", { method: "local_summary", elapsedMs: 4800, adopted: true }) as never);
  const done = notes().find((n) => n.compaction?.id === "cmp-native");
  check("fallback + completion still ONE row carrying the latest method/adoption",
    notes().filter((n) => n.compaction?.id === "cmp-native").length === 1
    && done?.compaction?.method === "local_summary" && done?.compaction?.adopted === true,
    JSON.stringify(done?.compaction ?? null));
  check("the legacy row is untouched beside it (side by side)", notes().filter((n) => !n.compaction).length === 1);

  // a second compaction id is its own row
  store.apply({ ...ev("started"), compaction: base({ id: "cmp-2" }) } as never);
  check("a different compaction id is its own row", notes().filter((n) => n.compaction).length === 2);

  // attach / reconnect snapshot: same ids re-seed IN PLACE, never duplicate
  const snapEntry = {
    id: "cmp-native", text: "agent sentence", statusKind: "compaction",
    compaction: base({ id: "cmp-native", phase: "waiting", elapsedMs: 4200 }),
  };
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }], compactions: [{ sessionId: "s1", entries: [snapEntry] }] } as never);
  // The server snapshot is AUTHORITATIVE: ids it no longer retains (cmp-2) drop, while the
  // retained id re-applies IN PLACE (never a duplicate).
  check("reconnect snapshot re-applies the same id in place (one cmp-native row, no duplicate)",
    notes().filter((n) => n.compaction?.id === "cmp-native").length === 1
    && notes().filter((n) => n.compaction?.id === "cmp-2").length === 0
    && notes().filter((n) => n.compaction).length === 1,
    JSON.stringify(notes().filter((n) => n.compaction).map((n) => n.compaction?.id)));
  check("snapshot restored the waiting phase for the current row",
    notes().find((n) => n.compaction?.id === "cmp-native")?.compaction?.phase === "waiting");
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }], compactions: [{ sessionId: "s1", entries: [snapEntry] }] } as never);
  check("applying the snapshot twice is idempotent (still one compaction row)",
    notes().filter((n) => n.compaction).length === 1);

  // snapshot no longer carries cmp-2 → stale row drops, legacy text note stays
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }], compactions: [{ sessionId: "s1", entries: [] }] } as never);
  check("a dropped snapshot id removes only compaction rows (legacy note stays)",
    notes().filter((n) => n.compaction).length === 0 && notes().filter((n) => !n.compaction).length === 1);
}

// ── 3. rendered copy ───────────────────────────────────────────────────────────────────────────
console.log("\n[3] rendered copy: phase copy, labels, durations, no percentages, no false success");
{
  const line = (over: Partial<CompactionStatus>) => compactionStatusLine(base(over));
  check("started names native checkpoint", /原生 checkpoint/.test(line({ phase: "started", method: "native_checkpoint" })));
  check("started names native inline", /原生 inline/.test(line({ phase: "started", method: "native_inline" })));
  check("started names local summary", /本地摘要/.test(line({ phase: "started", method: "local_summary" })));
  check("started names prepared summary", /后台准备摘要/.test(line({ phase: "started", method: "prepared_summary" })));
  const w1 = line({ phase: "waiting", method: "native_checkpoint", elapsedMs: 1200 });
  const w2 = line({ phase: "waiting", method: "native_checkpoint", elapsedMs: 5000 });
  check("waiting says what the turn waits for + elapsed seconds", /等/.test(w1) && /原生 checkpoint/.test(w1) && /已等待 1 秒/.test(w1), w1);
  check("waiting elapsed grows with elapsedMs", /已等待 5 秒/.test(w2), w2);
  check("waiting for a prepared summary names the background commit", /后台准备摘要提交/.test(line({ phase: "waiting", method: "prepared_summary" })));
  const fb = line({ phase: "fallback", method: "local_summary", fallbackReason: "checkpoint timeout" });
  check("fallback names the reason and the fallback method", /原因：checkpoint timeout/.test(fb) && /本地摘要/.test(fb), fb);
  const done = line({ phase: "completed", method: "native_checkpoint", elapsedMs: 72000, adopted: true });
  check("completed (adopted) claims completion with total duration", /完成/.test(done) && /总耗时 1 分 12 秒/.test(done), done);
  const unadopted = line({ phase: "completed", method: "native_checkpoint", elapsedMs: 2000, adopted: false });
  check("completed (NOT adopted) must NOT claim success", !/完成|成功|已采纳/.test(unadopted) && /未/.test(unadopted), unadopted);
  check("resumed says execution resumed", /恢复执行/.test(line({ phase: "resumed" })));
  const failed = line({ phase: "failed", retained: "new_input", retryable: true, elapsedMs: 1500 });
  check("failed says the task stopped, what was retained and how to retry",
    /失败/.test(failed) && /任务已停止/.test(failed) && /新输入已保留/.test(failed) && /需要你重试/.test(failed), failed);
  const cancelled = line({ phase: "cancelled", retained: "turn", retryable: false });
  check("cancelled says the task stopped, what was retained and retry guidance",
    /取消/.test(cancelled) && /任务已停止/.test(cancelled) && /当前回合已保留/.test(cancelled) && /重试/.test(cancelled), cancelled);
  check("retained tool_results has its own label", /工具结果已保留/.test(line({ phase: "failed", retained: "tool_results", retryable: null })));
  const all = [
    ...["started", "waiting", "fallback", "completed", "resumed", "failed", "cancelled"].map((p) =>
      line({ phase: p as CompactionStatus["phase"], method: "native_checkpoint", adopted: p === "completed" })),
    line({ phase: "completed", adopted: false }),
  ];
  check("no copy ever contains a percentage", all.every((s) => !/%/.test(s)), all.join(" | "));
  check("durations format seconds and minutes", formatCompactionDuration(1200) === "1 秒" && formatCompactionDuration(72000) === "1 分 12 秒");
}

// ── 4. live server + mock ACP agent ────────────────────────────────────────────────────────────
console.log("\n[4] live server: status frame carries the contract; legacy path + reconnect snapshot");
const data = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-sweep-"));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AGENTUS|COCKPIT|HERMES_SESSION|STUDIO_SESSION|HERMES_STUDIO|DEV_USER|DEV_PASS)/.test(k))),
  HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
  MOCK_SLOW_MS: "20",
};
const child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
  cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (b) => { log += String(b); });
child.stderr.on("data", (b) => { log += String(b); });

try {
  let up = false;
  for (let i = 0; i < 200 && !up; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-800)}`);
    up = await fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.ok).catch(() => false);
    if (!up) await sleep(200);
  }
  if (!up) throw new Error(`server never came up: ${log.slice(-800)}`);
  const token = fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
  const api = async (p: string, init: RequestInit = {}) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const text = await r.text();
    try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
  };
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "compaction sweep" }) });
  const sid = made.body?.id as string;
  check("created a mock session (fixture precondition)", Boolean(sid), JSON.stringify(made.body).slice(0, 120));
  for (let i = 0; i < 100; i++) {
    const rows = (await api("/api/sessions")).body.live ?? [];
    if (rows.some((r: { id: string; status: string }) => r.id === sid && r.status === "ready")) break;
    await sleep(200);
  }

  const openWs = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
    await new Promise<void>((res, rej) => { ws.on("open", () => res()); ws.on("error", rej); });
    const frames: any[] = [];
    ws.on("message", (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* ignore */ } });
    return { ws, frames };
  };
  const waitFor = async (frames: any[], pred: (f: any) => boolean, ms = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = [...frames].reverse().find(pred);
      if (hit) return hit;
      await sleep(100);
    }
    return null;
  };
  const prompt = (text: string) => api(`/api/sessions/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });

  const a = await openWs();
  check("WS attach delivers the sessions snapshot with compactions", Boolean(await waitFor(a.frames, (f) => f.t === "sessions" && Array.isArray(f.compactions))));

  // inline scenario: one id, four phases, full contract fields
  await prompt("[compaction:inline]");
  const firstCmp = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-inline-"));
  check("a status event carries the structured compaction object", Boolean(firstCmp)
    && firstCmp.sessionId === sid && firstCmp.compaction.phase === "started"
    && firstCmp.compaction.method === "native_inline", JSON.stringify(firstCmp?.compaction ?? null));
  const keys = ["id", "phase", "method", "fallbackReason", "elapsedMs", "adopted", "retained", "retryable"];
  check("contract fields are all present on the wire", Boolean(firstCmp) && keys.every((k) => k in firstCmp.compaction)
    && Object.keys(firstCmp.compaction).length === keys.length, JSON.stringify(Object.keys(firstCmp?.compaction ?? {})));
  const inlineId = firstCmp?.compaction?.id;
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === inlineId && f.compaction.phase === "completed");
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === inlineId && f.compaction.phase === "resumed");
  const inlineFrames = a.frames.filter((f) => f.t === "status" && f.compaction?.id === inlineId).map((f) => f.compaction.phase);
  check("inline phases share ONE id in order (started → waiting → completed → resumed)",
    JSON.stringify(inlineFrames) === JSON.stringify(["started", "waiting", "completed", "resumed"]), JSON.stringify(inlineFrames));
  const completed = a.frames.find((f) => f.t === "status" && f.compaction?.id === inlineId && f.compaction.phase === "completed");
  check("completed carries adopted=true and elapsedMs", completed?.compaction?.adopted === true && completed?.compaction?.elapsedMs === 3200,
    JSON.stringify(completed?.compaction ?? null));
  check("structured status is NOT persisted as a transcript note",
    !((await api(`/api/sessions/${sid}/messages`)).body.messages ?? []).some((m: any) =>
      JSON.stringify(m.payload ?? "").includes("native inline") || JSON.stringify(m.payload ?? "").includes(inlineId)));

  // duplicate frames: server suppresses identical replays; even if they arrive, only one entry exists
  await prompt("[compaction:dupe]");
  const dupeFirst = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-dupe-"));
  const dupeId = dupeFirst?.compaction?.id;
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === dupeId && f.compaction.phase === "completed");
  await sleep(600);
  const dupePhases = a.frames.filter((f) => f.t === "status" && f.compaction?.id === dupeId).map((f) => f.compaction.phase);
  check("duplicate frames emit one event per phase (idempotent)", JSON.stringify(dupePhases) === JSON.stringify(["started", "waiting", "completed"]),
    JSON.stringify(dupePhases));

  // failed + cancelled pass retained/retryable through
  await prompt("[compaction:failed]");
  const failed = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-failed-") && f.compaction.phase === "failed");
  check("failed passes retained + retryable + elapsedMs", failed?.compaction?.retained === "new_input"
    && failed?.compaction?.retryable === true && failed?.compaction?.elapsedMs === 1500, JSON.stringify(failed?.compaction ?? null));
  await prompt("[compaction:cancelled]");
  const cancelled = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-cancelled-") && f.compaction.phase === "cancelled");
  check("cancelled passes retained + retryable", cancelled?.compaction?.retained === "turn"
    && cancelled?.compaction?.retryable === false, JSON.stringify(cancelled?.compaction ?? null));

  // delayed checkpoint: elapsedMs grows on the same id
  await prompt("[hold:5000][compaction:delayed]");
  const delayed0 = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-delayed-") && f.compaction.phase === "waiting");
  const delayedId = delayed0?.compaction?.id;
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === delayedId && f.compaction.phase === "waiting" && f.compaction.elapsedMs >= 2000);
  const waits = a.frames.filter((f) => f.t === "status" && f.compaction?.id === delayedId && f.compaction.phase === "waiting").map((f) => f.compaction.elapsedMs);
  check("delayed checkpoint emits growing elapsedMs on one id", waits.length >= 2 && waits[waits.length - 1] > waits[0], JSON.stringify(waits));
  await prompt("[hold:3000][compaction:fallback]");
  const fbFrame = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-fallback-") && f.compaction.phase === "fallback");
  check("fallback frame carries the new method and the reason", fbFrame?.compaction?.method === "local_summary"
    && typeof fbFrame?.compaction?.fallbackReason === "string" && fbFrame.compaction.fallbackReason.length > 0,
    JSON.stringify(fbFrame?.compaction ?? null));

  // malformed detail → old text path (persisted compaction note message), no structured status event
  await prompt("[compaction:invalid]");
  const legacyMsg = await waitFor(a.frames, (f) => f.t === "message" && f.message?.kind === "note"
    && f.message?.payload?.category === "compaction" && String(f.message?.payload?.text ?? "").includes("malformed detail"));
  check("malformed compaction object falls back to the old persisted-note path", Boolean(legacyMsg),
    JSON.stringify(legacyMsg?.message?.payload ?? null));
  check("…and emits no structured status event for it",
    !a.frames.some((f) => f.t === "status" && f.compaction && f.compaction.id === "bad"));

  // old frames without compaction keep working (persisted note + folding)
  const waitIdle = async () => {
    for (let i = 0; i < 120; i++) {
      const rows = (await api("/api/sessions")).body.live ?? [];
      const row = rows.find((r: { id: string }) => r.id === sid);
      if (!row || row.status !== "running") return;
      await sleep(150);
    }
  };
  await waitIdle();
  const lp1 = await prompt("[status:compacting#2]");
  check("legacy compaction prompt accepted (fixture precondition)", lp1.status < 300, `HTTP ${lp1.status}`);
  await waitFor(a.frames, (f) => f.t === "message" && f.message?.kind === "note"
    && f.message?.payload?.category === "compaction" && String(f.message?.payload?.text ?? "").includes("still summarizing"));
  await waitIdle();
  const lp2 = await prompt("[status:compacted]");
  check("legacy compacted prompt accepted (fixture precondition)", lp2.status < 300, `HTTP ${lp2.status}`);
  const legacyStarted = await waitFor(a.frames, (f) => f.t === "message" && f.message?.kind === "note"
    && f.message?.payload?.category === "compaction" && String(f.message?.payload?.text ?? "").includes("Compacting context"));
  const legacyDone = await waitFor(a.frames, (f) => f.t === "message" && f.message?.kind === "note"
    && f.message?.payload?.category === "compaction" && String(f.message?.payload?.text ?? "").includes("Context compaction complete"));
  check("legacy text compaction still lands on the persisted-note path", Boolean(legacyStarted) && Boolean(legacyDone));

  // reconnect during a wait: a NEW connection's sessions snapshot has exactly ONE entry for that id
  await waitIdle();
  const rcPrompt = await prompt("[hold:8000][compaction:reconnect]");
  check("reconnect prompt accepted (fixture precondition)", rcPrompt.status < 300, `HTTP ${rcPrompt.status}`);
  const rcWait = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-reconnect-") && f.compaction.phase === "waiting");
  const rcId = rcWait?.compaction?.id;
  check("reconnect wait frame arrived (fixture precondition)", Boolean(rcId));
  await sleep(1300); // let several waiting frames land
  const b = await openWs();
  const snap = await waitFor(b.frames, (f) => f.t === "sessions" && Array.isArray(f.compactions), 10_000);
  const mine = snap?.compactions?.find((c: any) => c.sessionId === sid);
  const entries = (mine?.entries ?? []).filter((e: any) => e.id === rcId);
  check("reconnect snapshot carries the current compaction status", entries.length === 1,
    JSON.stringify((mine?.entries ?? []).map((e: any) => e.id)));
  check("…exactly once (many waiting frames, one entry) with the waiting phase + fields",
    entries[0]?.compaction?.phase === "waiting" && entries[0]?.compaction?.method === "native_checkpoint"
    && typeof entries[0]?.compaction?.elapsedMs === "number" && keys.every((k) => k in entries[0].compaction),
    JSON.stringify(entries[0]?.compaction ?? null));
  b.ws.close();
  a.ws.close();
  await api(`/api/sessions/${sid}`, { method: "DELETE" });
} catch (e) {
  console.log(`\nERROR ${(e as Error).message}`);
  fail++;
} finally {
  child.kill("SIGTERM");
  for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
  if (child.exitCode === null) child.kill("SIGKILL");
  fs.rmSync(data, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
