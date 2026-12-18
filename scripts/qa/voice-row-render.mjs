// #154 / #155 的**真浏览器**验收（需要开着 CDP 的浏览器；本机可用 Edge headless）：
//
//   PORT=8901 CDP=http://127.0.0.1:9222 node scripts/qa/voice-row-render.mjs
//
// 钉住两件事，都是在页面上看，而不是看源码：
//   · #155 助手语音行走 Markdown：`**加粗**` 变成 <strong>、`- 列表` 变成 <li>，
//          用户原话行仍是纯文本（口述内容不该被当 Markdown 解析）。
//   · #154 落库文本保住换行：POST /voice-transcript 存进去的多段文本，读回来 LF 数 > 0，
//          页面上渲染成多段（<p>/<br>），而不是被压成一坨。
import { readFileSync } from "node:fs";

const CDP = process.env.CDP ?? "http://127.0.0.1:9222";
const BASE = process.env.BASE ?? `http://127.0.0.1:${process.env.PORT ?? 8901}`;
const U = process.env.QA_USER ?? "scratch", P = process.env.QA_PASS ?? "scratch-pass-1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const t = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2000);
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const w = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { const x = w.get(m.id); w.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } };
const send = (m, p = {}, to = 25000) => new Promise((res, rej) => {
  const mid = ++id; const timer = setTimeout(() => { w.delete(mid); rej(new Error("TIMEOUT " + m)); }, to);
  w.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method: m, params: p }));
});
const ev = async (x, to = 25000) => {
  const r = await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true }, to);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
  return r.result.value;
};
await send("Page.enable"); await send("Runtime.enable");
const waitFor = async (expr, ms = 20_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await ev(expr).catch(() => 0)) return true; await sleep(250); }
  return false;
};

const MARK = `voice-row-render ${Date.now().toString(36)}`;
const ASSISTANT_TEXT = [
  "好，一个一个对。",
  "",
  `**第一件：检索注入** 这是 ${MARK} 的助手语音行。`,
  "",
  "- 列表项一",
  "- 列表项二",
  "",
  "结论：前六件是胶水，第七件是透传。",
].join("\n");
const USER_TEXT = `用户原话 ${MARK}：**不该被解析成粗体**`;

try {
  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  if (login !== 200) throw new Error(`QA login returned ${login} — wrong instance?`);
  const api = async (path, init = {}) => ev(`(async () => {
    const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify({ headers: { "content-type": "application/json" }, ...init })});
    const body = await r.text();
    try { return { status: r.status, body: JSON.parse(body) }; } catch { return { status: r.status, body }; }
  })()`);

  const sid = (await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "语音行渲染探针（自动删除）" }) })).body?.id;
  if (!sid) throw new Error("could not create the probe session");

  // 把两条语音文字写进会话（就是挂断时前端走的那个接口）
  const post = await api(`/api/sessions/${sid}/voice-transcript`, {
    method: "POST",
    body: JSON.stringify({ entries: [{ role: "assistant", text: ASSISTANT_TEXT, at: Date.now() - 4000 }, { role: "user", text: USER_TEXT, at: Date.now() - 2000 }] }),
  });
  check("the voice-transcript endpoint accepts both rows", post.status === 200, JSON.stringify(post.body).slice(0, 160));

  // #154：读回来的落库文本必须还带着换行（入库前被压平的话这里就是 0）
  // 读**库**而不是读接口：/api/cockpit/messages 要 cockpit token（页面里没有），而 #154 问的就是
  // 「落库那份文本还在不在换行」——数据平面才是判据。
  const { readRows } = await import("./lib/qa-db.mjs");
  const dataDir = process.env.DEV_DATA ?? "/tmp/agentus-qa-account";
  const { pickDbFile } = await import("./lib/qa-db.mjs");
  const rows = readRows(pickDbFile(dataDir),
    `select kind, payload from messages where session_id='${sid}' and kind='voice' order by seq asc`);
  const asst = rows.map((r) => { try { return JSON.parse(String(r.payload)); } catch { return null; } })
    .filter(Boolean).find((m) => String(m.text ?? "").includes(MARK));
  check("#154 the STORED assistant voice row keeps its line breaks", Boolean(asst) && (asst.text.match(/\n/g) ?? []).length >= 3,
    `LF=${asst ? (asst.text.match(/\n/g) ?? []).length : "no row"} rows=${JSON.stringify(rows.map((r) => [r.kind, String(r.text ?? "").slice(0, 24)]))}`);
  check("#154 …and the stored text is byte-identical to what was sent", asst?.text === ASSISTANT_TEXT.trim());

  await ev(`location.href = ${JSON.stringify(BASE)} + '/?session=' + ${JSON.stringify(sid)}`);
  const booted = await waitFor(`document.querySelector('.voice-call-msg') ? 1 : 0`);
  check("the page renders the voice rows", booted);
  if (!booted) throw new Error("voice rows never appeared");

  // #155：助手行 = Markdown；用户行 = 纯文本
  const dom = await ev(`(() => {
    const rows = [...document.querySelectorAll('.voice-call-msg')];
    const pick = (wantUser) => rows.find((r) => (r.querySelector('.role')?.textContent ?? '').includes(wantUser ? '你' : '助手'));
    const a = pick(false), u = pick(true);
    return {
      assistantHasMd: Boolean(a?.querySelector('.md')),
      assistantStrong: a?.querySelectorAll('.md strong').length ?? 0,
      assistantLis: a?.querySelectorAll('.md li').length ?? 0,
      assistantParagraphs: a?.querySelectorAll('.md p, .md br').length ?? 0,
      assistantRawStars: (a?.querySelector('.bubble')?.textContent ?? '').includes('**'),
      userHasMd: Boolean(u?.querySelector('.md')),
      userRawStars: (u?.querySelector('.bubble')?.textContent ?? '').includes('**'),
      userText: u?.querySelector('.bubble')?.textContent ?? '',
    };
  })()`);
  check("#155 the assistant voice row renders Markdown (.md subtree)", dom.assistantHasMd, JSON.stringify(dom).slice(0, 200));
  check("#155 …**bold** became <strong>, no raw asterisks left", dom.assistantStrong >= 1 && !dom.assistantRawStars, JSON.stringify(dom));
  check("#155 …- list items became <li>", dom.assistantLis >= 2, String(dom.assistantLis));
  check("#154 …and the rendered row shows the paragraphs (not one flattened blob)", dom.assistantParagraphs >= 3, String(dom.assistantParagraphs));
  check("#155 the user's own words stay plain text (no .md, asterisks kept as typed)",
    !dom.userHasMd && dom.userRawStars && dom.userText.includes(USER_TEXT.slice(0, 12)), JSON.stringify(dom).slice(0, 200));

  await api(`/api/sessions/${sid}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
} finally {
  try { ws.close(); } catch { /* closed */ }
  await fetch(`${CDP}/json/close/${t.id}`).catch(() => {});
}
console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
