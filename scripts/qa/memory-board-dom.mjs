// 记忆页 DOM E2E（0.44.0）。
//
// 判据不是「页面能打开」，而是**点阵说的和库里一致**：一天几个点、哪一格是失效的、
// 点开抽屉是不是这一天的条目、翻页/搜索/过滤有没有真的传到 Hindsight。
//
// 数据来自脚本自带的 stub Hindsight（不碰本机 :9177），Studio 也自己起，所以：
//   · 不依赖 live :8788，不改任何真实数据；
//   · 断言「没有 Hindsight 时不画点阵」时，可以直接把地址指到死端口。
//
// 前置：`npm run build -w @hermes-studio/web` + 一个开着的 Chrome CDP。
//   CDP_URL=http://127.0.0.1:9222 node scripts/qa/memory-board-dom.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const PORT = Number(process.env.MEMORY_E2E_PORT || 8897);
const DEAD_PORT = PORT + 10;
const USER = "scratch";
const PASS = "scratch-pass-1";
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
};

// ---- stub Hindsight ---------------------------------------------------------------------
// 一天一组：今天 9 条（3/3/3，其中 1 条失效）、昨天 35 条（翻页）、前天 1 条且失效
// （整格空心）、大前天 0 条（0 个点）。时间放本地中午，避开切天边界。
const DAY = 86_400_000;
const todayNoon = new Date();
todayNoon.setHours(12, 0, 0, 0);
const dayStart = todayNoon.getTime();
const iso = (ms) => new Date(ms).toISOString();
const TYPES = ["world", "experience", "observation"];
const DATA = [];
// 召回匹配用同一段正文：短文本（<24 字符）不建前缀键，所以这条必须够长。
const RECALL_TEXT = "用户要求记忆页只读调研，不改任何代码、不提交、不动 live，并给出中文结论。今天第 1 条";
const add = (dayAgo, type, state, text, i) => DATA.push({
  id: `m-${dayAgo}-${i}`,
  text,
  fact_type: type,
  state,
  entities: `${type === "world" ? "Hermes, Studio" : type === "experience" ? "Hermes" : "Hindsight, Studio"}`,
  tags: ["scope:qa", `day:${dayAgo}`],
  mentioned_at: iso(dayStart - dayAgo * DAY + i * 1000),
  proof_count: 1,
});
for (let i = 0; i < 3; i += 1) add(0, TYPES[i], "valid", i === 0 ? RECALL_TEXT : `今天第 ${i + 1} 条普通记忆`, i);
for (let i = 0; i < 6; i += 1) add(0, TYPES[i % 3], i === 0 ? "invalidated" : "valid", `今天第 ${i + 4} 条普通记忆`, i + 3);
for (let i = 0; i < 35; i += 1) add(1, "observation", i === 0 ? "invalidated" : "valid", `昨天第 ${i + 1} 条：批量记忆`, i);
add(2, "world", "invalidated", "前天唯一一条，已失效", 0);

const stub = http.createServer((req, res) => {
  const url = new URL(req.url, "http://stub");
  const m = /^\/v1\/default\/banks\/([^/]+)\/memories\/list$/.exec(url.pathname);
  if (!m) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not_found" })); }
  const q = url.searchParams;
  // 夹具只认服务端该用的时间字段：如果它把 time_field 换成 created_at，这里回 0 条，
  // 页面立刻变成空点阵 —— 否则「换了字段」在测试里永远看不出来。
  const field = q.get("time_field") || "";
  const from = Date.parse(q.get("start_date") || "");
  const to = Date.parse(q.get("end_date") || "");
  const state = q.get("state") || "";
  const type = q.get("type") || "";
  const text = (q.get("q") || "").toLowerCase();
  const rows = DATA
    // 带日期范围的请求必须声明按 mentioned_at 过滤；不带范围的 total 计数没有这个参数，放行。
    .filter(() => (!Number.isFinite(from) && !Number.isFinite(to)) || field === "mentioned_at")
    .filter((r) => (!state || r.state === state) && (!type || r.fact_type === type))
    .filter((r) => !Number.isFinite(from) || Date.parse(r.mentioned_at) >= from)
    .filter((r) => !Number.isFinite(to) || Date.parse(r.mentioned_at) < to)
    .filter((r) => !text || r.text.toLowerCase().includes(text))
    .sort((a, b) => Date.parse(b.mentioned_at) - Date.parse(a.mentioned_at));
  const limit = Number(q.get("limit") || 10);
  const offset = Number(q.get("offset") || 0);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ items: rows.slice(offset, offset + limit), total: rows.length }));
});

// ---- Studio ----------------------------------------------------------------------------
const procs = [];
const startStudio = async (port, dataDir, hindsightUrl) => {
  const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true,
    env: {
      ...process.env, NODE_ENV: "development", HERMES_STUDIO_DATA: dataDir, HERMES_STUDIO_PORT: String(port),
      HERMES_STUDIO_USERNAME: USER, HERMES_STUDIO_PASSWORD: PASS, HERMES_STUDIO_HINDSIGHT_URL: hindsightUrl,
    },
  });
  const log = [];
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (b) => log.push(String(b)));
  procs.push(proc);
  const up = await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok, 30_000);
  return { proc, log, up };
};
const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(200); }
  return false;
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e2e-"));
const deadDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e2e-dead-"));
const badDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e2e-bad-"));
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;

let main;
try {
  check("web build exists", fs.existsSync(path.join(ROOT, "packages/web/dist/index.html")));
  main = await startStudio(PORT, dataDir, stubUrl);
  check("studio is up", main.up, main.log.join("").slice(-300));
  check("stub Hindsight is up", await waitFor(async () => (await fetch(`${stubUrl}/v1/default/banks/hermes/memories/list?limit=1`).catch(() => null))?.ok, 5_000));

  // 一条 Studio 自己的召回行：记忆页的「可能匹配」只认这个来源（不是 Hindsight 的计数）。
  {
    const db = new DatabaseSync(path.join(dataDir, "hermes-studio.sqlite"));
    const seq = db.prepare("select coalesce(max(seq), 0) + 1 as s from messages").get().s;
    db.prepare("insert into messages (seq, session_id, kind, payload, created_at) values (?, ?, ?, ?, ?)").run(
      seq, "qa-memory", "note",
      JSON.stringify({ category: "memory", text: "recalled 1", hits: 1, items: [{ text: RECALL_TEXT }] }),
      Date.now(),
    );
    db.close();
    check("recall note seeded", true);
  }

  // ---- CDP ----
  const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
  await sleep(800);
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const waiting = new Map();
  const exceptions = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Runtime.exceptionThrown") exceptions.push(m.params.exceptionDetails.text);
    if (m.id && waiting.has(m.id)) {
      const x = waiting.get(m.id); waiting.delete(m.id);
      m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id; waiting.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const size = async (w, h = 900, mobile = false) => {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
    await sleep(400);
  };
  const openMemory = async () => {
    await ev(`document.querySelector('[data-nav=memory]')?.click()`);
    await sleep(1200);
  };
  const pickDay = async (ago) => {
    const key = new Date(dayStart - ago * DAY).toISOString().slice(0, 10);
    await ev(`document.querySelector('[data-memory-day="${key}"]')?.click()`);
    await sleep(700);
    return key;
  };

  await send("Runtime.enable");
  await size(1280, 900);
  await sleep(1500);
  const status = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(USER)},password:${JSON.stringify(PASS)}})}).then(r=>r.status)`);
  check("logged in", status === 200, `status ${status}`);
  await ev(`location.reload()`);
  await waitFor(async () => ev(`Boolean(document.querySelector('[data-nav=memory]'))`), 12_000);

  // ① 导航：入口在 rail 顶部固定区，且排在搜索框之上
  check("rail has a 记忆 entry", (await ev(`document.querySelector('[data-nav=memory]')?.innerText.trim()`)) === "记忆");
  check("memory entry sits above session search", await ev(`(() => {
    const n=document.querySelector('[data-nav=memory]').getBoundingClientRect();
    const s=document.querySelector('.rail-search, [data-rail-search]')?.getBoundingClientRect();
    return !s || n.bottom <= s.top + 1;
  })()`));

  // ② 打开页：统计 + 点阵
  await openMemory();
  check("memory view renders", await ev(`Boolean(document.querySelector('[data-memory-view]'))`));
  const stats = await ev(`document.querySelector('[data-memory-stats]')?.innerText.replace(/\\n/g,' ')`);
  check("stats show totals", /总数\s*45/.test(stats) && /已失效\s*3/.test(stats), stats);
  const cells = await ev(`[...document.querySelectorAll('[data-memory-day]')].map(d=>({date:d.dataset.memoryDay,total:+d.dataset.total,inv:+d.dataset.invalidated,
    dots:d.querySelectorAll('.memory-dot.is-world,.memory-dot.is-experience,.memory-dot.is-observation').length,
    hollow:d.querySelectorAll('.memory-dot.is-hollow').length,
    all:d.querySelectorAll('.memory-dot').length,
    cls:d.className}))`);
  check("30-day window paints 30 cells", cells.length === 30, String(cells.length));
  const cell = (ago) => cells.find((c) => c.date === new Date(dayStart - ago * DAY).toISOString().slice(0, 10));
  check("today: 9 memories → proportional dots (fewer than the 35-day)", cell(0).total === 9 && cell(0).dots >= 3 && cell(0).dots < cell(1).dots, JSON.stringify(cell(0)));
  check("yesterday: 35 memories → 9 dots (capped)", cell(1).total === 35 && cell(1).dots === 9);
  check("2 days ago: fully invalid → hollow dots", cell(2).inv === 1 && cell(2).all === 9 && cell(2).hollow > 0 && /has-invalidated/.test(cell(2).cls), JSON.stringify(cell(2)));
  check("3 days ago: empty day → 0 dots", cell(3).total === 0 && cell(3).dots === 0, JSON.stringify(cell(3)));
  check("today shows all three type colors", await ev(`(() => {
    const k=${JSON.stringify(new Date(dayStart).toISOString().slice(0, 10))};
    const d=document.querySelector('[data-memory-day="'+k+'"]');
    return ['is-world','is-experience','is-observation'].every(c=>d.querySelector('.memory-dot.'+c));
  })()`));

  // ③ 抽屉：当天条目 + 分页
  await pickDay(0);
  check("drawer lists 9 items", (await ev(`document.querySelectorAll('[data-memory-item]').length`)) === 9);
  check("drawer pager says 1–9 / 9", /1–9\s*\/\s*9/.test(await ev(`document.querySelector('.memory-pager')?.innerText.replace(/\\n/g,' ')`)));
  check("item shows type + state chips", await ev(`Boolean(document.querySelector('[data-memory-item] .memory-type') && document.querySelector('[data-memory-item] .memory-state'))`));
  check("item shows entity + tag chips", await ev(`Boolean(document.querySelector('.memory-chip.is-entity') && document.querySelector('.memory-chip.is-tag'))`));
  check("recall chip is marked as a possible match", /可能匹配召回\s*×1/.test(await ev(`document.querySelector('.memory-recall')?.textContent || ''`)));
  check("day buttons carry a full-date accessible name", /^\d{4} 年 \d{1,2} 月 \d{1,2} 日，\d+ 条/.test(await ev(`document.querySelector('[data-memory-day]')?.getAttribute('aria-label') || ''`)));
  check("calendar is a grid and only one cell is tabbable", await ev(`document.querySelector('[data-memory-grid]')?.getAttribute('role') === 'grid'
    && document.querySelectorAll('[data-memory-day][tabindex="0"]').length === 1`));
  // 键盘：焦点在今天的格子上，按 ← 应落到昨天（日期减一天），而不是滚页面。
  await ev(`document.querySelector('[data-memory-day="${new Date(dayStart).toISOString().slice(0, 10)}"]')?.focus()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  await sleep(250);
  check("arrow keys move focus to the previous day",
    (await ev(`document.activeElement?.getAttribute('data-memory-day')`)) === new Date(dayStart - DAY).toISOString().slice(0, 10),
    await ev(`document.activeElement?.getAttribute('data-memory-day')`));

  await pickDay(1);
  check("yesterday page 1: 30 of 35", /1–30\s*\/\s*35/.test(await ev(`document.querySelector('.memory-pager')?.innerText.replace(/\\n/g,' ')`)));
  await ev(`[...document.querySelectorAll('.memory-pager button')].find(b=>b.textContent==='下一页').click()`);
  await sleep(700);
  check("next page: 5 items, 31–35 / 35", (await ev(`document.querySelectorAll('[data-memory-item]').length`)) === 5
    && /31–35\s*\/\s*35/.test(await ev(`document.querySelector('.memory-pager')?.innerText.replace(/\\n/g,' ')`)));

  // ④ 状态过滤
  await ev(`[...document.querySelectorAll('.memory-filter button')].find(b=>b.textContent==='失效').click()`);
  await sleep(700);
  check("invalidated filter: 1 of 35", (await ev(`document.querySelectorAll('[data-memory-item]').length`)) === 1
    && /1–1\s*\/\s*1/.test(await ev(`document.querySelector('.memory-pager')?.innerText.replace(/\\n/g,' ')`)));
  check("invalidated item is visibly marked", (await ev(`document.querySelectorAll('.memory-state.is-invalidated').length`)) === 1);
  await ev(`[...document.querySelectorAll('.memory-filter button')].find(b=>b.textContent==='有效').click()`);
  await sleep(700);
  check("valid filter: 34 of 35", /\/\s*34/.test(await ev(`document.querySelector('.memory-pager')?.innerText`)));

  // ⑤ 搜索：命中与空态
  const typeSearch = async (text) => {
    await ev(`(() => { const i=document.querySelector('.memory-search input');
      const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
      set.call(i,${JSON.stringify(text)}); i.dispatchEvent(new Event('input',{bubbles:true})); return 1; })()`);
    await sleep(1100);
  };
  await typeSearch("第 7 条");
  check("search narrows to 1", (await ev(`document.querySelectorAll('[data-memory-item]').length`)) === 1);
  await typeSearch("no-such-token-xyz");
  check("no match → explicit empty text", /没有匹配的记忆/.test(await ev(`document.querySelector('.memory-drawer-empty')?.innerText`)));
  await ev(`[...document.querySelectorAll('.memory-drawer-empty button')].find(b=>/清掉筛选/.test(b.textContent))?.click()`);
  await sleep(900);
  check("clearing filters restores the day", /\/\s*35/.test(await ev(`document.querySelector('.memory-pager')?.innerText`)));

  // ⑥ 窄屏：无横溢、点阵与抽屉都还能用
  await size(390, 844, true);
  check("390px: no horizontal overflow", await ev(`document.documentElement.scrollWidth <= window.innerWidth`));
  check("390px: 30 cells still painted", (await ev(`document.querySelectorAll('[data-memory-day]').length`)) === 30);
  check("390px: cell stays square-ish", await ev(`(() => { const r=document.querySelector('[data-memory-day]').getBoundingClientRect();
    return Math.abs(r.width-r.height) <= 2 && r.width >= 30; })()`));
  check("390px: drawer tools on one row", await ev(`(() => { const s=document.querySelector('.memory-search').getBoundingClientRect();
    const f=document.querySelector('.memory-filter').getBoundingClientRect(); return f.top >= s.bottom - 1 || f.left >= s.right - 1; })()`));

  // ⑦ Esc 回到会话页
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(600);
  check("Esc closes the memory page", !(await ev(`Boolean(document.querySelector('[data-memory-view]'))`)));

  // ⑧ 没有 Hindsight：空态、零格、不说出端口/key
  await size(1280, 900);
  const dead = await startStudio(DEAD_PORT, deadDir, `http://127.0.0.1:${PORT + 40}`);
  check("second studio is up", dead.up, dead.log.join("").slice(-300));
  await send("Page.navigate", { url: `http://127.0.0.1:${DEAD_PORT}/` });
  await sleep(1800);
  const deadLogin = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(USER)},password:${JSON.stringify(PASS)}})}).then(r=>r.status)`);
  check("dead-target studio logs in", deadLogin === 200, `status ${deadLogin}`);
  await ev(`location.reload()`);
  await sleep(1500);
  await openMemory();
  const empty = await ev(`(() => ({code:document.querySelector('[data-memory-view]')?.dataset.memoryUnavailable,
    text:document.querySelector('.memory-empty')?.innerText || '', cells:document.querySelectorAll('[data-memory-day]').length}))()`);
  check("unreachable shows an explicit reason", empty.code === "unreachable" && /Hindsight 不可达/.test(empty.text), JSON.stringify(empty));
  check("unreachable paints zero cells", empty.cells === 0);
  check("reason leaks no host/port", !/:\d{2,5}/.test(empty.text) && !/127\.0\.0\.1/.test(empty.text), empty.text.split("\n")[1]);

  // ⑨ 接口层：未登录 → 401，响应里没有上游地址/key
  check("API requires auth", await ev(`fetch('/api/memory/overview',{credentials:'omit'}).then(r=>r.status)`) === 401);
  check("list API requires auth too", await ev(`fetch('/api/memory/list?limit=1',{credentials:'omit'}).then(r=>r.status)`) === 401);
  const wire = await ev(`fetch('/api/memory/overview?days=30').then(r=>r.text())`);
  check("overview payload carries no Hindsight address/key", !new RegExp(`127\\\\.0\\\\.0\\\\.1:${stub.address().port}`).test(wire) && !/api_key/i.test(wire));
  const listWire = await ev(`fetch('/api/memory/list?limit=1').then(r=>r.text())`);
  check("list payload carries no Hindsight address/key", !new RegExp(`127\\\\.0\\\\.0\\\\.1:${stub.address().port}`).test(listWire) && !/api_key/i.test(listWire));

  // ⑩ 指到「200 + 不认识的 JSON」的服务：必须报 bad_response，而不是画全 0 日历
  const badStub = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  });
  await new Promise((r) => badStub.listen(0, "127.0.0.1", r));
  const bad = await startStudio(DEAD_PORT + 10, badDir, `http://127.0.0.1:${badStub.address().port}`);
  check("third studio is up", bad.up, bad.log.join("").slice(-300));
  await send("Page.navigate", { url: `http://127.0.0.1:${DEAD_PORT + 10}/` });
  await sleep(1800);
  const badLogin = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(USER)},password:${JSON.stringify(PASS)}})}).then(r=>r.status)`);
  check("bad-shape studio logs in", badLogin === 200, `status ${badLogin}`);
  await ev(`location.reload()`);
  await sleep(1500);
  await openMemory();
  const badState = await ev(`(() => ({code:document.querySelector('[data-memory-view]')?.dataset.memoryUnavailable,
    text:document.querySelector('.memory-empty')?.innerText || '', cells:document.querySelectorAll('[data-memory-day]').length}))()`);
  check("unknown JSON shape → bad_response, not a zero calendar", badState.code === "bad_response" && badState.cells === 0, JSON.stringify(badState));
  badStub.close();

  check("no uncaught page exceptions", exceptions.length === 0, exceptions.slice(0, 3).join(" | "));
  try { ws.close(); } catch { /* gone */ }
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.stack ?? e}`);
  if (main?.log?.length) console.log(`SERVER_LOG_TAIL ${main.log.join("").slice(-800)}`);
} finally {
  stub.close();
  for (const p of procs) {
    try { process.kill(-p.pid, "SIGKILL"); } catch { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(deadDir, { recursive: true, force: true });
  fs.rmSync(badDir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
