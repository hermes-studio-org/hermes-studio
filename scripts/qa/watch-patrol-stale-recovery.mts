// #170 regression: a healthy patrol must not be declared stale just because its default
// stale threshold (300s) collides with its own interval (>=300s); once stale, patrol scheduling
// and manual patrol must still run, and a successful quiet look / resume must clear stale.
//
// Pure Store + WatchService + WatchRuntime, fake observer, manual clock. No server, no network.
// Run: npx tsx scripts/qa/watch-patrol-stale-recovery.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, type SessionRow } from "../../packages/server/src/store/store.ts";
import { WatchService } from "../../packages/server/src/watch/service.ts";
import { WatchRuntime } from "../../packages/server/src/watch/runtime.ts";
import type { ObserverEngine } from "../../packages/server/src/watch/observer.ts";
import type { ProactivitySettings, WatchView } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-patrol-stale-"));
const store = new Store(path.join(root, "test.sqlite"));
store.upsertSession({
  id: "s1", backend: "mock" as SessionRow["backend"], acpSessionId: null, cwd: root,
  title: "patrol-owner", status: "ready" as SessionRow["status"], pid: null,
  createdAt: 1, closedAt: null, archivedAt: null,
} as SessionRow);

let now = 1_800_000_000_000;
const proactivity: ProactivitySettings = {
  enabled: true, level: "default", quietHours: { enabled: false, start: "22:00", end: "08:00" },
};
let lookCalls = 0;
const lookCounts = new Map<string, number>();
const looks = (id: string): number => lookCounts.get(id) ?? 0;
const fakeObserver = {
  patrol: async (watch: WatchView) => {
    lookCalls++;
    lookCounts.set(watch.id, (lookCounts.get(watch.id) ?? 0) + 1);
    return { verdict: "quiet" as const, decision: "quiet", summary: "巡检正常", durationMs: 5, budgetUsed: 0 };
  },
} as unknown as ObserverEngine;
const fakeSessions = {
  list: () => [],
  isBusy: () => false,
  resume: async () => ({}),
  awaitReady: async () => ({}),
  prompt: async () => ({}),
  pendingPermissions: () => [],
  backgroundSnapshots: () => [],
};
let runtimeRef!: WatchRuntime;
const svc = new WatchService({
  store,
  emit: () => {},
  getProactivity: () => proactivity,
  now: () => now,
  digestMs: 60_000,
  observerAvailable: () => true,
  publishNotice: () => {},
  dismissNotice: () => {},
  onAttention: (w, a) => runtimeRef?.onAttention(w, a),
});
const runtime = new WatchRuntime({
  store, service: svc, observer: fakeObserver, sessions: fakeSessions,
  now: () => now, observerAvailable: () => true, runtimeEnabled: () => true,
});
runtimeRef = runtime;
const w = (id: string): WatchView => store.getWatch(id)!;
const staleAttn = (id: string): boolean => (w(id).attentions ?? []).some((a) => a.fingerprint === "stale");

// ① default patrol cadence (interval=300s, staleAfterMs unset) → healthy look must not stale.
const wDefault = svc.create({
  title: "patrol-default", mode: "patrol", ownerSessionId: "s1",
  patrol: { enabled: true, intervalMs: 300_000, idleBackoffMs: 300_000 },
  staleAfterMs: null, wakePolicy: { mode: "never" },
}).watch;
runtime.tick();
await flush();
check("setup: first default-cadence look ran quiet and advanced lastLookAt",
  looks(wDefault.id) === 1 && w(wDefault.id).lastLookAt === now,
  `looks=${looks(wDefault.id)} lastLookAt=${w(wDefault.id).lastLookAt}`);
now += 300_001;
svc.tick(now);
const w1 = w(wDefault.id);
check("default patrol (interval 300s, stale unset) is NOT stale after 300s",
  w1.state === "active" && !staleAttn(w1.id),
  JSON.stringify({ state: w1.state, lastLookAt: w1.lastLookAt, attentions: w1.attentions }));

// ② stale patrol still gets scheduled automatically; a quiet success revives it and clears stale.
const w2 = svc.create({
  title: "stale-auto", mode: "patrol", ownerSessionId: "s1",
  patrol: { enabled: true, intervalMs: 100, idleBackoffMs: 100 },
  staleAfterMs: 50, wakePolicy: { mode: "never" },
}).watch;
now += 1000;
svc.tick(now);
check("setup: explicit tiny staleAfter becomes stale", w(w2.id).state === "stale" && staleAttn(w2.id));
const before2 = looks(w2.id);
runtime.tick();
await flush();
const after2 = w(w2.id);
check("stale patrol is still scheduled and a successful quiet look revives it",
  looks(w2.id) === before2 + 1 && after2.state === "active" && !staleAttn(w2.id)
    && after2.lastLookAt === now,
  JSON.stringify({ looks: looks(w2.id), state: after2.state, attentions: after2.attentions, lastLookAt: after2.lastLookAt }));

// ③ manual patrol on a stale watch is not silently ignored.
const w3 = svc.create({
  title: "stale-manual", mode: "patrol", ownerSessionId: "s1",
  patrol: { enabled: true, intervalMs: 100_000, idleBackoffMs: 100_000 },
  staleAfterMs: 50, wakePolicy: { mode: "never" },
}).watch;
now += 1000;
svc.tick(now);
check("setup: manual-patrol watch is stale", w(w3.id).state === "stale");
const before3 = looks(w3.id);
svc.patrolNow(w3.id);
runtime.tick();
await flush();
const after3 = w(w3.id);
check("manual patrol on a stale watch runs the look and revives it",
  looks(w3.id) === before3 + 1 && after3.state === "active" && !staleAttn(w3.id),
  JSON.stringify({ looks: looks(w3.id), state: after3.state, attentions: after3.attentions }));

// ④ resume() clears the stale attention instead of leaving a Needs-attention tail.
const w4 = svc.create({
  title: "stale-resume", mode: "patrol", ownerSessionId: "s1",
  patrol: { enabled: true, intervalMs: 100_000, idleBackoffMs: 100_000 },
  staleAfterMs: 50, wakePolicy: { mode: "never" },
}).watch;
now += 1000;
svc.tick(now);
check("setup: resume watch is stale", w(w4.id).state === "stale" && staleAttn(w4.id));
const resumed = svc.resume(w4.id);
check("resume() clears the stale attention and staleAt",
  resumed?.state === "active" && !staleAttn(w4.id) && (resumed?.staleAt ?? null) === null,
  JSON.stringify({ state: resumed?.state, attentions: resumed?.attentions, staleAt: resumed?.staleAt }));

// ⑤ CLI exposes --stale-after-ms for create/update (documented workaround reachable).
const cliSrc = fs.readFileSync(path.join(import.meta.dirname, "../../bin/cli.mjs"), "utf8");
const createBlock = cliSrc.slice(cliSrc.indexOf('if (verb === "create")'), cliSrc.indexOf('if (verb === "update")'));
const updateBlock = cliSrc.slice(cliSrc.indexOf('if (verb === "update")'), cliSrc.indexOf('if (verb === "pause"'));
check("CLI watch create accepts --stale-after-ms", createBlock.includes('"stale-after-ms"') && createBlock.includes("body.staleAfterMs"));
check("CLI watch update accepts --stale-after-ms", updateBlock.includes('"stale-after-ms"') && updateBlock.includes("body.staleAfterMs"));

store.close();
fs.rmSync(root, { recursive: true, force: true });
console.log(`\nwatch-patrol-stale-recovery: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
