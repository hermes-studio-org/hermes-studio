// #153 回归守卫：QA 脚本不许再 shell out 到外部 `sqlite3` CLI，且读库助手必须把「查询失败」
// 与「查询无结果」分开（失败要抛，不能吞成 `[]`）。
//
//   node scripts/qa/qa-db-sweep.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickDbFile, readPayloadRows, readRows } from "./lib/qa-db.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// ---- 1. 类守卫：scripts/qa 下不再有 `execFileSync("sqlite3"` -------------------------------
const qaDir = path.join(ROOT, "scripts/qa");
const offenders = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(mjs|mts|js|ts)$/.test(e.name)) continue;
    if (p === fileURLToPath(import.meta.url)) continue; // 本脚本的正则是字面量，别把自己算进去
    const src = fs.readFileSync(p, "utf8");
    // 注释里提一句「不再 shell out 到 sqlite3」是好的，只认真正调用它的形态
    const hits = [...src.matchAll(/execFileSync\(\s*["']sqlite3["']/g)];
    if (hits.length) offenders.push(path.relative(ROOT, p));
  }
};
walk(qaDir);
check("no QA script shells out to the undeclared `sqlite3` binary", offenders.length === 0, offenders.join(", "));
check("the shared reader exists (node:sqlite, zero external deps)",
  fs.existsSync(path.join(qaDir, "lib/qa-db.mjs")));
const helper = fs.readFileSync(path.join(qaDir, "lib/qa-db.mjs"), "utf8");
check("…and it reads via node:sqlite like the server store does",
  /from "node:sqlite"/.test(helper) && /DatabaseSync/.test(helper));

// ---- 2. 助手语义：缺库/坏 SQL 抛，空结果才是 [] -------------------------------------------
const tmp = fs.mkdtempSync(path.join("/tmp", "qa-db-sweep-"));
let threw = "";
try { pickDbFile(tmp); } catch (e) { threw = String((e)?.message ?? e); }
check("pickDbFile throws when there is no db (never returns null/undefined)", /no cockpit sqlite/.test(threw), threw);

// 造一个真库：一行能解析的 payload + 一行坏 JSON
const { DatabaseSync } = await import("node:sqlite");
const dbPath = path.join(tmp, "hermes-studio.sqlite");
const db = new DatabaseSync(dbPath);
db.exec("create table messages (seq integer, session_id text, kind text, payload text)");
const goodPayload = JSON.stringify({ text: "ok" });
db.prepare("insert into messages (seq, session_id, kind, payload) values (1,'s1','user',?)").run(goodPayload);
db.prepare("insert into messages (seq, session_id, kind, payload) values (2,'s1','user','{bad json')").run();
db.close();
check("pickDbFile finds the db by its historical names", pickDbFile(tmp) === dbPath);

let sqlThrew = "";
try { readRows(dbPath, "select * from no_such_table"); } catch (e) { sqlThrew = String((e)?.message ?? e); }
check("readRows THROWS on a bad query (not silently [])", /no such table/i.test(sqlThrew), sqlThrew);
check("readRows returns [] for a query with no rows", readRows(dbPath, "select * from messages where seq=99").length === 0);
check("readRows returns the row that is there", readRows(dbPath, "select seq from messages where seq=1").length === 1);

const { rows, bad } = readPayloadRows(dbPath, "select seq, payload from messages order by seq");
check("readPayloadRows keeps the parseable row", rows.length === 1 && rows[0].payload.text === "ok", JSON.stringify(rows));
check("…and REPORTS the unparseable one instead of dropping it silently", bad.length === 1 && /seq=2/.test(bad[0]), JSON.stringify(bad));

let missingThrew = "";
try { readRows(path.join(tmp, "nope.sqlite"), "select 1"); } catch (e) { missingThrew = String((e)?.message ?? e); }
check("readRows throws when the db file is missing", /qa db missing/.test(missingThrew), missingThrew);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
