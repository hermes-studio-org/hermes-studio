// #129 — focused, server-free QA for the foreign-turn tail state machine.
//
//   npx tsx scripts/qa/foreign-turn-state-sweep.mts
//
// Everything is imported from packages/web/src (real `busyNow`, real `splitSentences`): no server,
// no CDP, no TTS stub. The REPLY and the 20-char chunking are the exact repro from issue #129 —
// the old inline `if (!busy && tail) queue(tail)` produced 5 clips there, the first four being the
// cumulative prefixes 6/26/46/66 chars long. This sweep pins that shape AND the fixed behaviour so
// a mutation back to the old state machine turns it red instead of silently passing.
import { readFileSync } from "node:fs";
import { busyNow } from "../../packages/web/src/state.ts";
import { splitSentences } from "../../packages/web/src/speech.ts";
import { stripEmoTags, tidyForSpeech } from "../../packages/web/src/tusMood.ts";
import { flushTail, freshTailCursor, tailFrame, type TailCursor } from "../../packages/web/src/call-tail.ts";

let ok = 0, fail = 0;
const check = (name: string, cond: boolean, detail = ""): void => {
  if (cond) { ok += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const REPLY = "[emo:neutral] 后台监听跑起来了，这条是它把已有进展重播了一遍，没有新内容——还是那三点：官方走公共协议、弥晓原话拿到，安装包十月以来没找到正在往前翻。\n\n后面只有真有新消息才会推给我，我再报你。";
const CHUNK = 20;

/** The raw fields the store carries; `runningNow` is always derived through the real busyNow(). */
interface Raw { busy: boolean; foreignBusy?: boolean; status?: string }
const runningOf = (r: Raw): boolean => busyNow({
  busy: r.busy,
  info: { status: r.status ?? "ready", foreignBusy: r.foreignBusy },
});

/** Cumulative-prefix test: no spoken clip may be a proper prefix of a later one. */
const hasPrefixRepeat = (xs: string[]): boolean =>
  xs.some((a, i) => xs.some((b, j) => i !== j && a.length < b.length && b.startsWith(a)));

/** Drive (key, tail, runningNow) through the SAME state machine CallMode now uses. */
function runFixed(opts: {
  text: string;
  chunk: number;
  frameAt: (len: number, total: number) => Raw;
  key?: string;
}): { spoken: string[]; cursor: TailCursor; frames: number } {
  const key = opts.key ?? "reply-1";
  let cursor = freshTailCursor();
  let queued = 0;
  let lastTail = "";
  let lastRaw: Raw = { busy: false };
  const queue: string[] = [];
  const spoken: string[] = [];
  let frames = 0;
  for (let i = opts.chunk; i < opts.text.length + opts.chunk; i += opts.chunk) {
    const agentText = opts.text.slice(0, Math.min(i, opts.text.length));
    const raw = opts.frameAt(agentText.length, opts.text.length);
    const runningNow = runningOf(raw);
    const { done, tail } = splitSentences(tidyForSpeech(stripEmoTags(agentText)));
    const d = tailFrame(cursor, { key, tail, runningNow });
    cursor = d.cursor;
    const fresh = done.slice(queued);
    if (fresh.length) { queued = done.length; queue.push(...fresh); }
    if (d.flushed && d.delta) { queued = done.length + 1; queue.push(d.delta); }
    lastTail = tail;
    lastRaw = raw;
    frames += 1;
    while (queue.length) spoken.push(queue.shift() as string);
    if (agentText.length >= opts.text.length) break;
  }
  // The ~300 ms silence timer fires once the stream stops. It re-checks "not running" at fire
  // time; model exactly that final tick here.
  if (!runningOf(lastRaw) && cursor.key === key && cursor.spoken !== lastTail) {
    const d = flushTail(cursor, key, lastTail);
    cursor = d.cursor;
    if (d.delta) spoken.push(d.delta);
  }
  return { spoken, cursor, frames };
}

/** The pre-fix inline algorithm, kept only to prove the assertions above are not vacuous. */
function runOld(text: string, chunk: number, busy: () => boolean): string[] {
  const spoken: string[] = [];
  let queued = 0;
  for (let i = chunk; i < text.length + chunk; i += chunk) {
    const agentText = text.slice(0, Math.min(i, text.length));
    const { done, tail } = splitSentences(tidyForSpeech(stripEmoTags(agentText)));
    const fresh = done.slice(queued);
    if (fresh.length) { queued = done.length; spoken.push(...fresh); }
    if (!busy() && tail && queued >= done.length) { queued = done.length + 1; spoken.push(tail); }
    if (agentText.length >= text.length) break;
  }
  return spoken;
}

// ---- 0. the shared running derivation must actually fold foreignBusy -------------------------
check("busyNow folds foreignBusy into runningNow",
  runningOf({ busy: false, foreignBusy: true, status: "ready" })
  && !runningOf({ busy: false, status: "ready" })
  && runningOf({ busy: true, status: "ready" }));

// ---- 1. pure cursor arithmetic -----------------------------------------------------------
{
  const a = flushTail(freshTailCursor(), "k", "后台监听跑起");
  check("first flush sends the whole held tail", a.delta === "后台监听跑起", JSON.stringify(a));
  const b = flushTail(a.cursor, "k", "后台监听跑起来了，这条是它");
  check("a grown tail with an old prefix sends ONLY the increment", b.delta === "来了，这条是它", JSON.stringify(b));
  const c = flushTail(b.cursor, "k", "后台监听跑起来了，这条是它");
  check("re-flush of an unchanged tail sends nothing", c.delta === "" && !c.flushed, JSON.stringify(c));
  const d = flushTail(b.cursor, "k2", "全新的尾巴");
  check("换 key resets the cursor (whole new tail, no old prefix)", d.delta === "全新的尾巴" && d.cursor.spoken === "全新的尾巴", JSON.stringify(d));
  const e = flushTail(b.cursor, "k", "改写过的另一句");
  check("a rewritten (non-prefix) tail is sent whole", e.delta === "改写过的另一句", JSON.stringify(e));
}

// ---- 2. frame state machine --------------------------------------------------------------
{
  const k = "k";
  let c = freshTailCursor();
  for (const tail of ["后台", "后台监听", "后台监听跑起来了"]) {
    const r = tailFrame(c, { key: k, tail, runningNow: true });
    check(`running frame "${tail}" does not speak`, r.delta === "" && r.cursor.sawRunning, JSON.stringify(r));
    c = r.cursor;
  }
  const edge = tailFrame(c, { key: k, tail: "后台监听跑起来了。", runningNow: false });
  check("true→false edge flushes exactly once", edge.flushed && edge.delta === "后台监听跑起来了。", JSON.stringify(edge));
  const again = tailFrame(edge.cursor, { key: k, tail: "后台监听跑起来了。", runningNow: false });
  check("a second idle frame does not re-flush", again.delta === "" && !again.flushed, JSON.stringify(again));
  const foreign = tailFrame(freshTailCursor(), { key: "f", tail: "外来回合的尾巴", runningNow: false });
  check("never-running foreign tail waits for the silence timer", foreign.delta === "" && !foreign.flushed, JSON.stringify(foreign));
  const reset = tailFrame(edge.cursor, { key: "new", tail: "新回复", runningNow: true });
  check("key change resets spoken cursor and inherits running", reset.cursor.key === "new" && reset.cursor.spoken === "" && reset.cursor.sawRunning, JSON.stringify(reset));
}

// ---- 3. issue repro, fed in 20-char chunks ------------------------------------------------
const busyRun = runFixed({
  text: REPLY, chunk: CHUNK,
  frameAt: (len, total) => ({ busy: len < total }),   // our own turn: true → false at the end
});
const foreignRun = runFixed({
  text: REPLY, chunk: CHUNK,
  frameAt: (len, total) => ({ busy: false, foreignBusy: len < total }),  // busy ALWAYS false
});
const unseenRun = runFixed({
  text: REPLY, chunk: CHUNK,
  frameAt: () => ({ busy: false }),   // foreign turn whose running frame was never observed
});

for (const [label, r] of [["busy=true", busyRun], ["foreign (busy=false / foreignBusy true→false)", foreignRun], ["foreign never observed running", unseenRun]] as const) {
  check(`${label}: exactly 2 clips (one done sentence + one tail)`, r.spoken.length === 2, JSON.stringify(r.spoken.map((s) => s.length)));
  check(`${label}: no cumulative prefix`, !hasPrefixRepeat(r.spoken), JSON.stringify(r.spoken.map((s) => s.slice(0, 24))));
  check(`${label}: no 6/26/46/66-char echo of the issue`, !r.spoken.some((s) => [6, 26, 46, 66].includes(s.length)), JSON.stringify(r.spoken.map((s) => s.length)));
  check(`${label}: the final clip is the settled tail`, r.spoken[r.spoken.length - 1] === "后面只有真有新消息才会推给我，我再报你。", JSON.stringify(r.spoken.slice(-1)));
}

// The guard that keeps this sweep honest: the old state machine MUST still be red on this input.
const old = runOld(REPLY, CHUNK, () => false);
check("old inline `!busy && tail` really produced 5 clips here", old.length === 5, `got ${old.length}`);
check("old clips really were cumulative prefixes of the tail", old.slice(0, 4).map((s) => s.length).join(",") === "6,26,46,66", old.map((s) => s.length).join(","));

// ---- 4. wiring: the pure helper must actually be the one CallMode/App use -----------------------
// Guards against "helper is correct but the UI still calls the old inline logic".
{
  const src = (f: string): string => readFileSync(new URL(`../../packages/web/src/${f}`, import.meta.url), "utf8");
  const call = src("CallMode.tsx");
  const app = src("App.tsx");
  const css = src("theme.css");
  check("CallMode reads runningNow through busyNow", call.includes("const runningNow = busyNow(active)"));
  check("CallMode tail goes through tailFrame", call.includes("tailFrame(tailCursorRef.current"));
  check("tool flush advances the SAME cursor", call.includes("flushTail(tailCursorRef.current, key, frag)"));
  check("no bare `!busy && tail` flush remains in CallMode", !/if \(!busy && tail\)/.test(call));
  check("rail live is status/foreignBusy only (wake excluded)", app.includes('status === "running" || foreignBusy === true'));
  check("foreignBusy is passed into BackendAvatar", app.includes("foreignBusy={cockpit.byId.get(s.id)?.info.foreignBusy}"));
  check("wake badge pulse + reduced-motion fallback exist", app.includes('data-wake=') && css.includes('.badge.bg[data-wake="1"]'));
  check("wake badge stops when the busy mirror lights the green ring",
    app.includes('data-wake={!busyNow(cockpit.byId.get(s.id)) ? "1" : undefined}'));
  // The silence timer is the fallback that lands a foreign turn whose `running` frame was never
  // observed. Without it the helper is pure but the UI can stay mute; deleting the block must red.
  check("CallMode arms a 300ms silence timer only for an unsettled tail",
    /if \(tail && !decision\.flushed && tailCursorRef\.current\.spoken !== tail\)/.test(call)
    && /setTimeout\(\(\) => \{/.test(call) && /\}, TAIL_SILENCE_MS\)/.test(call));
  check("the silence timer re-checks running and the current held tail before speaking",
    /busyNow\(cockpit\.byId\.get\(sessionId\)\)/.test(call)
    && /flushTail\(cur, agentKey, heldTailRef\.current\)/.test(call));
}

console.log(`\nforeign-turn-state-sweep: ${ok} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
