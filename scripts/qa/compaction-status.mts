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
import { mergeCompactionStatus } from "../../packages/shared/src/index.ts";
import { aggregateCompactionReasons, compactionMetaLine, compactionReasonCode, compactionStatusLine, formatCompactionDuration } from "../../packages/web/src/compaction.ts";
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
  elapsedMs: 0, adopted: false, retained: null, retryable: null,
  turnId: null, outcome: null, resultKind: null, fallbackExplanation: null,
  commitStatus: null, failureClass: null, auxProvider: null, auxModel: null,
  tokensBefore: null, tokensAfter: null, effectiveThreshold: null, contextLimit: null,
  summaryGenerationMs: null, auxCallDurationMs: null, commitMs: null, queueWaitMs: null,
  ...over,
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
  const attempt = compactionOf(frame(base({
    commitStatus: "committed", failureClass: "none", auxProvider: "openai-api", auxModel: "gpt-6-luna",
    tokensBefore: 12400, tokensAfter: 9100, effectiveThreshold: 23120, contextLimit: 272000,
    summaryGenerationMs: 1200, auxCallDurationMs: 900, commitMs: 120, queueWaitMs: 300,
  })) as never);
  check("P4 attempt ledger: all 12 fields parse and round-trip",
    attempt?.commitStatus === "committed" && attempt.failureClass === "none"
    && attempt.auxProvider === "openai-api" && attempt.auxModel === "gpt-6-luna"
    && attempt.tokensBefore === 12400 && attempt.tokensAfter === 9100
    && attempt.effectiveThreshold === 23120 && attempt.contextLimit === 272000
    && attempt.summaryGenerationMs === 1200 && attempt.auxCallDurationMs === 900
    && attempt.commitMs === 120 && attempt.queueWaitMs === 300, JSON.stringify(attempt));
  const oldFrame = compactionOf(frame(base()) as never);
  check("P4 fields absent (older producer) degrade to null without dropping the status",
    oldFrame?.commitStatus === null && oldFrame.failureClass === null && oldFrame.tokensBefore === null
    && oldFrame.queueWaitMs === null, JSON.stringify(oldFrame));
  const badAttempt = compactionOf(frame({
    ...base(), commitStatus: "bogus", tokensBefore: -5, tokensAfter: "nine", auxModel: "  gpt-6-luna  ",
    summaryGenerationMs: 0, queueWaitMs: 1.6,
  }) as never);
  check("malformed/negative P4 optional values degrade individually (0 and rounding preserved)",
    badAttempt?.commitStatus === null && badAttempt.tokensBefore === null && badAttempt.tokensAfter === null
    && badAttempt.auxModel === "gpt-6-luna" && badAttempt.summaryGenerationMs === 0
    && badAttempt.queueWaitMs === 2, JSON.stringify(badAttempt));
  check("retained + retryable survive", (() => {
    const c = compactionOf(frame(base({ phase: "failed", retained: "new_input", retryable: true })) as never);
    return c?.retained === "new_input" && c?.retryable === true;
  })());
  const boundary = compactionOf(frame(base({
    turnId: "turn-1", outcome: "skipped", resultKind: "stale",
    fallbackExplanation: "The prepared compaction result was stale and was not adopted.",
  })) as never);
  check("G6–G9 boundary fields: turnId/outcome/resultKind/fallbackExplanation parse and round-trip",
    boundary?.turnId === "turn-1" && boundary.outcome === "skipped"
    && boundary.resultKind === "stale" && boundary.fallbackExplanation?.startsWith("The prepared"),
    JSON.stringify(boundary));
  const badBoundary = compactionOf(frame({
    ...base(), turnId: "  ", outcome: "bogus", resultKind: "magic", fallbackExplanation: 42,
  }) as never);
  check("malformed G6–G9 optional values degrade individually without dropping the row",
    badBoundary != null && badBoundary.turnId === null && badBoundary.outcome === null
    && badBoundary.resultKind === null && badBoundary.fallbackExplanation === null, JSON.stringify(badBoundary));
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
  // The server snapshot is AUTHORITATIVE for ids (cmp-2 drops), but it must never REGRESS the
  // phase the page already confirmed: an older waiting snapshot cannot undo completed (issue #180 E).
  check("reconnect snapshot re-applies the same id in place (one cmp-native row, no duplicate)",
    notes().filter((n) => n.compaction?.id === "cmp-native").length === 1
    && notes().filter((n) => n.compaction?.id === "cmp-2").length === 0
    && notes().filter((n) => n.compaction).length === 1,
    JSON.stringify(notes().filter((n) => n.compaction).map((n) => n.compaction?.id)));
  check("stale snapshot waiting cannot regress an already completed row (phase + adoption kept)",
    notes().find((n) => n.compaction?.id === "cmp-native")?.compaction?.phase === "completed"
    && notes().find((n) => n.compaction?.id === "cmp-native")?.compaction?.adopted === true,
    JSON.stringify(notes().find((n) => n.compaction?.id === "cmp-native")?.compaction ?? null));
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }], compactions: [{ sessionId: "s1", entries: [snapEntry] }] } as never);
  check("applying the snapshot twice is idempotent (still one compaction row)",
    notes().filter((n) => n.compaction).length === 1);

  // snapshot no longer carries cmp-2 → stale row drops, legacy text note stays
  store.apply({ t: "sessions", sessions: [{ id: "s1", title: "x", status: "running" }], compactions: [{ sessionId: "s1", entries: [] }] } as never);
  check("a dropped snapshot id removes only compaction rows (legacy note stays)",
    notes().filter((n) => n.compaction).length === 0 && notes().filter((n) => !n.compaction).length === 1);

  // fresh page (no prior row): a reconnect snapshot seeds the waiting row it carries
  const seedEntry = {
    id: "cmp-seed", text: "agent sentence", statusKind: "compaction",
    compaction: base({ id: "cmp-seed", phase: "waiting", elapsedMs: 4200 }),
  };
  store.apply({ t: "sessions", sessions: [{ id: "s2", title: "seed", status: "running" }], compactions: [{ sessionId: "s2", entries: [seedEntry] }] } as never);
  const seeded = (store.byId.get("s2")?.notes ?? []).find((n: { compaction?: CompactionStatus }) => n.compaction?.id === "cmp-seed");
  check("a fresh store seeds the snapshot's waiting row exactly once",
    (store.byId.get("s2")?.notes ?? []).filter((n: { compaction?: CompactionStatus }) => n.compaction?.id === "cmp-seed").length === 1
    && seeded?.compaction?.phase === "waiting" && seeded?.compaction?.elapsedMs === 4200,
    JSON.stringify(seeded?.compaction ?? null));
}

// ── 2b. issue #180 E: per-id phase monotonicity, adoption retention, retry wording ─────────────
console.log("\n[2b] store merge: stale/replayed frames never regress; adoption only from confirmed completion");
{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const store = (await import("../../packages/web/src/state.ts")).cockpit as any;
  store.apply({ t: "sessions", sessions: [{ id: "s180", title: "x", status: "running" }] } as never);
  store.setActive("s180");
  const view = () => store.byId.get("s180");
  const notes = () => view().notes as Array<{ key: string; kind?: string; text: string; at: number; compaction?: CompactionStatus; compactionAt?: number }>;
  const ev = (phase: CompactionStatus["phase"], over: Partial<CompactionStatus> = {}, id = "cmp-180") => ({
    t: "status", sessionId: "s180", text: "agent sentence", statusKind: "compaction",
    compaction: base({ id, phase, ...over }),
  });
  const rowOf = (id = "cmp-180") => notes().find((n) => n.compaction?.id === id);
  const lineOf = (id = "cmp-180") => compactionStatusLine(rowOf(id)!.compaction!);

  // 1) replay of waiting after completed must not regress the row (observed bug #1)
  store.apply(ev("started") as never);
  store.apply(ev("waiting", { elapsedMs: 1200 }) as never);
  store.apply(ev("completed", { elapsedMs: 3200, adopted: true }) as never);
  const doneBefore = rowOf();
  store.apply(ev("waiting", { elapsedMs: 1300 }) as never);
  const doneAfter = rowOf();
  check("replay of older waiting after completed leaves the row completed (no regression)",
    doneAfter?.compaction?.phase === "completed" && doneAfter?.compaction?.adopted === true,
    JSON.stringify(doneAfter?.compaction ?? null));
  check("stale replay keeps one row, same key/clock and no extra notice",
    notes().filter((n) => n.compaction?.id === "cmp-180").length === 1
    && doneAfter?.key === doneBefore?.key && doneAfter?.at === doneBefore?.at
    && doneAfter?.compactionAt === doneBefore?.compactionAt,
    `${notes().filter((n) => n.compaction?.id === "cmp-180").length} rows`);
  store.apply(ev("started") as never);
  check("replay of older started after completed is ignored too",
    rowOf()?.compaction?.phase === "completed");
  const snap = JSON.stringify(rowOf());
  store.apply(ev("completed", { elapsedMs: 3200, adopted: true }) as never);
  check("identical duplicate completed frame is a no-op (same row, same timestamp)",
    JSON.stringify(rowOf()) === snap);
  check("completed copy is frozen: elapsedNowMs does not advance after terminal",
    compactionStatusLine(rowOf()!.compaction!, 999_999) === lineOf(), lineOf());

  // 2) resumed with adopted=false and no prior confirmed adoption never asserts adoption (bug #2)
  store.apply(ev("started", { method: "local_summary" }, "cmp-180-resumed") as never);
  store.apply(ev("resumed", { method: "local_summary", elapsedMs: 600 }, "cmp-180-resumed") as never);
  check("resumed with adopted=false and no prior confirmation stays adopted=false",
    rowOf("cmp-180-resumed")?.compaction?.phase === "resumed"
    && rowOf("cmp-180-resumed")?.compaction?.adopted === false,
    JSON.stringify(rowOf("cmp-180-resumed")?.compaction ?? null));
  check("…and its copy never claims adoption",
    /恢复执行/.test(lineOf("cmp-180-resumed")) && !/采纳/.test(lineOf("cmp-180-resumed")),
    lineOf("cmp-180-resumed"));

  // 3) confirmed earlier adoption is retained across later resumed frames
  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-adopt") as never);
  store.apply(ev("waiting", { method: "native_checkpoint", elapsedMs: 1000 }, "cmp-180-adopt") as never);
  store.apply(ev("completed", { method: "native_checkpoint", elapsedMs: 2000, adopted: true }, "cmp-180-adopt") as never);
  store.apply(ev("resumed", { method: "native_checkpoint", elapsedMs: 2100, adopted: false }, "cmp-180-adopt") as never);
  store.apply(ev("resumed", { method: "native_checkpoint", elapsedMs: 2200, adopted: false }, "cmp-180-adopt") as never);
  check("resumed after confirmed adoption retains adopted=true across resumed frames",
    rowOf("cmp-180-adopt")?.compaction?.phase === "resumed"
    && rowOf("cmp-180-adopt")?.compaction?.adopted === true
    && notes().filter((n) => n.compaction?.id === "cmp-180-adopt").length === 1,
    JSON.stringify(rowOf("cmp-180-adopt")?.compaction ?? null));
  check("…and only then does resumed copy show the retained adoption",
    /恢复执行/.test(lineOf("cmp-180-adopt")) && /已采纳/.test(lineOf("cmp-180-adopt")), lineOf("cmp-180-adopt"));

  // 4) unadopted completion followed by resumed keeps adopted=false (no invented adoption)
  store.apply(ev("started", { method: "local_summary" }, "cmp-180-unadopted") as never);
  store.apply(ev("completed", { method: "local_summary", elapsedMs: 900, adopted: false }, "cmp-180-unadopted") as never);
  store.apply(ev("resumed", { method: "local_summary", elapsedMs: 1000, adopted: false }, "cmp-180-unadopted") as never);
  check("unadopted completion + resumed stays unadopted and never claims adoption",
    rowOf("cmp-180-unadopted")?.compaction?.adopted === false
    && !/采纳/.test(lineOf("cmp-180-unadopted")), lineOf("cmp-180-unadopted"));

  // 5) failed retryable=false vs true (bug #3)
  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-noretry") as never);
  store.apply(ev("failed", { method: "native_checkpoint", retained: "new_input", retryable: false, elapsedMs: 1500 }, "cmp-180-noretry") as never);
  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-retry") as never);
  store.apply(ev("failed", { method: "native_checkpoint", retained: "new_input", retryable: true, elapsedMs: 1500 }, "cmp-180-retry") as never);
  check("failed retryable=false says not retryable and asks for no manual retry",
    /失败/.test(lineOf("cmp-180-noretry")) && /不可重试/.test(lineOf("cmp-180-noretry"))
    && !/请.*重试|手动重试|请重新发送/.test(lineOf("cmp-180-noretry")), lineOf("cmp-180-noretry"));
  check("failed retryable=true gives actionable retry guidance",
    /需要你重试/.test(lineOf("cmp-180-retry")) && !/不可重试/.test(lineOf("cmp-180-retry"))
    && /请重新发送/.test(lineOf("cmp-180-retry")), lineOf("cmp-180-retry"));

  // 6) cancelled is distinct from completion and failure
  store.apply(ev("started", { method: "local_summary" }, "cmp-180-cancel") as never);
  store.apply(ev("cancelled", { method: "local_summary", retained: "turn", retryable: false, elapsedMs: 1800 }, "cmp-180-cancel") as never);
  store.apply(ev("started", { method: "local_summary" }, "cmp-180-ok") as never);
  store.apply(ev("completed", { method: "local_summary", elapsedMs: 1800, adopted: true }, "cmp-180-ok") as never);
  check("cancelled copy says cancelled (not failed/completed) and gives no manual retry instruction",
    /取消/.test(lineOf("cmp-180-cancel")) && !/失败/.test(lineOf("cmp-180-cancel"))
    && !/完成/.test(lineOf("cmp-180-cancel"))
    && !/请.*重试|手动重试|请重新发送/.test(lineOf("cmp-180-cancel")), lineOf("cmp-180-cancel"));
  check("completed copy says completed and is not cancelled/failed",
    /完成/.test(lineOf("cmp-180-ok")) && !/取消|失败/.test(lineOf("cmp-180-ok")), lineOf("cmp-180-ok"));

  // 7) terminal elapsed is frozen: a terminal frame's copy ignores elapsedNowMs
  const terminal = rowOf("cmp-180-ok")!.compaction!;
  check("terminal elapsed frozen after terminal (elapsedNowMs ignored)",
    compactionStatusLine(terminal, 999_999) === compactionStatusLine(terminal));

  // 8) reconnect snapshot for s180: stale snapshot cannot regress the completed row
  store.apply({
    t: "sessions", sessions: [{ id: "s180", title: "x", status: "running" }],
    compactions: [{ sessionId: "s180", entries: [
      { id: "cmp-180", text: "agent sentence", statusKind: "compaction",
        compaction: base({ id: "cmp-180", phase: "waiting", elapsedMs: 1400 }) },
    ] }],
  } as never);
  check("reconnect snapshot merge keeps the completed row (no localStorage-only regression)",
    rowOf("cmp-180")?.compaction?.phase === "completed" && rowOf("cmp-180")?.compaction?.adopted === true,
    JSON.stringify(rowOf("cmp-180")?.compaction ?? null));

  // 9) review r2 #1: a FRESH page seeded from a server snapshot must keep confirmed adoption on a
  //    `resumed` row (the server already merged completed/adopted -> resumed while retaining it).
  store.apply({
    t: "sessions", sessions: [{ id: "s181", title: "fresh", status: "running" }],
    compactions: [{ sessionId: "s181", entries: [
      { id: "cmp-180-fresh-resumed", text: "agent sentence", statusKind: "compaction",
        compaction: base({ id: "cmp-180-fresh-resumed", phase: "resumed", method: "native_checkpoint",
          elapsedMs: 1500, adopted: true }) },
    ] }],
  } as never);
  const freshRow = (store.byId.get("s181")?.notes ?? []).find((n: { compaction?: CompactionStatus }) =>
    n.compaction?.id === "cmp-180-fresh-resumed") as { compaction?: CompactionStatus } | undefined;
  check("fresh page snapshot keeps confirmed adoption on a resumed row",
    freshRow?.compaction?.phase === "resumed" && freshRow?.compaction?.adopted === true,
    JSON.stringify(freshRow?.compaction ?? null));
  check("…and the fresh resumed row's copy shows the retained adoption",
    Boolean(freshRow?.compaction) && /恢复执行/.test(compactionStatusLine(freshRow!.compaction!))
    && /已采纳/.test(compactionStatusLine(freshRow!.compaction!)),
    freshRow?.compaction ? compactionStatusLine(freshRow.compaction) : "missing");

  // 10) review r2 #2: same-phase stale frames must not regress elapsedMs
  store.apply(ev("started", { method: "native_inline" }, "cmp-180-elapsed-wait") as never);
  store.apply({ ...ev("waiting", { method: "native_inline", elapsedMs: 5000 }, "cmp-180-elapsed-wait"), text: "waiting newer" } as never);
  store.apply({ ...ev("waiting", { method: "native_inline", elapsedMs: 1000 }, "cmp-180-elapsed-wait"), text: "waiting stale" } as never);
  check("same-phase stale waiting keeps the larger elapsedMs (5000, not 1000)",
    rowOf("cmp-180-elapsed-wait")?.compaction?.elapsedMs === 5000
    && rowOf("cmp-180-elapsed-wait")?.compaction?.phase === "waiting",
    JSON.stringify(rowOf("cmp-180-elapsed-wait")?.compaction ?? null));

  store.apply(ev("started", { method: "native_inline" }, "cmp-180-elapsed-done") as never);
  store.apply(ev("completed", { method: "native_inline", elapsedMs: 5200, adopted: true }, "cmp-180-elapsed-done") as never);
  store.apply(ev("completed", { method: "native_inline", elapsedMs: 4800, adopted: false }, "cmp-180-elapsed-done") as never);
  check("same-phase stale completed keeps elapsedMs 5200 and adopted=true",
    rowOf("cmp-180-elapsed-done")?.compaction?.elapsedMs === 5200
    && rowOf("cmp-180-elapsed-done")?.compaction?.adopted === true,
    JSON.stringify(rowOf("cmp-180-elapsed-done")?.compaction ?? null));

  // 11) review r2 #2: duplicate waiting with identical elapsedMs but a new carrier text must not
  //     move compactionAt (the ticking clock would drop by however long the row had been ticking)
  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-tick") as never);
  store.apply({ ...ev("waiting", { method: "native_checkpoint", elapsedMs: 1500 }, "cmp-180-tick"), text: "waiting carrier A" } as never);
  const tickAt = rowOf("cmp-180-tick")?.compactionAt;
  await sleep(20);
  store.apply({ ...ev("waiting", { method: "native_checkpoint", elapsedMs: 1500 }, "cmp-180-tick"), text: "waiting carrier B" } as never);
  const tickRow = rowOf("cmp-180-tick");
  check("duplicate waiting with new carrier text keeps compactionAt (does not reset the tick)",
    tickRow?.text === "waiting carrier B" && tickRow?.compactionAt === tickAt
    && tickRow?.compaction?.elapsedMs === 1500,
    JSON.stringify(tickRow));

  // 12) review r2 #3: an unadopted `completed` is NOT a final outcome — a real failure or
  //     cancellation for the same id must be allowed to replace it
  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-latefail") as never);
  store.apply(ev("completed", { method: "native_checkpoint", elapsedMs: 900, adopted: false }, "cmp-180-latefail") as never);
  store.apply(ev("failed", { method: "native_checkpoint", retained: "new_input", retryable: true, elapsedMs: 1200 }, "cmp-180-latefail") as never);
  check("unadopted completed followed by failed same id shows the real failure",
    rowOf("cmp-180-latefail")?.compaction?.phase === "failed"
    && rowOf("cmp-180-latefail")?.compaction?.adopted === false
    && /失败/.test(lineOf("cmp-180-latefail")) && !/未被采纳/.test(lineOf("cmp-180-latefail")),
    JSON.stringify(rowOf("cmp-180-latefail")?.compaction ?? null));

  store.apply(ev("started", { method: "local_summary" }, "cmp-180-latecancel") as never);
  store.apply(ev("completed", { method: "local_summary", elapsedMs: 900, adopted: false }, "cmp-180-latecancel") as never);
  store.apply(ev("cancelled", { method: "local_summary", retained: "turn", retryable: false, elapsedMs: 1100 }, "cmp-180-latecancel") as never);
  check("unadopted completed followed by cancelled same id shows the cancellation",
    rowOf("cmp-180-latecancel")?.compaction?.phase === "cancelled"
    && /取消/.test(lineOf("cmp-180-latecancel")),
    JSON.stringify(rowOf("cmp-180-latecancel")?.compaction ?? null));

  store.apply(ev("started", { method: "native_checkpoint" }, "cmp-180-finalfail") as never);
  store.apply(ev("completed", { method: "native_checkpoint", elapsedMs: 900, adopted: true }, "cmp-180-finalfail") as never);
  store.apply(ev("failed", { method: "native_checkpoint", retained: "new_input", retryable: true, elapsedMs: 1200 }, "cmp-180-finalfail") as never);
  check("adopted completed stays final: later failed same id is rejected",
    rowOf("cmp-180-finalfail")?.compaction?.phase === "completed"
    && rowOf("cmp-180-finalfail")?.compaction?.adopted === true,
    JSON.stringify(rowOf("cmp-180-finalfail")?.compaction ?? null));

  // 13) review r2 #4: cancelled + retryable=false copy is phase-aware (not a settings problem)
  store.apply(ev("started", { method: "local_summary" }, "cmp-180-cancel-nr") as never);
  store.apply(ev("cancelled", { method: "local_summary", retained: "turn", retryable: false, elapsedMs: 1800 }, "cmp-180-cancel-nr") as never);
  const cancelNr = lineOf("cmp-180-cancel-nr");
  check("cancelled retryable=false says not retryable without blaming model/context settings",
    /取消/.test(cancelNr) && /不可重试/.test(cancelNr) && !/模型|上下文窗口/.test(cancelNr)
    && !/请.*重试|手动重试|请重新发送/.test(cancelNr), cancelNr);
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
  check("fallback maps a stable code to readable Chinese (never pasted raw) and names the fallback method",
    /原因：原生 checkpoint 超时/.test(fb) && !/checkpoint timeout/.test(fb) && /本地摘要/.test(fb), fb);
  const fbCode = line({ phase: "fallback", method: "local_summary", fallbackReason: "unknown_reserve" });
  check("fallback unknown_reserve code has a Chinese explanation", /无法确定输出预留/.test(fbCode) && !/unknown_reserve/.test(fbCode), fbCode);
  const fbUnknown = line({ phase: "fallback", method: "local_summary", fallbackReason: "some_new_code" });
  check("fallback unknown stable code does not leak raw code", !/some_new_code/.test(fbUnknown) && /原生压缩不可用/.test(fbUnknown), fbUnknown);
  const meta = compactionMetaLine({
    ...base(), phase: "completed", adopted: true, commitStatus: "committed", failureClass: "none",
    auxProvider: "openai-api", auxModel: "gpt-6-luna", tokensBefore: 12400, tokensAfter: 9100,
    effectiveThreshold: 23120, contextLimit: 272000, summaryGenerationMs: 1200,
    auxCallDurationMs: 900, commitMs: 120, queueWaitMs: 300,
  });
  check("P4 meta line surfaces commit, aux route, tokens, threshold/window and durations in Chinese",
    Boolean(meta) && /已提交/.test(meta!) && meta!.includes("openai-api/gpt-6-luna")
    && /12,400 → 9,100/.test(meta!) && /阈值 23,120/.test(meta!) && /窗口 272,000/.test(meta!)
    && /摘要 1.2 秒/.test(meta!) && /排队 300 毫秒/.test(meta!), String(meta));
  const metaFail = compactionMetaLine({ ...base(), phase: "failed", commitStatus: "failed", failureClass: "timeout" });
  check("P4 meta line explains a failure class in Chinese (code not pasted)",
    Boolean(metaFail) && /提交失败/.test(metaFail!) && /压缩超时/.test(metaFail!) && !/failure_class|timeout/.test(metaFail!), String(metaFail));
  check("P4 meta line absent when no attempt fields are supplied (old producers unchanged)",
    compactionMetaLine(base()) === null);

  // ── P4 merge semantics: later frames that omit attempt fields must not erase them ─────────────
  const p4 = {
    commitStatus: "committed" as const, failureClass: "none", auxProvider: "openai-api", auxModel: "gpt-6-luna",
    tokensBefore: 12400, tokensAfter: 9100, effectiveThreshold: 23120, contextLimit: 272000,
    summaryGenerationMs: 1200, auxCallDurationMs: 900, commitMs: 120, queueWaitMs: 300,
  };
  const mergedP4 = mergeCompactionStatus(
    base({ phase: "completed", adopted: true, elapsedMs: 2000, ...p4 }),
    base({ phase: "resumed", adopted: false, elapsedMs: 2100 }),
  );
  check("merge carries P4 attempt fields onto a later frame that omits them (null-safe, 0 preserved)",
    mergedP4?.tokensBefore === 12400 && mergedP4.tokensAfter === 9100 && mergedP4.commitStatus === "committed"
    && mergedP4.auxModel === "gpt-6-luna" && mergedP4.commitMs === 120 && mergedP4.adopted === true,
    JSON.stringify(mergedP4));
  const mergedBoundary = mergeCompactionStatus(
    base({ phase: "completed", adopted: true, turnId: "turn-9", outcome: "adopted", resultKind: "native_checkpoint" }),
    base({ phase: "resumed", adopted: false }),
  );
  check("merge carries G6–G9 boundary fields onto a later frame that omits them",
    mergedBoundary?.turnId === "turn-9" && mergedBoundary.outcome === "adopted" && mergedBoundary.resultKind === "native_checkpoint",
    JSON.stringify(mergedBoundary));
  check("G8 wait_timeout copy says the message was saved and can be retried later (never a raw code)",
    (() => {
      const line = compactionStatusLine(base({
        phase: "cancelled", method: "native_checkpoint", fallbackReason: "wait_timeout",
        retained: "new_input", retryable: true, elapsedMs: 120000,
      }));
      return line.includes("新消息已保存") && line.includes("可稍后手动重试") && !line.includes("wait_timeout")
        && !line.includes("不可重试");
    })());
  check("G7 source metadata renders adopted source and stale/expired results in Chinese",
    (() => {
      const adoptedMeta = compactionMetaLine(base({
        phase: "completed", adopted: true, outcome: "adopted", resultKind: "native_checkpoint",
        commitStatus: "committed", tokensBefore: 26400, tokensAfter: 18100,
      })) ?? "";
      const staleMeta = compactionMetaLine(base({
        phase: "cancelled", outcome: "cancelled", resultKind: "stale",
        commitStatus: "aborted", failureClass: "snapshot_stale",
      })) ?? "";
      return adoptedMeta.startsWith("来源：原生检查点") && !adoptedMeta.includes("native_checkpoint")
        && staleMeta.includes("来源：过期结果") && staleMeta.includes("结局：已取消")
        && !staleMeta.includes("stale");
    })());
  check("merge lets a later non-null attempt value update the earlier one",
    mergeCompactionStatus(
      base({ phase: "completed", adopted: true, ...p4 }),
      base({ phase: "completed", adopted: true, commitStatus: "skipped", tokensAfter: 12400, commitMs: 0 }),
    )?.commitStatus === "skipped");
  check("compactionReasonCode skips failureClass=none and returns the stable fallback code",
    compactionReasonCode(base({ phase: "completed", adopted: true, ...p4 })) === "committed"
    && compactionReasonCode(base({ phase: "fallback", fallbackReason: "timeout", failureClass: "timeout" })) === "timeout"
    && compactionReasonCode(base({ phase: "failed", failureClass: "no_progress" })) === "no_progress");
  check("review F1: legacy/variant fallback code normalizes to the same stable reason key",
    compactionReasonCode(base({ phase: "fallback", fallbackReason: "checkpoint timeout" })) === "checkpoint_timeout"
    && compactionReasonCode(base({ phase: "fallback", fallbackReason: "Checkpoint-Timeout" })) === "checkpoint_timeout");
  check("review F2: missing numeric P4 keys (undefined) produce no bogus meta line",
    compactionMetaLine({ id: "x", phase: "started", method: "native_inline", fallbackReason: null, elapsedMs: 0,
      adopted: false, retained: null, retryable: null } as CompactionStatus) === null);
  check("review F3: unknown English prose fallbackReason never reaches the user raw",
    (() => {
      const line = compactionStatusLine(base({ phase: "fallback", fallbackReason: "native checkpoint timed out" }));
      return !line.includes("native checkpoint") && !line.includes("timed out") && line.includes("原生压缩不可用");
    })());
  check("aggregateCompactionReasons groups stable reason codes without message content",
    JSON.stringify(aggregateCompactionReasons([
      base({ phase: "fallback", fallbackReason: "timeout" }),
      base({ phase: "fallback", fallbackReason: "timeout" }),
      base({ phase: "failed", failureClass: "no_progress" }),
      base({ phase: "completed", adopted: true, ...p4 }),
    ])) === JSON.stringify({ timeout: 2, no_progress: 1, committed: 1 }));
  const done = line({ phase: "completed", method: "native_checkpoint", elapsedMs: 72000, adopted: true });
  check("completed (adopted) claims completion with total duration", /完成/.test(done) && /总耗时 1 分 12 秒/.test(done), done);
  const unadopted = line({ phase: "completed", method: "native_checkpoint", elapsedMs: 2000, adopted: false });
  check("completed (NOT adopted) must NOT claim success", !/完成|成功|已采纳/.test(unadopted) && /未/.test(unadopted), unadopted);
  check("resumed says execution resumed", /恢复执行/.test(line({ phase: "resumed" })));
  const failed = line({ phase: "failed", retained: "new_input", retryable: true, elapsedMs: 1500 });
  check("failed says the task stopped, what was retained and how to retry",
    /失败/.test(failed) && /任务已停止/.test(failed) && /新输入已保留/.test(failed) && /需要你重试/.test(failed), failed);
  const failedNoRetry = line({ phase: "failed", retained: "new_input", retryable: false, elapsedMs: 1500 });
  check("failed retryable=false says not retryable and never asks for a manual retry",
    /失败/.test(failedNoRetry) && /任务已停止/.test(failedNoRetry) && /新输入已保留/.test(failedNoRetry)
    && /不可重试/.test(failedNoRetry) && !/请.*重试|手动重试|请重新发送/.test(failedNoRetry), failedNoRetry);
  check("failed retryable=true is actionable (no non-retryable wording)",
    /请重新发送/.test(failed) && !/不可重试/.test(failed), failed);
  const cancelled = line({ phase: "cancelled", retained: "turn", retryable: false });
  check("cancelled says the task stopped, what was retained and that it is not retryable",
    /取消/.test(cancelled) && /任务已停止/.test(cancelled) && /当前回合已保留/.test(cancelled)
    && /不可重试/.test(cancelled), cancelled);
  check("cancelled is distinct from failure and completion (no failure/success claim)",
    !/失败/.test(cancelled) && !/完成/.test(cancelled), cancelled);
  check("cancelled non-retryable asks for no manual retry and does not blame model/context settings",
    !/请.*重试|手动重试|请重新发送/.test(cancelled) && !/模型|上下文窗口/.test(cancelled), cancelled);
  const resumedAlone = line({ phase: "resumed", method: "local_summary", adopted: false });
  check("resumed alone (adopted=false) never asserts adoption",
    /恢复执行/.test(resumedAlone) && !/采纳/.test(resumedAlone), resumedAlone);
  const resumedAdopted = line({ phase: "resumed", method: "local_summary", adopted: true });
  check("resumed with confirmed adoption shows the retained adoption",
    /恢复执行/.test(resumedAdopted) && /已采纳/.test(resumedAdopted), resumedAdopted);
  const terminalBase = base({ method: "native_checkpoint", elapsedMs: 4000, adopted: true });
  check("terminal copy ignores elapsedNowMs (elapsed frozen after terminal)",
    compactionStatusLine({ ...terminalBase, phase: "completed" }, 999_999) === compactionStatusLine({ ...terminalBase, phase: "completed" })
    && compactionStatusLine({ ...terminalBase, phase: "failed" }, 999_999) === compactionStatusLine({ ...terminalBase, phase: "failed" })
    && compactionStatusLine({ ...terminalBase, phase: "cancelled" }, 999_999) === compactionStatusLine({ ...terminalBase, phase: "cancelled" })
    && compactionStatusLine({ ...terminalBase, phase: "resumed" }, 999_999) === compactionStatusLine({ ...terminalBase, phase: "resumed" }));
  const waitingNow = compactionStatusLine(base({ phase: "waiting", elapsedMs: 1000 }), 5000);
  check("waiting elapsed advances from elapsedNowMs while active",
    /已等待 5 秒/.test(waitingNow), waitingNow);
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
  const keys = ["id", "phase", "method", "fallbackReason", "elapsedMs", "adopted", "retained", "retryable",
    "turnId", "outcome", "resultKind", "fallbackExplanation",
    "commitStatus", "failureClass", "auxProvider", "auxModel", "tokensBefore", "tokensAfter",
    "effectiveThreshold", "contextLimit", "summaryGenerationMs", "auxCallDurationMs", "commitMs", "queueWaitMs"];
  check("contract fields are all present on the wire (8 base + 12 P4 + 4 G6–G9)", Boolean(firstCmp) && keys.every((k) => k in firstCmp.compaction)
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

  // issue #180 E: stale/replayed frames are ignored by the server projection; snapshot stays truthful
  await prompt("[compaction:replay]");
  const replayFirst = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-replay-"));
  const replayId = replayFirst?.compaction?.id;
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === replayId && f.compaction.phase === "completed");
  await sleep(1200);
  const replayPhases = a.frames.filter((f) => f.t === "status" && f.compaction?.id === replayId).map((f) => f.compaction.phase);
  check("server drops replayed waiting/started after completed (one ordered lifecycle)",
    JSON.stringify(replayPhases) === JSON.stringify(["started", "waiting", "completed"]),
    JSON.stringify(replayPhases));
  const replayDone = a.frames.filter((f) => f.t === "status" && f.compaction?.id === replayId).pop();
  check("server keeps completed + adopted=true on the final frame",
    replayDone?.compaction?.phase === "completed" && replayDone?.compaction?.adopted === true,
    JSON.stringify(replayDone?.compaction ?? null));
  const replayWs = await openWs();
  const replaySnap = await waitFor(replayWs.frames, (f) => f.t === "sessions" && Array.isArray(f.compactions), 10_000);
  const replayEntries = ((replaySnap?.compactions ?? []).find((c: any) => c.sessionId === sid)?.entries ?? [])
    .filter((e: any) => e.id === replayId);
  check("reconnect snapshot after stale replay still reports completed/adopted exactly once",
    replayEntries.length === 1 && replayEntries[0]?.compaction?.phase === "completed"
    && replayEntries[0]?.compaction?.adopted === true,
    JSON.stringify(replayEntries.map((e: any) => e.compaction)));
  replayWs.ws.close();

  await prompt("[compaction:resumed_unadopted]");
  const ru = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-resumed_unadopted-")
    && f.compaction.phase === "resumed");
  check("resumed without any confirmed adoption carries adopted=false on the wire",
    ru?.compaction?.adopted === false, JSON.stringify(ru?.compaction ?? null));

  await prompt("[compaction:resumed_after_adopt]");
  const ra = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-resumed_after_adopt-")
    && f.compaction.phase === "resumed");
  const raId = ra?.compaction?.id;
  await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id === raId && f.compaction.phase === "resumed"
    && f.compaction.elapsedMs >= 1600, 8000);
  const raResumed = a.frames.filter((f) => f.t === "status" && f.compaction?.id === raId && f.compaction.phase === "resumed");
  check("confirmed adoption is retained on every later resumed frame (never downgraded)",
    raResumed.length >= 2 && raResumed.every((f) => f.compaction.adopted === true),
    JSON.stringify(raResumed.map((f) => f.compaction)));

  await prompt("[compaction:failed_noretry]");
  const fnr = await waitFor(a.frames, (f) => f.t === "status" && f.compaction?.id?.startsWith("cmp-failed_noretry-")
    && f.compaction.phase === "failed");
  check("failed retryable=false passes through with retained + elapsed",
    fnr?.compaction?.retryable === false && fnr?.compaction?.retained === "new_input"
    && fnr?.compaction?.elapsedMs === 1500, JSON.stringify(fnr?.compaction ?? null));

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