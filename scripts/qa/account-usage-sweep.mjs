// QA: #175 account usage in the model picker — server endpoint + REAL DOM at desktop and phone widths.
//
//   node scripts/qa/account-usage-sweep.mjs
//
// Spawns its own throwaway Studio (temp data dir, temp HOME, headless Edge). Nothing live is touched.
// Covers both surfaces that share ModelList:
//   · the chat composer picker (real click on a Codex summary in a group header → details);
//   · the new-session dialog picker (same grouped list over the backend's cached handshake);
//   · Codex = remaining % + reset countdown + reset credits, exhausted rows greyed;
//   · DeepSeek = balance only (`¥33.12`), with the raw `Balance:` detail line filtered out;
//   · a provider with no usage (mock) gets no summary button and no layout change;
//   · 390 / 360 / 320px: list, headers, summary buttons and details stay inside the viewport and do
//     not overflow horizontally.
//
// Screenshots: ACCOUNT_USAGE_SHOT_DIR (default /Users/liang/.hermes/cache/scratch).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const PORT = 19120 + Math.floor(Math.random() * 400);
const CDP_PORT = 20120 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "account-usage-qa-"));
const DATA = path.join(ROOT, "data");
const HOME = path.join(ROOT, "home");
const QA_HOME = path.join(ROOT, "qa-home");
const FIX = path.join(ROOT, "fixtures");
const SHOTS = process.env.ACCOUNT_USAGE_SHOT_DIR || "/Users/liang/.hermes/cache/scratch";
for (const d of [DATA, HOME, QA_HOME, FIX, SHOTS]) fs.mkdirSync(d, { recursive: true });
fs.mkdirSync(path.join(HOME, ".hermes", "cron"), { recursive: true });
fs.writeFileSync(path.join(HOME, ".hermes", "cron", "jobs.json"), JSON.stringify({ updated_at: "2026-12-19T00:00:00+08:00", jobs: [] }));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const now = Date.now();
const sessionReset = new Date(now + (2 * 60 + 40) * 60_000 + 90_000).toISOString();
const weeklyReset = new Date(now + ((5 * 24 + 3) * 60 + 2) * 60_000).toISOString();
const codexRaw = {
  provider: "openai-codex", source: "usage_api", title: "Account limits", plan: "Plus",
  fetched_at: new Date(now).toISOString(),
  windows: [
    { label: "Session", used_percent: 37, resets_at: sessionReset, detail: null },
    { label: "Weekly", used_percent: 100, resets_at: weeklyReset, detail: null },
  ],
  details: ["You have 1 reset banked - use /usage reset to activate", "Credits balance: $12.50"],
  unavailable_reason: null, reset_credits: 1, balance: null,
};
const deepseekRaw = {
  provider: "deepseek", source: "balance_api", title: "DeepSeek balance", plan: null,
  fetched_at: new Date(now).toISOString(), windows: [],
  details: ["Balance: CNY 33.12 (granted 0.00, topped up 33.12)"],
  unavailable_reason: null, reset_credits: null,
  balance: { available: true, entries: [{ currency: "CNY", total_balance: "33.12", granted_balance: "0.00", topped_up_balance: "33.12" }] },
};
fs.writeFileSync(path.join(FIX, "codex.json"), JSON.stringify(codexRaw));
fs.writeFileSync(path.join(FIX, "deepseek.json"), JSON.stringify(deepseekRaw));

const wrapper = path.join(ROOT, "usage-qa-backend.sh");
const mockAgent = path.join(REPO, "packages/server/mock/agent.mjs");
fs.writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = "usage" ]; then
  case " $* " in
    *" --provider openai-codex "*) cat "${FIX}/codex.json"; exit 0;;
    *" --provider deepseek "*) cat "${FIX}/deepseek.json"; exit 0;;
  esac
  echo "No account usage available for provider: no credential is configured for it." >&2
  exit 1
fi
exec "${process.execPath}" "${mockAgent}" "$@"
`, { mode: 0o755 });

const serverEnv = () => {
  const env = {
    ...process.env,
    HOME, HERMES_HOME: path.join(HOME, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_DEV: "0",
    HERMES_STUDIO_USERNAME: "qa175", HERMES_STUDIO_PASSWORD: "qa175-pass-1",
    HERMES_STUDIO_WATCH_RUNTIME: "0", HERMES_STUDIO_WATCH_OBSERVER: "0", HERMES_STUDIO_CRON_BRIDGE_MS: "100000",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_AUTH", "HERMES_STUDIO_COCKPIT_TOKEN",
    "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION_ID", "HERMES_STUDIO_COCKPIT_ROLE",
    "STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_SESSION_ROLE"]) delete env[k];
  return env;
};
let serverLog = "";
const server = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
  cwd: REPO, env: serverEnv(), stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (b) => { serverLog += String(b); });
server.stderr.on("data", (b) => { serverLog += String(b); });
let edge = null;
let ws = null;
let tabId = null;
try {
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw new Error(`server exited: ${serverLog.slice(-1500)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) { up = true; break; } } catch { /* booting */ }
    await sleep(120);
  }
  if (!up) throw new Error(`server did not start: ${serverLog.slice(-1500)}`);

  const token = fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
  const api = async (p, init = {}, auth = true) => {
    const r = await fetch(`${BASE}${p}`, {
      ...init,
      headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
    });
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body, text };
  };

  // ---- unauthenticated gate ----------------------------------------------------------------
  const anon = await api("/api/account-usage", {}, false);
  check("account-usage endpoint sits behind the auth gate", anon.status === 401, `HTTP ${anon.status}`);

  // ---- seed the QA backend row + one session so its handshake is cached ---------------------
  const backendId = "usage-qa";
  const extraModels = [
    { modelId: "openai-codex:gpt-5.2", name: "OpenAI Codex · gpt-5.2", description: "Provider: OpenAI Codex" },
    { modelId: "deepseek:deepseek-chat", name: "DeepSeek · deepseek-chat", description: "Provider: DeepSeek" },
  ];
  const seeded = await api("/api/backends", {
    method: "POST",
    body: JSON.stringify({
      id: backendId, label: "QA usage backend", kind: "hermes", cmd: wrapper, args: ["acp"],
      env: { MOCK_EXTRA_MODELS: JSON.stringify(extraModels) }, home: QA_HOME, profile: "qa-usage", cwd: ROOT,
      notes: "qa: #175 account usage sweep", nativePlanSource: "none", defaultMode: null,
    }),
  });
  check("QA backend row seeded", seeded.status === 201, `HTTP ${seeded.status} ${seeded.text.slice(0, 120)}`);

  const created = await api("/api/sessions", {
    method: "POST", body: JSON.stringify({ backend: backendId, cwd: "/tmp", title: "usage sweep (auto-delete)" }),
  });
  const sid = created.body?.id;
  check("QA mock session created", created.status === 201 && Boolean(sid), `HTTP ${created.status} ${created.text.slice(0, 120)}`);
  let live = null;
  for (let i = 0; i < 100; i++) {
    const list = (await api("/api/sessions")).body;
    live = [...(list?.live ?? []), ...(list?.cold ?? []), ...(list?.archived ?? [])].find((s) => s.id === sid);
    if (live?.status === "ready" && (live?.models?.availableModels ?? []).length >= 6) break;
    await sleep(200);
  }
  const liveModels = live?.models?.availableModels ?? [];
  check("session is ready with the provider-group fixture models",
    live?.status === "ready" && liveModels.some((m) => (typeof m === "string" ? m : m.modelId) === "openai-codex:gpt-5.2")
    && liveModels.some((m) => (typeof m === "string" ? m : m.modelId) === "deepseek:deepseek-chat"),
    `${live?.status} · ${liveModels.length} models`);

  // ---- server endpoint contract -------------------------------------------------------------
  const usage1 = await api(`/api/account-usage?backend=${encodeURIComponent(backendId)}`);
  const codexDoc = usage1.body?.providers?.["openai-codex"];
  const dsDoc = usage1.body?.providers?.deepseek;
  check("endpoint returns 200 with Codex + DeepSeek providers", usage1.status === 200
    && codexDoc?.windows?.length === 2 && dsDoc?.balance?.entries?.[0]?.total_balance === "33.12",
    `HTTP ${usage1.status} ${usage1.text.slice(0, 180)}`);
  check("server normalized structured reset_credits and balance",
    codexDoc?.reset_credits === 1 && codexDoc?.balance === null
    && dsDoc?.reset_credits === null && dsDoc?.balance?.available === true);
  const usage2 = await api(`/api/account-usage?backend=${encodeURIComponent(backendId)}`);
  check("second read inside 60s returns the same cached snapshot (same fetched_at + windows)",
    usage2.body?.providers?.["openai-codex"]?.fetched_at === codexDoc?.fetched_at
    && JSON.stringify(usage2.body?.providers?.["openai-codex"]?.windows) === JSON.stringify(codexDoc?.windows),
    `${codexDoc?.fetched_at} vs ${usage2.body?.providers?.["openai-codex"]?.fetched_at}`);
  const unknown = await api(`/api/account-usage?backend=${encodeURIComponent("nope-" + Date.now())}`);
  check("unknown backend fails silently with empty providers", unknown.status === 200
    && Object.keys(unknown.body?.providers ?? {}).length === 0);

  // ---- headless Edge ------------------------------------------------------------------------
  edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--no-sandbox",
    "--window-size=1440,900", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(ROOT, "edge")}`, "about:blank"], { stdio: "ignore" });
  let cdpUp = false;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${CDP}/json/version`)).ok) { cdpUp = true; break; } } catch { /* wait */ } await sleep(150); }
  if (!cdpUp) throw new Error("Edge CDP did not come up");

  const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
  tabId = tab.id;
  await sleep(1800);
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let cdpId = 0; const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id); waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); }
  };
  const send = (m, p = {}, to = 30000) => new Promise((res, rej) => {
    const mid = ++cdpId; const timer = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + m)); }, to);
    waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
    ws.send(JSON.stringify({ id: mid, method: m, params: p }));
  });
  const ev = async (x, to = 30000) => {
    const r = await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true }, to);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
    return r.result.value;
  };
  const until = async (expr, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await ev(`Boolean(${expr})`).catch(() => false)) return true; await sleep(250); }
    return false;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    const p = path.join(SHOTS, name); fs.writeFileSync(p, Buffer.from(r.data, "base64")); console.log(`      shot → ${p}`);
  };
  const setViewport = async (w, h) => {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
    await sleep(500);
  };
  const clickSel = async (sel) => {
    const box = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)});
      if (!b) return null; b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      const x = Math.round((r.left + r.right) / 2), y = Math.round((r.top + r.bottom) / 2);
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: Boolean(hit && (b === hit || b.contains(hit))) }; })()`);
    if (!box) throw new Error(`no element for ${sel}`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
    }
    await sleep(350);
    return box;
  };

  const login = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'include',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:'qa175',password:'qa175-pass-1'})}).then(r=>r.status)`);
  check("browser logged into the isolated server", login === 200, `HTTP ${login}`);

  // ================= chat composer picker ====================================================
  await setViewport(1440, 900);
  await ev(`location.href = ${JSON.stringify(BASE)} + '/?session=' + ${JSON.stringify(sid)}`).catch(() => {});
  const chatUp = await until(`document.querySelector('.composer textarea') && document.querySelector('.session-item.active')`, 20000);
  check("chat composer is up on the QA session", chatUp);
  if (!chatUp) throw new Error("chat page did not boot: " + (await ev("document.body.innerText.slice(0, 600)")));
  await clickSel('button[data-testid="tb-model"]');
  await until(`document.querySelector('.tb-list')`);
  const usageAppeared = await until(`document.querySelector('.tb-list .tb-group-usage[data-usage-provider="openai-codex"]')
    && document.querySelector('.tb-list .tb-group-usage[data-usage-provider="deepseek"]')`, 20000);
  check("account-usage fetch paints both summaries in their provider group headers", usageAppeared,
    (await ev(`(() => [...document.querySelectorAll('.tb-list .tb-group-head')].map(h => ({ p: h.dataset.provider, u: h.querySelector('.tb-group-usage')?.textContent?.trim() ?? null })))()`)).toString());
  if (!usageAppeared) throw new Error("usage summaries never appeared: " + (await ev("document.body.innerText.slice(-900)")));

  const heads = await ev(`(() => [...document.querySelectorAll('.tb-list .tb-group-head')].map(h => ({
    provider: h.dataset.provider,
    usage: h.querySelector('.tb-group-usage')?.textContent?.trim() ?? null,
    cls: h.querySelector('.tb-group-usage')?.className ?? null,
    aria: h.querySelector('.tb-group-usage')?.getAttribute('aria-label') ?? null,
  })))()`);
  const codexHead = heads.find((h) => h.aria?.startsWith("openai-codex usage details"));
  const dsHead = heads.find((h) => h.aria?.startsWith("deepseek usage details"));
  const mockHead = heads.find((h) => h.provider === "mock");
  check("Codex header shows bottleneck remaining + reset countdown and is crit (100% weekly used)",
    Boolean(codexHead) && /^0% · \d+d \d+h$/.test(codexHead.usage ?? "") && /\bcrit\b/.test(codexHead.cls ?? ""),
    JSON.stringify(codexHead));
  check("DeepSeek header shows labelled balance", dsHead?.usage === "余额 ¥33.12" && !/\bcrit\b/.test(dsHead.cls ?? ""), JSON.stringify(dsHead));
  check("provider without usage (mock) has no summary button", mockHead?.usage === null, JSON.stringify(mockHead));
  check("the model list is still grouped by provider", heads.length >= 3, heads.map((h) => h.provider).join(", "));
  const exhausted = await ev(`(() => [...document.querySelectorAll('.tb-list .tb-opt[data-quota-out="1"]')].map(x => ({
    model: x.dataset.model, opacity: getComputedStyle(x).opacity })))()`);
  check("models under the exhausted Codex window are greyed",
    exhausted.length >= 1 && exhausted.every((x) => Number(x.opacity) < 0.8) && exhausted.every((x) => String(x.model).startsWith("openai-codex:")),
    JSON.stringify(exhausted));

  const codexClick = await clickSel('.tb-list .tb-group-usage[data-usage-provider="openai-codex"]');
  check("Codex summary button is actually hit-testable (not covered)", codexClick.hit === true, JSON.stringify(codexClick));
  check("clicking the summary keeps the picker open (no accidental option pick)", await ev(`Boolean(document.querySelector('.tb-list'))`));
  const codexDetailVisible = await until(`document.querySelector('.tb-usage-detail[data-usage-detail="openai-codex"]')`);
  check("clicking the summary opens Codex details in place", codexDetailVisible);
  const codexDetail = await ev(`(() => { const d = document.querySelector('.tb-usage-detail[data-usage-detail="openai-codex"]');
    if (!d) return null;
    return { text: d.innerText, windows: [...d.querySelectorAll('.tb-usage-window')].map(w => w.innerText),
      credit: d.querySelector('.tb-usage-credit')?.innerText ?? null, notes: d.querySelector('.tb-usage-notes')?.innerText ?? null }; })()`);
  check("Codex detail names the plan, both windows, left %, used %, reset countdown and reset credits",
    /Plan\s+Plus/.test(codexDetail?.text ?? "")
    && codexDetail?.windows?.some((w) => /Session/i.test(w) && /63% left/.test(w) && /37% used/.test(w) && /resets in 2:4\d/.test(w))
    && codexDetail?.windows?.some((w) => /Weekly/i.test(w) && /0% left/.test(w) && /100% used/.test(w) && /resets in \d+d \d+h/.test(w))
    && /Reset credits\s+1/.test(codexDetail?.credit ?? ""),
    JSON.stringify(codexDetail));
  check("Codex details drop the duplicate raw 'reset banked' line but keep other notes",
    !/reset banked/i.test(codexDetail?.notes ?? "") && /Credits balance: \$12\.50/.test(codexDetail?.notes ?? ""),
    codexDetail?.notes);

  const dsClick = await clickSel('.tb-list .tb-group-usage[data-usage-provider="deepseek"]');
  check("DeepSeek summary button is hit-testable", dsClick.hit === true);
  check("clicking DeepSeek opens balance details (no plan/windows)", await until(`document.querySelector('.tb-usage-detail[data-usage-detail="deepseek"]')`));
  const dsDetail = await ev(`(() => { const d = document.querySelector('.tb-usage-detail[data-usage-detail="deepseek"]');
    if (!d) return null;
    return { text: d.innerText, windows: d.querySelectorAll('.tb-usage-window').length,
      balance: d.querySelector('.tb-usage-balance')?.innerText ?? null, notes: d.querySelector('.tb-usage-notes')?.innerText ?? null }; })()`);
  check("DeepSeek detail shows the balance total + granted/topped-up split, not a quota meter",
    /¥33\.12/.test(dsDetail?.balance ?? "") && /granted ¥0\.00/.test(dsDetail?.balance ?? "")
    && /topped up ¥33\.12/.test(dsDetail?.balance ?? "") && dsDetail?.windows === 0 && !/Balance:/.test(dsDetail?.text ?? ""),
    JSON.stringify(dsDetail));
  await shot("account-usage-chat-1440.png");

  // toggling the same summary closes its detail
  await clickSel('.tb-list .tb-group-usage[data-usage-provider="deepseek"]');
  check("clicking the same summary again closes its detail (toggle)",
    await ev(`!document.querySelector('.tb-usage-detail[data-usage-detail="deepseek"]')`));
  // re-open DeepSeek (Codex is still open) for the narrow-width layout audit
  await clickSel('.tb-list .tb-group-usage[data-usage-provider="deepseek"]');
  await until(`document.querySelector('.tb-usage-detail[data-usage-detail="openai-codex"]') && document.querySelector('.tb-usage-detail[data-usage-detail="deepseek"]')`);

  // ================= phone widths ============================================================
  for (const [w, h] of [[390, 844], [360, 780], [320, 700]]) {
    await setViewport(w, h);
    // Open the picker fresh at each width: the real phone path is a fresh popover fit, not a
    // desktop sheet dragged narrower mid-open.
    if (await ev(`Boolean(document.querySelector('.tb-list'))`)) { await clickSel('button[data-testid="tb-model"]'); await sleep(150); }
    await clickSel('button[data-testid="tb-model"]');
    await until(`document.querySelector('.tb-list')`);
    await until(`document.querySelector('.tb-list .tb-group-usage[data-usage-provider="openai-codex"]')
      && document.querySelector('.tb-list .tb-group-usage[data-usage-provider="deepseek"]')`, 15000);
    await clickSel('.tb-list .tb-group-usage[data-usage-provider="openai-codex"]');
    await clickSel('.tb-list .tb-group-usage[data-usage-provider="deepseek"]');
    await until(`document.querySelector('.tb-list .tb-usage-detail[data-usage-detail="openai-codex"]')
      && document.querySelector('.tb-list .tb-usage-detail[data-usage-detail="deepseek"]')`);
    const m = await ev(`(() => {
      const list = document.querySelector('.tb-list');
      const lr = list.getBoundingClientRect();
      const heads = [...list.querySelectorAll('.tb-group-head')].map(h => { const r = h.getBoundingClientRect(); return { p: h.dataset.provider, l: r.left, r: r.right }; });
      const usage = [...list.querySelectorAll('.tb-group-usage')].map(b => { const r = b.getBoundingClientRect(); return { p: b.dataset.usageProvider, l: r.left, r: r.right, sw: b.scrollWidth, cw: b.clientWidth }; });
      const details = [...list.querySelectorAll('.tb-usage-detail')].map(d => { const r = d.getBoundingClientRect(); return { p: d.dataset.usageDetail, l: r.left, r: r.right, sw: d.scrollWidth, cw: d.clientWidth }; });
      return { vw: window.innerWidth, vh: window.innerHeight, list: { l: lr.left, r: lr.right, t: lr.top, b: lr.bottom, sw: list.scrollWidth, cw: list.clientWidth }, heads, usage, details };
    })()`);
    const inside = (x) => x.l >= -1 && x.r <= m.vw + 1;
    check(`at ${w}px the model list is inside the viewport`, inside(m.list) && m.list.b <= m.vh + 1, JSON.stringify(m.list));
    check(`at ${w}px every group header and summary stays inside the list`,
      m.heads.every(inside) && m.usage.every(inside) && m.usage.every((u) => u.l >= m.list.l - 1 && u.r <= m.list.r + 1),
      JSON.stringify({ heads: m.heads, usage: m.usage }));
    check(`at ${w}px both details stay inside the viewport and do not overflow horizontally`,
      m.details.length === 2 && m.details.every(inside) && m.details.every((d) => d.sw <= d.cw + 2)
      && m.list.sw <= m.list.cw + 2,
      JSON.stringify({ list: m.list, details: m.details }));
    if (w === 390 || w === 320) await shot(`account-usage-chat-${w}.png`);
  }

  // ================= new-session dialog (same ModelList, cached handshake) ===================
  // Open the dialog at desktop width (the rail's ＋ button is hidden on a phone), pick the QA row,
  // then switch to 390px — the operator's phone shape for the dialog itself.
  await setViewport(1440, 900);
  await ev(`location.href = ${JSON.stringify(BASE)}`).catch(() => {});
  await until(`document.querySelector('.new-btn')`, 20000);
  await clickSel('.new-btn');
  const modalUp = await until(`document.querySelector('.modal.start-page')`);
  check("new-session dialog opened", modalUp);
  const cardsUp = await until(`document.querySelectorAll('.modal.start-page .be-card').length > 1`, 15000);
  check("start page lists backend cards", cardsUp);
  const pickedBackend = await ev(`(() => { const b = [...document.querySelectorAll('.modal.start-page .be-card')]
    .find(x => (x.textContent || '').includes('QA usage backend')); if (!b) return false; b.click(); return true; })()`);
  check("QA backend is offered and selectable on the start page", pickedBackend,
    await ev(`JSON.stringify([...document.querySelectorAll('.modal.start-page .be-card')].map(x => x.innerText.trim()))`));
  const startModelReady = await until(`document.querySelector('.modal.start-page [data-testid="start-model"]')`, 10000);
  check("QA backend's cached handshake offers a model picker on the start page", startModelReady);
  await setViewport(390, 844);
  await sleep(500);
  await clickSel('.modal.start-page [data-testid="start-model"]');
  await until(`document.querySelector('.modal.start-page .tb-list')`);
  const startUsage = await until(`document.querySelector('.modal.start-page .tb-group-usage[data-usage-provider="openai-codex"]')
    && document.querySelector('.modal.start-page .tb-group-usage[data-usage-provider="deepseek"]')`, 20000);
  check("start-page picker shows the same group-header summaries", startUsage);
  const startHeads = await ev(`(() => [...document.querySelectorAll('.modal.start-page .tb-group-usage')].map(b => b.textContent.trim()))()`);
  check("start-page Codex / DeepSeek summary text matches", startHeads.includes("余额 ¥33.12") && startHeads.some((t) => /^0% · \d+d \d+h$/.test(t)),
    JSON.stringify(startHeads));
  await clickSel('.modal.start-page .tb-group-usage[data-usage-provider="deepseek"]');
  const startDetail = await until(`document.querySelector('.modal.start-page .tb-usage-detail[data-usage-detail="deepseek"]')`);
  check("start-page DeepSeek summary opens its balance detail", startDetail && /¥33\.12/.test(await ev(`document.querySelector('.modal.start-page .tb-usage-detail').innerText`)));
  const startFit = await ev(`(() => { const list = document.querySelector('.modal.start-page .tb-list'); const d = document.querySelector('.modal.start-page .tb-usage-detail');
    const lr = list.getBoundingClientRect(); const dr = d.getBoundingClientRect();
    return { vw: innerWidth, vh: innerHeight, list: { l: lr.left, r: lr.right, t: lr.top, b: lr.bottom },
      detail: { l: dr.left, r: dr.right, sw: d.scrollWidth, cw: d.clientWidth } }; })()`);
  check("start-page details fit the 390px viewport without horizontal overflow",
    startFit.list.l >= -1 && startFit.list.r <= startFit.vw + 1 && startFit.list.t >= 0 && startFit.list.b <= startFit.vh + 1
    && startFit.detail.r <= startFit.vw + 1 && startFit.detail.sw <= startFit.detail.cw + 2, JSON.stringify(startFit));
  await shot("account-usage-start-390.png");
} catch (e) {
  console.log("THREW:", e?.stack ?? e);
  fail++;
} finally {
  try { if (tabId) await fetch(`${CDP}/json/close/${tabId}`); } catch { /* gone */ }
  try { ws?.close?.(); } catch { /* noop */ }
  try { edge?.kill("SIGKILL"); } catch { /* gone */ }
  try { server.kill("SIGKILL"); } catch { /* gone */ }
  await sleep(250);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
}
console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);
