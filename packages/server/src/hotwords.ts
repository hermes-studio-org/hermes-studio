// Hotwords: fixed + dynamic, both feeding the same place (the ASR request).
//
// DashScope gives two channels and we use them where each is strongest:
//  * instant `vocabulary` ({"词": 权重}) on the streaming WebSocket — decoded-side bias,
//    exactly the mechanism the operator named ("固定热词");
//  * a system-message word list on the OpenAI-compatible batch route — the docs'
//    "实体词表" context channel, because that surface has no vocabulary parameter.
//
// "根据上下文动态生成高频热词": the cockpit knows the real context — the session's own
// transcript (and the workspace names). We rank recent message text by term frequency
// with a cheap CJK+latin tokenizer, keep plausible terms (length, noise words, code
// identifiers), and merge them under the fixed list (fixed wins, and fixed entries may
// carry =weight, including DashScope's weight-50 super-hotwords).
import { getSettings, saveSettings, type CorrectedHotword } from "./settings.js";
import type { Store } from "./store/store.js";

export interface Hotword {
  word: string;
  weight: number;
  origin: "fixed" | "dynamic" | "corrected";
}

/** One mined text row plus the two signals used by dynamic scoring. */
export interface ContextText {
  text: string;
  kind: "user" | "agent";
  /** true for the last 10 natural-language rows of the current session */
  recent: boolean;
}

/** Keep explicitly learned words small and reviewable; they are global, not per-session state. */
const MAX_CORRECTED = 200;
const MAX_CORRECTED_PER_UTTERANCE = 3;
/** Slots kept free for words seen once, so a full pool can still learn a new correction. */
const SUGGESTED_RESERVE = 20;
/** DashScope's instant-vocabulary ceiling. */
export const MAX_ASR_VOCABULARY = 2000;
/** DashScope allows at most 50 weight-50 "super" hotwords. */
export const MAX_SUPER_HOTWORDS = 50;

/** Words that are frequent but useless as hotwords: they bias toward text that is
 *  already the default output. */
const STOP = new Set([
  "的", "了", "是", "在", "我", "你", "他", "她", "它", "我们", "你们", "他们", "这", "那", "有", "没有",
  "一个", "可以", "什么", "怎么", "这个", "那个", "就是", "然后", "因为", "所以", "如果", "但是",
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "your", "you", "are", "was",
  "not", "but", "all", "can", "get", "out", "its", "into", "then", "than", "also", "use", "used",
  "using", "useful", "here", "there", "when", "what", "which", "while", "please", "thanks",
  "客户", "朋友", "老板", "同事", "大家", "东西", "事情", "问题", "时间", "方法", "结果",
  "开始", "结束", "需要", "可能", "已经", "还是", "这样", "那样", "改成", "改为", "识别", "正确",
  "应该", "这里", "那里", "一下", "一个词", "不对", "http", "https", "www",
]);

/** The ONE numeric weight rule for every entry point: 1..5, or 50 for the super-hotword (anything
 *  >=50 collapses to 50). Kept as a single function so the ASR read path (`parseHotword`) and the CLI
 *  write path (`normalizeFixedHotwords`) cannot drift on what a given parsed weight means. The write
 *  path applies stricter INPUT validation before accepting a batch (see below); this function only
 *  defines how an accepted weight collapses into the stored form. */
export function normalizeHotwordWeight(raw: number): number {
  if (!Number.isFinite(raw)) return 4;
  return raw >= 50 ? 50 : Math.min(5, Math.max(1, Math.round(raw)));
}

/** Parse "词" or "词=4" (weight 1..5, or the super-hotword 50). */
export function parseHotword(raw: string): Hotword | null {
  const t = raw.trim();
  if (!t) return null;
  const m = /^(.*?)(?:\s*=\s*(\d+))?$/s.exec(t);
  const word = (m?.[1] ?? t).trim();
  if (!word) return null;
  const weight = normalizeHotwordWeight(Number(m?.[2] ?? 4));
  return { word, weight, origin: "fixed" };
}

/** A rejected batch names the exact entry that failed, the same `field` shape the settings validator
 *  uses — a caller can say `words[2] is too long` instead of blaming the whole request. */
export class HotwordValidationError extends Error {
  constructor(public readonly field: string, message: string) {
    super(message);
    this.name = "HotwordValidationError";
  }
}

export interface NormalizedHotwords {
  words: string[];
  duplicates: string[];
}

/**
 * Validate and canonicalise a WHOLE batch of fixed speech-recognition (ASR) hotwords. Each entry is
 * `词` or `词=权重`: a trimmed, non-empty word of at most 60 chars, with a weight that is a positive
 * integer 1..5 or >=50 (collapses to 50, the super-hotword; default 4). Weight semantics are shared
 * with the ASR read path through `normalizeHotwordWeight`.
 *
 * Entries are deduped case-insensitively (the first spelling/weight wins); the later spellings are
 * reported in `duplicates`. ANY invalid entry rejects the WHOLE batch — a partial write would leave
 * the operator's ASR vocabulary in a state nobody asked for. This is the single validation source
 * the cockpit PUT route uses for `voice-hotwords add|remove|set`.
 */
export function normalizeFixedHotwords(raw: unknown): NormalizedHotwords {
  if (!Array.isArray(raw)) throw new HotwordValidationError("words", "words must be an array of strings");
  const words: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const field = `words[${i}]`;
    if (typeof entry !== "string") throw new HotwordValidationError(field, `${field} must be a string`);
    const t = entry.trim();
    if (!t) throw new HotwordValidationError(field, `${field} must not be empty`);
    const eq = t.indexOf("=");
    let word: string;
    let weight = 4;
    if (eq >= 0) {
      word = t.slice(0, eq).trim();
      const weightRaw = t.slice(eq + 1).trim();
      const bad = !/^\d+$/.test(weightRaw) || !Number.isSafeInteger(Number(weightRaw)) || Number(weightRaw) < 1;
      if (bad) {
        throw new HotwordValidationError(field, `${field} has an invalid weight "${weightRaw}" (want 1-5, or >=50 for the super-hotword)`);
      }
      weight = normalizeHotwordWeight(Number(weightRaw));
    } else {
      word = t;
    }
    if (!word) throw new HotwordValidationError(field, `${field} has an empty word`);
    if (word.length > 60) throw new HotwordValidationError(field, `${field} is too long (max 60 chars): ${word}`);
    const canonical = weight === 4 ? word : `${word}=${weight}`;
    // The stored string is what the settings validator checks (<=60 chars), so the canonical form
    // with its weight must fit too — reject here with our stable field instead of a generic throw.
    if (canonical.length > 60) {
      throw new HotwordValidationError(field, `${field} is too long with its weight (max 60 chars): ${canonical}`);
    }
    const key = word.toLowerCase();
    if (seen.has(key)) {
      duplicates.push(word);
      continue;
    }
    seen.add(key);
    words.push(canonical);
  }
  return { words, duplicates };
}

const WORD_RE = /[A-Za-z][A-Za-z0-9_+.-]{2,}|[一-龥]{2,8}/g;

/** Shared word filters: genuine spoken candidates only. Paths, URLs, code fences and generic
 *  words are rejected here so the dynamic miner and explicit learning cannot drift apart. */
function passesWordFilters(raw: string, lower: string): boolean {
  if (STOP.has(lower) || STOP.has(raw)) return false;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("://") || raw.includes("`")) return false;
  if (/^[A-Za-z]/.test(raw)) {
    if (raw.length > 24) return false;
    if (/^[\w.-]*\.(ts|js|py|md|json|yaml|yml|sh|tsx|jsx)$/.test(lower)) return false;
    // A dotted latin token is a host name (`x.com` out of a URL), not a spoken word.
    if (/^[A-Za-z][\w-]*\.[A-Za-z]{2,}$/.test(raw)) return false;
  } else if (raw.length > 8) {
    return false;
  }
  // Base16 fragments (a551e, 9f2c1ab) are commit shas / ids, never spoken words.
  if (/^(?=.*\d)[0-9a-f]{5,}$/i.test(raw)) return false;
  return true;
}

/** A one-occurrence candidate is only allowed when it looks like a proper noun and the operator
 *  typed it. Model prose still needs two occurrences before it can spend a slot. */
function isProperNounShape(raw: string): boolean {
  if (/[一-龥]/.test(raw)) return raw.length >= 2 && raw.length <= 8;
  return raw.length >= 3 && (/[A-Z]/.test(raw) || raw.length >= 4);
}

const spelledOf = (forms: Map<string, number>): string => {
  let best = "";
  let bestN = 0;
  for (const [form, n] of forms) if (n > bestN) { best = form; bestN = n; }
  return best;
};

/** Weighted term-frequency over the operator's recent text. Score = occurrences + user-typed
 *  bonus + one recency bonus; a one-occurrence term needs the user/proper-noun path. */
export function extractWeightedHotwords(items: ContextText[], limit = 20): Hotword[] {
  const counts = new Map<string, { n: number; forms: Map<string, number>; userN: number; recentN: number }>();
  for (const item of items) {
    for (const m of item.text.matchAll(WORD_RE)) {
      const raw = m[0];
      const lower = raw.toLowerCase();
      if (!passesWordFilters(raw, lower)) continue;
      const prev = counts.get(lower);
      if (prev) {
        prev.n += 1;
        prev.forms.set(raw, (prev.forms.get(raw) ?? 0) + 1);
        if (item.kind === "user") prev.userN += 1;
        if (item.recent) prev.recentN += 1;
      } else {
        counts.set(lower, {
          n: 1, forms: new Map([[raw, 1]]),
          userN: item.kind === "user" ? 1 : 0,
          recentN: item.recent ? 1 : 0,
        });
      }
    }
  }
  const ranked = [...counts.entries()]
    .map(([lower, v]) => {
      const word = spelledOf(v.forms);
      const score = v.n + (v.userN > 0 ? 1 : 0) + (v.recentN > 0 ? 1 : 0);
      const eligible = v.n >= 2 || (v.userN >= 1 && isProperNounShape(word));
      return { lower, word, n: v.n, score, eligible };
    })
    .filter((x) => x.eligible)
    .sort((a, b) => b.score - a.score || b.n - a.n || a.lower.localeCompare(b.lower))
    .slice(0, limit);
  return ranked.map(({ word, score }) => ({
    word,
    weight: score >= 5 ? 5 : 4,
    origin: "dynamic" as const,
  }));
}

/** Backwards-compatible helper: plain strings lose the user/recency signals. */
export function extractDynamicHotwords(texts: string[], limit = 20): Hotword[] {
  return extractWeightedHotwords(texts.map((text) => ({ text, kind: "agent" as const, recent: false })), limit);
}

/** The natural-language text of one stored message, wherever its kind puts it.
 *
 *  Each shape has already been read wrong once, so they are spelled out here instead of being
 *  re-guessed at every call site:
 *  * `user` rows carry `payload.text`;
 *  * ACP rows (`agent`, `thought`) carry the frame as `payload.content = { text }` — reading
 *    `payload.text` gives undefined, and `String(payload.content)` gives `"[object Object]"`
 *    (which is how `object` ended up in the word pool);
 *  * `tool` rows carry `payload.title`, and that title is the COMMAND (`execute_code: import
 *    sqlite3 …`). A tool command is not something the operator is about to say, so this
 *    returns "" for them — identifiers like `input_mouse`/`emulation`/`https` came in from here.
 *
 *  Callers still choose which kinds to feed (see `contextTexts`); this only answers "where is
 *  this row's text", never "is this row worth reading". */
export function rowText(row: { kind: string; payload: unknown }): string {
  const p = row.payload as { text?: unknown; content?: { text?: unknown } | unknown } | null;
  if (row.kind === "user") return typeof p?.text === "string" ? p.text : "";
  if (row.kind === "agent" || row.kind === "thought") {
    const c = p?.content as { text?: unknown } | undefined;
    return typeof c?.text === "string" ? c.text : "";
  }
  return "";
}

/** Drop fenced code blocks before mining: a model pasting `input_mouse` into a snippet is not
 *  the model about to SAY `input_mouse`. Inline `code spans` are deliberately kept — they are
 *  usually the very terms worth biasing (`kasmvnc`, `betabox`). */
export function stripFencedCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
}

/** Recent transcript text to mine hotwords from, with the source/recency signals the scorer needs.
 *  The given session comes first (it is the conversation being dictated into), then the other
 *  non-closed sessions. Only natural-language rows feed the pool (`user` + `agent`). */
export function contextItems(store: Store, sessionId?: string, budgetChars = 40_000): ContextText[] {
  const out: ContextText[] = [];
  let used = 0;
  const take = (rows: { kind: string; payload: unknown }[], cap: number, current: boolean): void => {
    let n = 0;
    const start = out.length;
    for (const r of rows) {
      if (n >= cap || used > budgetChars) break;
      if (r.kind !== "user" && r.kind !== "agent") continue;
      const t = stripFencedCode(rowText(r));
      if (t.length > 1 && t.length < 4000) {
        out.push({ text: t, kind: r.kind, recent: false });
        used += t.length;
        n += 1;
      }
    }
    // "Recent" means the last 10 USABLE natural-language turns. Deriving it from rows.length
    // failed whenever a tool-heavy window was mostly fenced/code-only rows (the common case).
    if (current) {
      for (let i = Math.max(start, out.length - 10); i < out.length; i += 1) out[i].recent = true;
    }
  };
  // Ask the store for natural-language rows; a row window (`tail(60)`) is routinely all tool calls.
  if (sessionId) take(store.messagesLastKinds(sessionId, ["user", "agent"], 80), 80, true);
  for (const s of store.listSessions(false)) {
    if (s.id === sessionId) continue;
    take(store.messagesLastKinds(s.id, ["user", "agent"], 12), 12, false);
  }
  return out;
}

/** Plain-text view kept for callers that only need the words. */
export function contextTexts(store: Store, sessionId?: string, budgetChars = 40_000): string[] {
  return contextItems(store, sessionId, budgetChars).map((i) => i.text);
}

/** The tail of a session for DashScope's context enhancement ("根据上下文"): user/assistant turns
 *  only, capped at 5 by the API.
 *
 *  The window used to be measured on ROWS and then filtered by KIND (`tail(8)`, then skip everything
 *  that is not user/agent), which is empty almost always: dictation happens right after the agent
 *  finished a burst of work, and 40+ consecutive `tool`/`thought` rows are normal here (measured on a
 *  live session: zero natural-language rows in its last 40). So read a wide tail and take the last 5
 *  SURVIVORS. Lives next to the pool because both answer the same question with the same row shapes. */
export function dictationContext(store: Store, sessionId?: string, turns = 5): { role: "user" | "assistant"; text: string }[] {
  if (!sessionId) return [];
  // Read MORE than `turns` natural-language rows (a fenced-only reply can filter out) but never
  // by row count: 200 rows of a busy session is 0 sentences, which is how this returned `[]` for
  // a session with seven user turns in it.
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const row of store.messagesLastKinds(sessionId, ["user", "agent"], turns + 5)) {
    const text = stripFencedCode(rowText(row)).slice(0, 200);
    if (text) out.push({ role: row.kind === "user" ? "user" : "assistant", text });
  }
  return out.slice(-turns);
}

/** Vendor limit: at most 50 weight-50 "super" hotwords. Demote the excess rather than
 *  failing the whole recognition request; one warning records what we had to change. */
function capSuperHotwords(words: Hotword[]): Hotword[] {
  let supers = 0;
  let demoted = 0;
  const out = words.map((h) => {
    if (h.weight !== 50) return h;
    if (supers >= MAX_SUPER_HOTWORDS) { demoted += 1; return { ...h, weight: 5 }; }
    supers += 1;
    return h;
  });
  if (demoted > 0) console.warn(`[hotwords] ${demoted} fixed word(s) with weight 50 were demoted to 5 — DashScope allows at most ${MAX_SUPER_HOTWORDS} super hotwords`);
  return out;
}

/** The full list an ASR request should carry: fixed (super-capped), then explicit corrections,
 *  then dynamic terms filling the rest up to the configured limit. */
export function hotwordsFor(store: Store, sessionId?: string): Hotword[] {
  const v = getSettings().voice;
  const fixed = capSuperHotwords(v.hotwords.map(parseHotword).filter((h): h is Hotword => Boolean(h)));
  // lowercase on purpose: a dynamic `hermes` must not ride along beside a fixed `Hermes` (same word to
  // the recogniser, two vocabulary keys and two slots for us)
  const seen = new Set(fixed.map((h) => h.word.toLowerCase()));
  const limit = Math.max(0, Math.min(MAX_ASR_VOCABULARY, v.hotwordLimit));
  const out: Hotword[] = fixed.slice(0, limit);

  for (const c of (v.correctedHotwords ?? [])) {
    if (out.length >= limit) break;
    // Only a word that has been promoted (or one written before the field existed) is sent. Anything
    // else — a pending candidate, or a status value this build does not know — stays out.
    if (c.status !== undefined && c.status !== "learned") continue;
    const key = c.word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ word: c.word, weight: 4, origin: "corrected" });
  }

  if (v.dynamicHotwords && out.length < limit) {
    const dyn = extractWeightedHotwords(contextItems(store, sessionId), limit - out.length);
    for (const h of dyn) {
      const key = h.word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
  }
  return out;
}

/** DashScope's instant-hotword payload: {词: 权重}. */
export function vocabularyOf(words: Hotword[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of words.slice(0, MAX_ASR_VOCABULARY)) out[h.word] = h.weight;
  return out;
}

/** One alignment token: a whole latin word/number, or a single Chinese character. Character level is
 *  deliberate — the old WORD_RE swallowed up to 8 Han characters as one "word", which is exactly how
 *  an appended clause turned into a single learned term. */
interface DiffToken {
  text: string;
  lower: string;
  cjk: boolean;
}

const DIFF_TOKEN_RE = /[A-Za-z][A-Za-z0-9_+.-]*|\d+(?:[.:-]\d+)*|[一-龥]/g;

function diffTokens(text: string): DiffToken[] {
  const out: DiffToken[] = [];
  for (const m of stripFencedCode(text).matchAll(DIFF_TOKEN_RE)) {
    out.push({ text: m[0], lower: m[0].toLowerCase(), cjk: /[一-龥]/.test(m[0]) });
  }
  return out;
}

interface DiffOp {
  kind: "same" | "sub" | "ins" | "del";
  token?: DiffToken;
  /** the original token this substitution replaced (only for `sub`) */
  from?: DiffToken;
}

/** Needleman–Wunsch over tokens. A substitution costs the same as an insertion plus a deletion, so the
 *  backtrace must prefer the diagonal on ties: the diagonal is the only thing we may learn from. */
function alignTokens(a: DiffToken[], b: DiffToken[]): DiffOp[] {
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) dp[i][0] = i;
  for (let j = 1; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1].lower === b[j - 1].lower ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  const ops: DiffOp[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1].lower === b[j - 1].lower && dp[i][j] === dp[i - 1][j - 1]) {
      ops.push({ kind: "same", token: b[j - 1] }); i--; j--; continue;
    }
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push({ kind: "sub", token: b[j - 1], from: a[i - 1] }); i--; j--; continue;
    }
    if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) { ops.push({ kind: "ins", token: b[j - 1] }); j--; continue; }
    ops.push({ kind: "del", token: a[i - 1] }); i--;
  }
  return ops.reverse();
}

/** What an operator's edit actually changed. Only `substitutions` may become hotwords: appending a
 *  sentence is dictation, not a correction, and deleting text teaches nothing about spelling. */
export interface CorrectionDiff {
  substitutions: string[];
  /** substitution positions whose shape was refused (generic words, paths, ids…) — reported so a
   *  silent "learned nothing" can be told apart from "there was nothing to learn" */
  rejected: string[];
  insertions: string[];
  deletions: number;
}

const phraseOf = (tokens: DiffToken[]): string =>
  // a CJK run is written without spaces even when a latin letter is part of it ("U盘")
  tokens.some((t) => t.cjk) ? tokens.map((t) => t.text).join("") : tokens.map((t) => t.text).join(" ");

function candidateFrom(tokens: DiffToken[]): string | null {
  if (!tokens.length) return null;
  const text = phraseOf(tokens);
  if (tokens.every((t) => t.cjk)) {
    // one Han character is ambiguous; a long run is a clause, not a word
    if (text.length < 2 || text.length > 12) return null;
  } else if (tokens.length > 3 || text.length > 24) {
    return null;
  } else if (tokens.length === 1 && text.length < 2) {
    // a lone letter/digit ("方案A" → "B") is ambiguous, but "U盘"/"B超" are ordinary words
    return null;
  }
  if (!passesWordFilters(text, text.toLowerCase())) return null;
  for (const t of tokens) if (!passesWordFilters(t.text, t.lower)) return null;
  return text;
}

/** The diff the client must not do itself: which tokens the operator replaced, which were merely
 *  added, how many were dropped. */
export function diffCorrection(original: string, corrected: string): CorrectionDiff {
  const ops = alignTokens(diffTokens(original), diffTokens(corrected));
  const substitutions: string[] = [];
  const rejected: string[] = [];
  const insertions: string[] = [];
  let deletions = 0;
  let run: DiffToken[] = [];
  let replaced: DiffToken[] = [];
  const multiset = (xs: DiffToken[]): string => xs.map((t) => t.lower).sort().join(" ");
  const flush = (): void => {
    if (!run.length) return;
    const candidate = candidateFrom(run);
    // A pure reordering aligns as substitutions but corrected nothing: the same tokens came back in
    // another order. Judged on the replaced SPAN, not on "the word appears somewhere in the sentence"
    // (that also threw away genuine fixes like figrna → figma).
    if (candidate && multiset(run) !== multiset(replaced)) substitutions.push(candidate);
    else rejected.push(phraseOf(run));
    run = [];
    replaced = [];
  };
  for (let k = 0; k < ops.length; k += 1) {
    const op = ops[k];
    if (op.kind === "sub") { run.push(op.token!); replaced.push(op.from!); continue; }
    // "U盘" / "B超": the letter is the whole substitution, but on its own it is not a word. Take the
    // untouched token right after it so the learned term is the word the operator actually typed.
    if (run.length === 1 && !run[0].cjk && run[0].text.length === 1
      && ops[k].kind === "same" && ops[k].token?.cjk) {
      run.push(ops[k].token!);
      k += 1;
      flush();
      continue;
    }
    flush();
    if (op.kind === "ins") insertions.push(op.token!.text);
    else if (op.kind === "del") deletions += 1;
  }
  flush();
  return { substitutions, rejected, insertions, deletions };
}

/** Learn from the operator editing a dictation result before sending it. The browser captures the
 *  original ASR text; the SERVER owns the diff and every word-shape rule so the web client cannot
 *  drift from the dynamic miner.
 *
 *  Only substitution positions are learned. A first sighting is recorded as a suggestion (hits=1) and
 *  deliberately stays out of the recognition vocabulary; the same correction has to happen again
 *  (hits>=2) before the word is promoted to learned. */
export function learnFromCorrection(
  sessionId: string | undefined,
  original: string,
  corrected: string,
): { learned: Hotword[]; suggested: string[]; skipped: string[] } {
  const v = getSettings().voice;
  const before = v.correctedHotwords ?? [];
  const diff = diffCorrection(original, corrected);
  const fixedLower = new Set(v.hotwords.map(parseHotword).filter(Boolean).map((h) => h!.word.toLowerCase()));
  const byLower = new Map(before.map((c) => [c.word.toLowerCase(), c]));
  const learned: Hotword[] = [];
  const suggested: string[] = [];
  /** One word counts once per utterance: fixing the same typo twice in one sentence used to reach
   *  hits=2 in a single send and skip the "see it again" gate entirely. */
  const counted = new Set<string>();
  // everything the operator only appended is reported, never learned; refused shapes are reported
  // too so "learned nothing" is explainable
  const skipped: string[] = [...diff.rejected, ...diff.insertions];
  let changed = false;

  for (const raw of diff.substitutions) {
    if (learned.length + suggested.length >= MAX_CORRECTED_PER_UTTERANCE) break;
    const lower = raw.toLowerCase();
    if (fixedLower.has(lower) || counted.has(lower)) continue;
    counted.add(lower);
    const existing = byLower.get(lower);
    const hits = (existing?.hits ?? 0) + 1;
    const status = hits >= 2 ? "learned" : "suggested";
    const entry: CorrectedHotword = {
      word: existing?.word ?? raw,
      weight: 4,
      sessionId: sessionId ?? existing?.sessionId,
      createdAt: existing?.createdAt ?? Date.now(),
      hits,
      status,
    };
    byLower.set(lower, entry);
    changed = true;
    if (status === "learned") learned.push({ word: entry.word, weight: 4, origin: "corrected" });
    else suggested.push(entry.word);
  }

  let kept: CorrectedHotword[] = [];
  if (changed) {
    // Suggestions are cheap; when the ring trims, spend the space on entries actually in use. The
    // newest learned words must survive, so suggestions come FIRST and the slice keeps the tail.
    const all = [...byLower.values()];
    const candidates = all.filter((c) => c.status === "suggested");
    const active = all.filter((c) => c.status !== "suggested");
    // Reserve space for candidates: with the pool full, a new suggestion used to be dropped forever,
    // so the two-hit gate could never be passed again. The oldest active words give way instead.
    const activeBudget = MAX_CORRECTED - SUGGESTED_RESERVE;
    kept = [...active.slice(-activeBudget), ...candidates.slice(-SUGGESTED_RESERVE)];
    saveSettings({ correctedHotwords: kept });
  }
  // A word counts as a suggestion only if it really landed in the store: on a full pool the new
  // candidate is the one that waits, and saying "suggested" while dropping it would be a lie.
  const keptLower = new Set(kept.map((c) => c.word.toLowerCase()));
  const storedSuggested = suggested.filter((w) => keptLower.has(w.toLowerCase()));
  const lostSuggestions = suggested.filter((w) => !keptLower.has(w.toLowerCase()));
  return { learned, suggested: storedSuggested, skipped: [...skipped, ...lostSuggestions] };
}

/** Undo one learned word by name (case-insensitive). */
export function forgetCorrectedHotword(word: string): boolean {
  const before = getSettings().voice.correctedHotwords ?? [];
  const lower = word.trim().toLowerCase();
  const after = before.filter((c) => c.word.toLowerCase() !== lower);
  if (after.length === before.length) return false;
  saveSettings({ correctedHotwords: after });
  return true;
}
