// #149 ——「create --title 给的名字被首帧覆盖」+「【】开头消息的切片被误判 llm，真模型标题同级被丢」。
//
// 两层都要有证据（任何一层回退都要转红）：
//   A. 带标题创建的行被钉在 operator 档：首回合的切片帧与模型标题帧都改不了它；生成名只更新
//      auto_title 兜底（清掉改名后落回模型标题），已 rename 的语义不变。
//   B. 以 `【` 装饰开头的首条消息：agent 推来的切片（经 cleanAgentTitle 剥括号）仍判成「操作者
//      原话的切片」= agent 档，几秒后到达的模型标题能接管；不带装饰/短首行照旧。
//
// Part A 是进程内单测（真 Store + title.ts 函数），Part B 起一台一次性 server，mock 用
// MOCK_TITLE_STAGE=1 复刻 hermes 的两帧形状（切片 48 词边界 … → 模型标题）。
//   npx tsx scripts/qa/title-pin-sweep.mts
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const BRACKET_PROMPT =
  "【任务】把行情看板 :8790 打通公网 + 家里局域网 HTTPS（照 Hermes Studio 的形状来），先给方案再动手，别改我机器上的现有配置";
const SHORT_PROMPT = "看下新issue";
const LLM_TITLE = "模型短标题";
const OP_NAME = "我的短标题";

// ── Part A1: isPromptSliceText — 装饰开头 ─────────────────────────────────────────────────────
{
  const { isPromptSliceText } = await import("../../packages/server/src/title.js");
  const { cleanAgentTitle, deriveTitle } = await import("../../packages/server/src/title.js");
  // 与 agent 同款切片（48 词边界 …）再经 cleanAgentTitle：开头 `【` 被剥掉
  const rawSlice = deriveTitle(BRACKET_PROMPT);
  const cleaned = cleanAgentTitle(rawSlice);
  check("fixture: the cleaned slice drops the opening bracket", Boolean(cleaned) && !cleaned!.startsWith("【") && cleaned!.includes("…"),
    JSON.stringify({ rawSlice, cleaned }));
  check("A1 a bracketed-long slice frame is still recognised as the operator's own words (agent tier)",
    isPromptSliceText(cleaned!, [BRACKET_PROMPT]));
  check("A1 …and a genuine model title is not", !isPromptSliceText(LLM_TITLE, [BRACKET_PROMPT]));
  const shortRaw = deriveTitle(`【任务】${SHORT_PROMPT}`);
  check("A1 b a bracketed SHORT opener matches by equality too",
    isPromptSliceText(cleanAgentTitle(shortRaw)!, [`【任务】${SHORT_PROMPT}`]),
    JSON.stringify({ shortRaw, cleaned: cleanAgentTitle(shortRaw) }));
  check("A1 c plain prompts still work (regression)", isPromptSliceText(deriveTitle(BRACKET_PROMPT)!, [BRACKET_PROMPT]));
}

// ── Part A2: store — operator pin + auto_title fallback ───────────────────────────────────────
{
  const { Store } = await import("../../packages/server/src/store/store.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agentus-title-pin-"));
  const store = new Store(path.join(dir, "hermes-studio.sqlite"));
  const SID = "sess_title_pin";
  store.upsertSession({
    id: SID, backend: "mock", acpSessionId: null, cwd: "/tmp", title: OP_NAME, status: "ready",
    pid: null, createdAt: Date.now(), closedAt: null,
  } as never);
  // 与 create() 里现在做的事一致：显式标题走 rename 门，钉 operator 档
  store.renameSession(SID, OP_NAME, null);
  check("A2a an explicitly titled create is pinned at operator rank",
    (store as unknown as { getSessionRow?: unknown }) && store.getSession(SID)?.titleSrc === "operator",
    String(store.getSession(SID)?.titleSrc));

  store.setAutoTitle(SID, "切片帧的名字", { src: "agent" });
  store.setAutoTitle(SID, LLM_TITLE, { src: "llm" });
  check("A2b no generated name moves the operator's title",
    store.getSession(SID)?.title === OP_NAME, String(store.getSession(SID)?.title));
  check("A2c …but the generated name updates the auto_title fallback",
    store.getSession(SID)?.autoTitle === LLM_TITLE, String(store.getSession(SID)?.autoTitle));

  store.renameSession(SID, null, null);
  check("A2d clearing the name falls back to the latest generated one",
    store.getSession(SID)?.title === LLM_TITLE && store.getSession(SID)?.titleSrc === "agent",
    JSON.stringify({ title: store.getSession(SID)?.title, src: store.getSession(SID)?.titleSrc }));

  // 生成名之间的抖动规则不变：同级/更低的生成名不更新标题（title-blank-sweep 同款）
  store.setAutoTitle(SID, "第二个 agent 名", { src: "agent" });
  check("A2e same-rank generated churn still leaves the title alone",
    store.getSession(SID)?.title === LLM_TITLE, String(store.getSession(SID)?.title));
  store.close?.();
}

// ── Part B: E2E — 真 server + mock 两帧 ───────────────────────────────────────────────────────
const freePort = () => new Promise<number>((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-title-pin-e2e-"));
const BASE = `http://127.0.0.1:${PORT}`;
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: {
    ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA,
    MOCK_TITLE_STAGE: "1", MOCK_TITLE_SLICE: "hermes", MOCK_TITLE_LLM: LLM_TITLE, MOCK_TITLE_LLM_MS: "300",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const stop = () => { try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ } };
process.on("exit", stop);

try {
  let up = false;
  for (let i = 0; i < 150 && !up; i += 1) {
    up = await fetch(`${BASE}/healthz`).then((r) => r.ok).catch(() => false);
    if (!up) await sleep(200);
  }
  if (!up) throw new Error(`server never came up:\n${log.slice(-1200)}`);
  const token = readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
  const api = async (p: string, init: RequestInit = {}) => {
    const r = await fetch(`${BASE}${p}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const t = await r.text();
    try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; }
  };
  const rowOf = async (id: string) => {
    const rows = (await api("/api/sessions")).body?.live ?? [];
    return rows.find((r: { id: string }) => r.id === id) ?? null;
  };
  const make = async (title?: string) => {
    const body = title ? { backend: "mock", cwd: "/tmp", title } : { backend: "mock", cwd: "/tmp" };
    const made = await api("/api/sessions", { method: "POST", body: JSON.stringify(body) });
    const id = made.body?.id as string;
    for (let i = 0; i < 100; i += 1) {
      const r = await rowOf(id);
      if (r?.status === "ready") return id;
      await sleep(200);
    }
    throw new Error(`session ${id} never became ready`);
  };
  const promptAndSettle = async (id: string, text: string) => {
    await api(`/api/sessions/${id}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
    // 等首帧切片 + 0.3s 后的模型标题帧都落地（mock 回完 answer 后留一点余量）
    await sleep(2600);
    return rowOf(id);
  };

  // B1: create --title + `【…` 开头的长消息 → 操作者的名字保持不变，autoTitle 兜底到模型标题
  const b1 = await make(OP_NAME);
  const r1 = await promptAndSettle(b1, BRACKET_PROMPT);
  check("B1 create --title survives the opening turn of a bracketed prompt",
    r1?.title === OP_NAME, JSON.stringify({ title: r1?.title, autoTitle: r1?.autoTitle }));
  check("B1 …and the model's name sits in the autoTitle fallback",
    r1?.autoTitle === LLM_TITLE, JSON.stringify({ autoTitle: r1?.autoTitle }));

  // B2: 无标题 + `【…` 开头的长消息 → 切片判 agent 档，模型标题接管（#149 层 B）
  const b2 = await make();
  const r2 = await promptAndSettle(b2, BRACKET_PROMPT);
  check("B2 a bracketed opener without --title ends up wearing the MODEL title (slice was tiered agent)",
    r2?.title === LLM_TITLE, JSON.stringify({ title: r2?.title }));

  // B3: create --title + 普通短消息 → 名字仍是操作者的（回归）
  const b3 = await make(OP_NAME);
  const r3 = await promptAndSettle(b3, SHORT_PROMPT);
  check("B3 create --title survives a plain short opener too", r3?.title === OP_NAME, JSON.stringify({ title: r3?.title }));

  // B4: 无标题 + 普通短消息 → 自动命名照旧（回归）
  const b4 = await make();
  const r4 = await promptAndSettle(b4, SHORT_PROMPT);
  check("B4 an untitled session is still auto-named (slack regression)", r4?.title === LLM_TITLE, JSON.stringify({ title: r4?.title }));

  // B5: rename 语义不变
  const b5 = await make();
  await promptAndSettle(b5, SHORT_PROMPT);
  const ren = await api(`/api/sessions/${b5}/rename`, { method: "POST", body: JSON.stringify({ title: "手改的名字" }) });
  check("B5 fixture: rename endpoint accepted", ren.status === 200, String(ren.status));
  const r5 = await promptAndSettle(b5, "第二轮：再补充一点 token 刷新的方式");
  check("B5 a manual rename still wins over later generated names", r5?.title === "手改的名字", JSON.stringify({ title: r5?.title }));

  for (const id of [b1, b2, b3, b4, b5]) await api(`/api/sessions/${id}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  fail += 1;
  console.log(`FAIL  harness error: ${(e as Error)?.stack ?? e}`);
} finally {
  stop();
  await sleep(300);
}
console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
