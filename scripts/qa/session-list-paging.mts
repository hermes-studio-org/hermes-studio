// #121: the session-list page must be a WINDOW onto the whole scope, not a hard fold.
//
// The old failure had three shapes, all covered here against the pure contract the route uses:
//   1. `--workspace X --limit 200` on a 129-cold workspace answered 50 (the cold page was taken
//      BEFORE the workspace filter);
//   2. `--limit 400` silently became 200;
//   3. `cold_omitted` named the missing rows but gave no way to reach them.
//
//   npx tsx scripts/qa/session-list-paging.mts
import { listSessions, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX, type CockpitSessionRow } from "../../packages/server/src/cockpit/api.js";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? (pass += 1) : (fail += 1);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const row = (id: string, workspace: string, opts: { cold?: boolean; name?: string; lastAt?: number } = {}): CockpitSessionRow => ({
  id,
  name: opts.name ?? id,
  backend: "mock",
  status: opts.cold === false ? "ready" : "reaped",
  cwd: workspace,
  workspace,
  createdAt: opts.lastAt ?? 1000,
  cold: opts.cold !== false,
  wakeable: opts.cold !== false,
  archived: false,
  lastAt: opts.lastAt ?? 1000,
  stage: "unclassified",
  plan: { done: 0, total: 0, title: null },
  permissions: 0,
});

const hot = row("live-1", "/live", { cold: false, lastAt: 9999 });
const busy = Array.from({ length: 129 }, (_, i) => row(`x${String(i).padStart(3, "0")}`, "/busy", { lastAt: 5000 - i }));
const others = Array.from({ length: 10 }, (_, w) =>
  Array.from({ length: 4 }, (_, i) => row(`o${w}-${i}`, `/ws/${w}`, { lastAt: 4000 - w * 10 - i })),
).flat();
const rows = [hot, ...busy, ...others]; // 1 live + 169 cold

console.log("\n[1] filter BEFORE page: --workspace X --limit 200 sees all 129 cold rows");
{
  const r = listSessions(rows, { workspace: "/busy", limit: 200 });
  check("every cold row in the workspace is returned", r.rows.length === 129, `got ${r.rows.length}`);
  check("cold_omitted is really 0", r.meta.cold_omitted === 0, `got ${r.meta.cold_omitted}`);
  check("nothing is capped once the page fits", r.meta.capped === false, `capped=${r.meta.capped}`);
  check("meta.total counts matches, not the global scope", r.meta.total === 129, `got ${r.meta.total}`);
  check("next is null at the end of the filtered scope", r.meta.next === null, `got ${r.meta.next}`);
}

console.log("\n[2] --limit is honoured, not silently clamped");
{
  const many = Array.from({ length: LIST_LIMIT_MAX + 20 }, (_, i) => row(`m${i}`, "/many", { lastAt: 20000 - i }));
  const r = listSessions(many, { limit: LIST_LIMIT_MAX });
  check(`limit ${LIST_LIMIT_MAX} returns ${LIST_LIMIT_MAX} rows`, r.rows.length === LIST_LIMIT_MAX, `got ${r.rows.length}`);
  check("applied.limit echoes what was asked", r.meta.applied.limit === LIST_LIMIT_MAX, JSON.stringify(r.meta.applied));
  const r400 = listSessions(many, { limit: 400 });
  check("--limit 400 returns 400 (the old max was 200)", r400.rows.length === 400, `got ${r400.rows.length}`);
}

console.log("\n[3] paging: meta.next walks every omitted row");
{
  const seen: string[] = [];
  let cursor: number | null | undefined = 0;
  const pages: number[] = [];
  for (let guard = 0; guard < 100 && cursor !== null && cursor !== undefined; guard += 1) {
    const r = listSessions(rows, { limit: 37, offset: cursor });
    pages.push(r.rows.length);
    seen.push(...r.rows.map((x) => x.id));
    cursor = r.meta.next;
  }
  check("a 170-row scope takes 5 pages", pages.length === 5, JSON.stringify(pages));
  check("every row is reachable exactly once", seen.length === rows.length && new Set(seen).size === rows.length,
    `seen=${seen.length} unique=${new Set(seen).size}`);
  check("the default page is still 20 rows", listSessions(rows).rows.length === LIST_LIMIT_DEFAULT);
  const first = listSessions(rows);
  check("the first page points at offset 20", first.meta.next === 20, `got ${first.meta.next}`);
  check("cold_omitted counts the cold rows NOT in this page",
    first.meta.cold_omitted === 169 - first.rows.filter((r) => r.cold).length,
    `got ${first.meta.cold_omitted}`);
  const last = listSessions(rows, { limit: 37, offset: 148 });
  check("the tail page has no next", last.meta.next === null && last.rows.length === 22, JSON.stringify(last.meta.next));
  check("the tail page is honest: no more rows, no cold left behind",
    last.meta.capped === false && last.meta.cold_omitted === 0,
    JSON.stringify({ capped: last.meta.capped, cold_omitted: last.meta.cold_omitted }));
  const mid = listSessions(rows, { limit: 37, offset: 37 });
  check("a middle page counts only cold rows AFTER it", mid.meta.cold_omitted === 96,
    `got ${mid.meta.cold_omitted}`);
  check("capped mirrors next on every page",
    [first, mid, last].every((r) => r.meta.capped === (r.meta.next !== null)));
}

console.log("\n[4] --grep is applied before the slice, not after");
{
  const needle = row("needle", "/ws/9", { name: "UNIQUE-NEEDLE", lastAt: 1 });
  const r = listSessions([...rows, needle], { grep: "unique-needle", limit: 1 });
  check("a match older than the first 20 still answers", r.rows.length === 1 && r.rows[0]?.id === "needle",
    JSON.stringify(r.rows.map((x) => x.id)));
  check("meta.total counts only matches", r.meta.total === 1, `got ${r.meta.total}`);
}

console.log("\n[5] --by workspace buckets the SAME paged rows, no row lost or duplicated");
{
  const r = listSessions(rows, { workspace: "/busy", limit: 200, by: "workspace" });
  const grouped = (r.groups ?? []).flatMap((g) => g.sessions.map((s) => s.id));
  check("one bucket for the filtered workspace", (r.groups ?? []).length === 1, `got ${(r.groups ?? []).length}`);
  check("groups and rows agree exactly", grouped.length === r.rows.length && grouped.every((id, i) => id === r.rows[i]?.id));
}

console.log("\n[6] the three cold-carrying sessions producers send the same full cold list (#121 review F1)");
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Store } = await import("../../packages/server/src/store/store.ts");
  const { SessionManager } = await import("../../packages/server/src/acp/session-manager.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-121-emit-"));
  const store = new Store(path.join(root, "hermes-studio.sqlite"));
  for (let i = 0; i < 30; i++) {
    store.upsertSession({
      id: `emit-${i}`, backend: "mock", acpSessionId: null, cwd: "/ws/deep", workspace: "/ws/deep",
      title: `Emit ${i}`, status: "reaped", pid: null, createdAt: 1000 + i, closedAt: null, home: null,
    } as never);
  }
  const frames: { t: string; cold?: { id: string }[] }[] = [];
  const mgr = new SessionManager(store, (e: { t: string; cold?: { id: string }[] }) => frames.push(e));
  await (mgr as unknown as {
    setStage(id: string, stage: "todo", source?: "manual"): Promise<unknown>;
  }).setStage("emit-0", "todo");
  const emitted = frames.filter((f) => f.t === "sessions").at(-1);
  check("manager's own #emitSessions carries all 30 cold rows (old page gave 20)",
    emitted?.cold?.length === 30, `got ${emitted?.cold?.length}`);
  check("every deep-cold id is present in the emitted frame",
    ["emit-0", "emit-19", "emit-29"].every((id) => emitted?.cold?.some((r) => r.id === id)));
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
