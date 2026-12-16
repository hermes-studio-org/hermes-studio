/**
 * #144: the two pieces of the store fix that can be proven without a live cockpit.
 *
 * The reported failure was SQLITE_IOERR_GETTEMPPATH (6410) on a 660-session store — 27 throws in
 * 7 minutes, 12 on the WS upgrade path and 14 on the 30s sweep tick. `integrity_check` was ok and
 * writes never stopped: the database was fine, the sort simply had nowhere to spill. So the claims
 * this script pins are (a) the reason string keeps 6410 apart from 11, because 「数据库坏了」 and
 * 「没有可用的临时目录」 send an operator to completely different places, and (b) the index that
 * stops the sorter from forming at all is actually created, and actually used by the query the
 * cold pool runs.
 *
 * The degradation fallbacks themselves (#coldCandidates and the tick's warm set) are private and
 * only reachable through the WS/sweep paths; `cold-paging.mts` covers the read paths they feed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describeStoreError, Store } from "../../packages/server/src/store/store.ts";

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`FAIL  ${name} — ${e instanceof Error ? e.message : String(e)}`);
  }
}

const dir = mkdtempSync(path.join(tmpdir(), "agentus-144-"));
const file = path.join(dir, "hermes-studio.sqlite");
const store = new Store(file);
try {
  check("a fresh store carries idx_sessions_created", () => {
    const probe = new DatabaseSync(file);
    try {
      const rows = probe
        .prepare("select name from sqlite_master where type='index' and tbl_name='sessions'")
        .all() as { name: string }[];
      assert.ok(rows.some((r) => r.name === "idx_sessions_created"),
        `sessions indexes: ${rows.map((r) => r.name).join(", ") || "(none)"}`);
    } finally {
      probe.close();
    }
  });

  check("the index satisfies the cold-pool sort with no sorter in the plan", () => {
    const probe = new DatabaseSync(file);
    try {
      // Exactly what `listSessions(true)` prepares: no where clause, ordered by created_at desc.
      const plan = JSON.stringify(probe
        .prepare("explain query plan select * from sessions order by created_at desc")
        .all());
      assert.ok(!/SORTER/i.test(plan), `the plan still sorts: ${plan}`);
      assert.ok(/idx_sessions_created/i.test(plan), `the plan ignores the index: ${plan}`);
    } finally {
      probe.close();
    }
  });

  check("6410 reads as a temp-directory problem, not a damaged file", () => {
    const s = describeStoreError({ code: "ERR_SQLITE_ERROR", errcode: 6410, errstr: "no temp path" });
    assert.match(s, /6410/);
    assert.match(s, /GETTEMPPATH/);
    assert.doesNotMatch(s, /CORRUPT/);
  });

  check("11 still reads as corruption — the two must not blur together", () => {
    const s = describeStoreError({ code: "ERR_SQLITE_ERROR", errcode: 11, errstr: "file is not a database" });
    assert.match(s, /CORRUPT/);
    assert.doesNotMatch(s, /GETTEMPPATH/);
  });

  check("an unmapped code keeps its number and gains no invented note", () => {
    const s = describeStoreError({ code: "ERR_SQLITE_ERROR", errcode: 1, errstr: "SQLITE_ERROR" });
    assert.match(s, /errcode=1\b/);
    assert.ok(!/CORRUPT|GETTEMPPATH/.test(s), s);
  });

  check("a plain Error still produces something readable", () => {
    assert.match(describeStoreError(new Error("boom")), /boom/);
  });
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);