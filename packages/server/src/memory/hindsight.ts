/**
 * Hindsight 记忆的**只读**客户端 —— 记忆页（0.44.0）唯一的服务端出口。
 *
 * 三件刻意的事：
 *
 *  · **浏览器永远拿不到 Hindsight 的地址和 key**。它们只在这里解析（环境变量 → 本机
 *    config.json → 默认 127.0.0.1:9177），面板只看到 `/api/memory/*`。
 *  · **不可用是正常结果**。Hindsight 没跑（本机只跑 API 时很常见）、bank 不存在、接口
 *    404/500，一律回 `{available:false, code, why}`，绝不用零把它补成一张假日历。
 *  · **按本地日切天**。Hindsight 的 timeseries 只给 UTC 日桶，东八区会整体偏 8 小时（凌晨
 *    写的记忆掉到前一天）。所以这里不用 timeseries：每天用 `start_date/end_date` 问一次
 *    `memories/list` 的 `total`，20ms 一条，窗口 30 天 = 90 条小请求，切出来的就是**本地日**。
 *
 * 「哪些被用过」没有可靠数据：Hindsight 的 `access_count` 从未写入、已从 schema 删除。这里
 * 的 `recall` 只从 Studio 自己的 `messages(kind=note, category=memory)` 取**最近 7 天**的
 * 召回文本，按前缀做**可能匹配**——所以它只在抽屉里出现，且必须标注「可能」。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MemoryDay, MemoryItem, MemoryListPage, MemoryOverview } from "../../../shared/src/index.js";

const DAY_MS = 86_400_000;
const DEFAULT_PORT = 9177;
const DEFAULT_BANK = "hermes";
const FETCH_TIMEOUT_MS = 4_000;
const MAX_DAYS = 90;
const MAX_LIMIT = 100;
/** 召回匹配只看最近这些天：再往前扫既慢又没有「最近用过」的含义。 */
export const RECALL_WINDOW_DAYS = 7;
const RECALL_MAX_NOTES = 800;
const RECALL_MIN_PREFIX = 24;

type Code = NonNullable<MemoryOverview["code"]>;

export interface MemoryTarget {
  baseUrl: string;
  bank: string;
  token: string;
  source: "env" | "config" | "default";
}

export interface OverviewQuery {
  days: number;
  /** minutes east of UTC (CST = +480) */
  tz: number;
  now?: number;
  /** 手动刷新：跳过 30s 缓存（`?refresh=1`）。 */
  refresh?: boolean;
}

export interface ListQuery {
  state?: string;
  type?: string;
  q?: string;
  tags?: string;
  entity?: string;
  from?: number;
  to?: number;
  limit: number;
  offset: number;
}

interface Config {
  api_url?: unknown;
  api_key?: unknown;
  bank_id?: unknown;
}

/** `<home>/hindsight/config.json`：插件自己写的那份。读不到就当没有。 */
function readConfig(): Config {
  const explicit = (process.env.HERMES_STUDIO_HINDSIGHT_CONFIG || "").trim();
  const file = explicit || path.join(os.homedir(), ".hermes", "hindsight", "config.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as Config) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 地址/key/bank 的唯一解析处。env 优先，其次 config，最后本机默认。 */
export function resolveTarget(env: NodeJS.ProcessEnv = process.env, cfg: Config = readConfig()): MemoryTarget {
  const envUrl = str(env.HERMES_STUDIO_HINDSIGHT_URL);
  const cfgUrl = str(cfg.api_url);
  const port = str(env.HERMES_STUDIO_HINDSIGHT_PORT) || String(DEFAULT_PORT);
  const baseUrl = (envUrl || cfgUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const bank = str(env.HINDSIGHT_BANK_ID) || str(cfg.bank_id) || DEFAULT_BANK;
  const token = str(env.HINDSIGHT_API_KEY) || str(cfg.api_key);
  return { baseUrl, bank, token, source: envUrl ? "env" : cfgUrl ? "config" : "default" };
}

function authHeaders(t: MemoryTarget): Record<string, string> {
  return t.token ? { authorization: `Bearer ${t.token}` } : {};
}

class Upstream extends Error {
  constructor(readonly code: Code, message: string) {
    super(message);
  }
}

async function getJson(t: MemoryTarget, pathname: string, params?: Record<string, string | number | string[] | undefined>): Promise<unknown> {
  const url = new URL(`${t.baseUrl}/v1/default/banks/${encodeURIComponent(t.bank)}${pathname}`);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === "") continue;
    // 数组参数按重复键转发（FastAPI 的 List[str] 形状）；否则 `tags=a,b` 会被当成一个标签。
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
    else url.searchParams.set(k, String(v));
  }
  let res: Response;
  try {
    res = await fetch(url, {
      headers: authHeaders(t),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    // 地址只写服务端日志：浏览器侧要的是「连不上」，不是 daemon 的端口。
    console.warn(`[memory] Hindsight 不可达：${t.baseUrl} (${msg})`);
    throw new Upstream("unreachable", `Hindsight 不可达：${msg}`);
  }
  if (res.status === 404) throw new Upstream("no_bank", `Hindsight 上没有 bank「${t.bank}」，或这个接口不存在（HTTP 404）`);
  if (res.status === 401 || res.status === 403) throw new Upstream("auth", `Hindsight 拒绝了请求（HTTP ${res.status}）`);
  if (!res.ok) throw new Upstream("upstream_error", `Hindsight 返回 HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Upstream("bad_response", "Hindsight 返回的不是 JSON");
  }
}

function failure(e: unknown, target: MemoryTarget): { available: false; code: Code; why: string; bank: string } {
  const code: Code = e instanceof Upstream ? e.code : "upstream_error";
  const why = e instanceof Upstream ? e.message : `读取 Hindsight 失败：${String((e as Error)?.message ?? e)}`;
  return { available: false, code, why, bank: target.bank };
}

// ---- 本地日 ----------------------------------------------------------------

/** 东八区 480 → 该毫秒所在的本地日序号（自 epoch 起的第几天）。 */
export function localDayIndex(ms: number, tz: number): number {
  return Math.floor((ms + tz * 60_000) / DAY_MS);
}

/** 本地日序号 → YYYY-MM-DD（不经过 Date 的本地时区，避免服务进程时区影响结果）。 */
export function localDayKey(index: number): string {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

/** 本地日序号 → 该日 00:00 的绝对毫秒。 */
export function localDayStart(index: number, tz: number): number {
  return index * DAY_MS - tz * 60_000;
}

/** 周一起算的本地周序号（0 = 周一）。 */
export function weekdayMondayFirst(index: number): number {
  // 1970-01-01 是周四；+3 让周一落在 0。
  return ((index + 3) % 7 + 7) % 7;
}

export function clampDays(raw: unknown): number {
  const n = parseQueryNumber(raw, 30);
  return Math.min(MAX_DAYS, Math.max(1, Math.round(n)));
}

export function clampTz(raw: unknown): number {
  const n = parseQueryNumber(raw, -new Date().getTimezoneOffset());
  return Math.min(840, Math.max(-840, Math.round(n)));
}

export function clampLimit(raw: unknown): number {
  const n = parseQueryNumber(raw, 30);
  return Math.min(MAX_LIMIT, Math.max(1, Math.round(n)));
}

export function clampOffset(raw: unknown): number {
  const n = parseQueryNumber(raw, 0);
  return Math.min(1_000_000, Math.max(0, Math.round(n)));
}

/** `?days=`、缺失、以及空串都等于「没给」——`Number(null) === 0` 曾把缺参读成 1 天/UTC。 */
function parseQueryNumber(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined) return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

/** 纯函数：把每天三个类型的 total 拼成日历（测试直接喂它，不起服务）。 */
export function assembleCalendar(
  days: Array<{ date: string; world: number; experience: number; observation: number; invalidated: number }>,
): MemoryDay[] {
  return days.map((d) => ({
    date: d.date,
    world: d.world,
    experience: d.experience,
    observation: d.observation,
    total: d.world + d.experience + d.observation,
    invalidated: d.invalidated,
  }));
}

// ---- overview --------------------------------------------------------------

const overviewCache = new Map<string, { at: number; value: MemoryOverview }>();
const OVERVIEW_TTL_MS = 30_000;

/** list 响应的最低形状：items 必须是数组、total 必须是数值。
 *  只有「能 parse 成 JSON」不够 —— 指错服务时 `{}` 也 parse 得动，放过去就会画一张全 0 的假日历。 */
function readPage(body: unknown): { items: Array<Record<string, unknown>>; total: number } {
  const b = body as { items?: unknown; total?: unknown } | null;
  const total = Number(b?.total);
  if (!b || !Array.isArray(b.items) || !Number.isFinite(total)) {
    throw new Upstream("bad_response", "Hindsight 的 memories/list 响应形状不认识（缺 items 数组或数值 total）");
  }
  return { items: b.items as Array<Record<string, unknown>>, total };
}

async function dayCount(t: MemoryTarget, type: string, from: number, to: number): Promise<number> {
  const page = readPage(await getJson(t, "/memories/list", {
    type, time_field: "mentioned_at", start_date: new Date(from).toISOString(),
    end_date: new Date(to).toISOString(), limit: 1, offset: 0,
  }));
  return Math.max(0, page.total);
}

async function countAll(t: MemoryTarget, params: Record<string, string | number | string[] | undefined>): Promise<number> {
  const page = readPage(await getJson(t, "/memories/list", { ...params, limit: 1, offset: 0 }));
  return Math.max(0, page.total);
}

async function invalidatedByLocalDay(t: MemoryTarget, from: number, to: number, tz: number): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const MAX_INVALIDATED = 20_000;
  let offset = 0;
  for (;;) {
    const page = readPage(await getJson(t, "/memories/list", {
      state: "invalidated", time_field: "mentioned_at",
      start_date: new Date(from).toISOString(), end_date: new Date(to).toISOString(),
      limit: 100, offset,
    }));
    for (const it of page.items) {
      const at = Date.parse(String(it.mentioned_at ?? it.date ?? ""));
      if (!Number.isFinite(at)) continue;
      const key = localDayKey(localDayIndex(at, tz));
      out.set(key, (out.get(key) ?? 0) + 1);
    }
    offset += page.items.length;
    if (!page.items.length || offset >= page.total) break;
    if (offset >= MAX_INVALIDATED) {
      // 失效条目多到这个量级说明数据已经异常；如实记一笔，不静默截断。
      console.warn(`[memory] invalidated scan stopped at ${offset}/${page.total} for ${t.baseUrl}`);
      break;
    }
  }
  return out;
}

/** 小并发地跑一组 promise：本机 daemon，8 路足够，也不会把单核的 PG 打满。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function fetchOverview(t: MemoryTarget, q: OverviewQuery): Promise<MemoryOverview> {
  const now = q.now ?? Date.now();
  const days = clampDays(q.days);
  const tz = clampTz(q.tz);
  const today = localDayIndex(now, tz);
  const first = today - (days - 1);
  const from = localDayStart(first, tz);
  const to = now;
  const cacheKey = `${t.baseUrl}|${t.bank}|${days}|${tz}|${today}`;
  const hit = overviewCache.get(cacheKey);
  if (!q.refresh && hit && now - hit.at < OVERVIEW_TTL_MS) return hit.value;

  try {
    // 健康检查先跑：一个死的 daemon 不该等 90 条超时。形状也在这里钉住 ——
    // 指到别的服务时它可能回 200 + `{}`，那不是「0 条记忆」。
    readPage(await getJson(t, "/memories/list", { limit: 1 }));
    const indices = Array.from({ length: days }, (_, i) => first + i);
    const cells = await mapLimit(indices, 8, async (index) => {
      const a = localDayStart(index, tz);
      const b = localDayStart(index + 1, tz);
      const [world, experience, observation] = await Promise.all([
        dayCount(t, "world", a, b),
        dayCount(t, "experience", a, b),
        dayCount(t, "observation", a, b),
      ]);
      return { date: localDayKey(index), world, experience, observation, invalidated: 0 };
    });

    const inv = await invalidatedByLocalDay(t, from, to, tz);
    for (const c of cells) c.invalidated = inv.get(c.date) ?? 0;

    const weekStartIndex = today - weekdayMondayFirst(today);
    const weekFrom = localDayStart(weekStartIndex, tz);
    const [all, invalidated, week] = await Promise.all([
      countAll(t, {}),
      countAll(t, { state: "invalidated" }),
      countAll(t, { time_field: "mentioned_at", start_date: new Date(weekFrom).toISOString(), end_date: new Date(to).toISOString() }),
    ]);

    const value: MemoryOverview = {
      available: true,
      bank: t.bank,
      days,
      tz,
      from,
      to,
      totals: { all, valid: Math.max(0, all - invalidated), invalidated, week },
      calendar: assembleCalendar(cells),
      generatedAt: Date.now(),
    };
    // 只留最近 4 个窗口的缓存，防止切 tz/天数把 Map 撑大。
    if (overviewCache.size > 8) overviewCache.clear();
    overviewCache.set(cacheKey, { at: now, value });
    return value;
  } catch (e) {
    return failure(e, t);
  }
}

// ---- list ------------------------------------------------------------------

function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
}

function atOf(raw: Record<string, unknown>): number | null {
  for (const key of ["mentioned_at", "date", "updated_at", "created_at"]) {
    const t = Date.parse(String(raw[key] ?? ""));
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** 纯函数：Hindsight 的一行 → 面板要的一条。 */
export function normalizeItem(raw: Record<string, unknown>): MemoryItem {
  const proof = Number(raw.proof_count);
  return {
    id: String(raw.id ?? ""),
    text: String(raw.text ?? ""),
    type: String(raw.fact_type ?? ""),
    state: String(raw.state ?? "valid"),
    entities: asStringArray(raw.entities),
    tags: asStringArray(raw.tags),
    at: atOf(raw),
    ...(Number.isFinite(proof) ? { proofCount: proof } : {}),
  };
}

export async function fetchList(t: MemoryTarget, q: ListQuery): Promise<MemoryListPage> {
  try {
    const page = readPage(await getJson(t, "/memories/list", {
      state: q.state, type: q.type, q: q.q,
      ...(q.tags ? { tags: q.tags.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
      entity_id: q.entity,
      time_field: "mentioned_at",
      ...(q.from !== undefined ? { start_date: new Date(q.from).toISOString() } : {}),
      ...(q.to !== undefined ? { end_date: new Date(q.to).toISOString() } : {}),
      limit: q.limit, offset: q.offset,
    }));
    return {
      available: true,
      bank: t.bank,
      items: page.items.map(normalizeItem),
      total: page.total,
      limit: q.limit,
      offset: q.offset,
      recallWindowDays: 0,
    };
  } catch (e) {
    return { ...failure(e, t), items: [], total: 0, limit: q.limit, offset: q.offset, recallWindowDays: 0 };
  }
}

// ---- 「可能被召回过」 --------------------------------------------------------

export interface RecallNote {
  at: number;
  items: Array<{ text?: unknown }>;
}

/** 召回条目与记忆正文都可能带 Hindsight 的 " | When: … | Involving: …" 尾巴。 */
export function normalizeRecallText(text: string): string {
  return text
    .replace(/\s*\|\s*When:.*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** 前缀键：48 字符优先，短文本退到 32；短于下限不建键（否则 "用户要求…" 会全员命中）。 */
export function recallKey(text: string): string | null {
  const s = normalizeRecallText(text);
  if (s.length < RECALL_MIN_PREFIX) return null;
  return s.slice(0, 48);
}

/** 纯函数：从 note 行建「前缀 → 出现次数」的索引。 */
export function buildRecallIndex(notes: RecallNote[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const note of notes) {
    for (const item of note.items ?? []) {
      const text = typeof item?.text === "string" ? item.text : "";
      const key = recallKey(text);
      if (!key) continue;
      index.set(key, (index.get(key) ?? 0) + 1);
    }
  }
  return index;
}

/** 纯函数：一条记忆在索引里能对上几次（可能匹配）。 */
export function recallMatches(text: string, index: Map<string, number>): number {
  const key = recallKey(text);
  return key ? index.get(key) ?? 0 : 0;
}

/** 把召回标记只挂在**这一页**的记忆上；没有索引就原样返回。 */
export function attachRecall(items: MemoryItem[], index: Map<string, number>, windowDays: number): MemoryItem[] {
  if (!windowDays) return items;
  return items.map((it) => {
    const matches = recallMatches(it.text, index);
    return matches ? { ...it, recall: { matches, windowDays } } : it;
  });
}
