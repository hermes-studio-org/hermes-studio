/**
 * issue #132 — the fence/CAS retry, asserted without a live agent.
 *
 * What is locked here:
 *  1. the PREDICATE — `revision_conflict` / `stale_generation` retry, `session_busy` does not
 *     (retrying a busy refusal just burns the same answer and delays the operator's error);
 *  2. the LOOP — 3 tries by default, backoff between them, the last error propagates;
 *  3. the DISPLAY — a bare token becomes a sentence, and the token is not lost;
 *  4. the ORDER in `#startup` — `ready` is announced only after the two fence writes.
 *
 * Run: npx tsx scripts/qa/revision-conflict-cas.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isRetryableFenceError, withFenceRetry } from "../../packages/server/src/acp/fence-retry.ts";
import { describeAcpError, explainAcpError } from "../../packages/server/src/acp/errors.ts";

let pass = 0;
const ok = (name: string, fn: () => void | Promise<void>) => async () => {
  await fn();
  pass += 1;
  console.log(`  ok  ${name}`);
};

/** The wire shape Hermes sends: protocol title in `message`, the reason in `data.details`. */
const acpErr = (details: string, message = "Internal error") =>
  Object.assign(new Error(message), { data: { details } });

const tests = [
  ok("revision_conflict is retryable (even behind a protocol title)", () => {
    assert.equal(isRetryableFenceError(acpErr("revision_conflict")), true);
  }),
  ok("stale_generation is retryable", () => {
    assert.equal(isRetryableFenceError(acpErr("stale_generation")), true);
  }),
  ok("session_busy is NOT retryable", () => {
    assert.equal(isRetryableFenceError(acpErr("session_busy")), false);
  }),
  ok("plain text errors are NOT retryable", () => {
    assert.equal(isRetryableFenceError(new Error("unknown model: x")), false);
    assert.equal(isRetryableFenceError(undefined), false);
  }),
  ok("withFenceRetry retries a fence refusal and returns the third answer", async () => {
    let calls = 0;
    const gaps: number[] = [];
    const value = await withFenceRetry(async () => {
      calls += 1;
      if (calls < 3) throw acpErr("revision_conflict");
      return "landed";
    }, { sleep: async (ms) => { gaps.push(ms); } });
    assert.equal(value, "landed");
    assert.equal(calls, 3, "three attempts: two refused, one landed");
    assert.deepEqual(gaps, [120, 240], "backoff grows with the attempt");
  }),
  ok("withFenceRetry gives up after 3 and rethrows the last fence error", async () => {
    let calls = 0;
    await assert.rejects(
      withFenceRetry(async () => { calls += 1; throw acpErr("revision_conflict"); }, { sleep: async () => {} }),
      (e: unknown) => describeAcpError(e) === "revision_conflict",
    );
    assert.equal(calls, 3);
  }),
  ok("withFenceRetry never retries a busy refusal", async () => {
    let calls = 0;
    await assert.rejects(
      withFenceRetry(async () => { calls += 1; throw acpErr("session_busy"); }, { sleep: async () => {} }),
      (e: unknown) => describeAcpError(e) === "session_busy",
    );
    assert.equal(calls, 1, "one try — a turn owns the floor, waiting is the caller's call");
  }),
  ok("explainAcpError turns the token into a sentence WITHOUT dropping it", () => {
    const said = explainAcpError(acpErr("revision_conflict"));
    assert.match(said, /重试/);
    assert.match(said, /revision_conflict/);
  }),
  ok("explainAcpError leaves an actionable agent sentence alone", () => {
    const raw = "Model `x` was not found in this provider's model listing";
    assert.equal(explainAcpError(acpErr(raw)), raw);
  }),
  ok("#startup announces `ready` only after the fence writes", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../packages/server/src/acp/session-manager.ts"), "utf8");
    const start = src.indexOf("async #startup(");
    const end = src.indexOf("async ", src.indexOf("this.#updateSession(live);", start) + 10);
    const body = src.slice(start, end > 0 ? end : start + 6000);
    const at = (needle: string) => {
      const i = body.indexOf(needle);
      assert.ok(i >= 0, `#startup should still contain ${needle}`);
      return i;
    };
    const mode = at("await this.#applyDefaultMode(live)");
    const replay = at("await this.#replayPendingModel(live.info.id)");
    const remembered = at("await this.#applyRememberedContext(live)");
    // The FIRST `session` frame after the mode write is the one the page listens for, so it — not
    // merely the last one — must come after both fence writes.
    const readyAt = body.indexOf("this.#updateSession(live)", mode);
    assert.ok(readyAt >= 0, "#startup should still broadcast the session row");
    assert.ok(mode < replay && replay < remembered && remembered < readyAt,
      `order must be mode → replay → remembered → ready (got ${mode}/${replay}/${remembered}/${readyAt})`);
  }),
  ok("set_model / config writes go through the helper", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../packages/server/src/acp/session-manager.ts"), "utf8");
    assert.match(src, /withFenceRetry\(\s*\(\)\s*=>\s*conn\.request\("session\/set_model"/);
    assert.equal((src.match(/setSessionConfigOption\(/g) ?? []).length >= 2, true);
    assert.equal((src.match(/withFenceRetry\(\(\) => s\.conn!?\.?setSessionConfigOption\(/g) ?? []).length >= 1, true,
      "the config-option writer is fenced too");
  }),
];

for (const t of tests) await t();
console.log(`\nrevision-conflict-cas: ${pass}/${tests.length} assertions passed`);
