// QA 侧读 cockpit sqlite 的**唯一**入口（#153）。
//
// 为什么存在：`scripts/qa/` 里曾经有 4 个脚本 shell out 到外部 `sqlite3` 二进制，而它既不在
// package.json 里、也不在文档的前置条件里。缺了这个二进制时 `execFileSync` 抛 ENOENT，被
// `catch { return []; }` 吞成「查询无结果」，于是验收输出看起来像产品回归（回执没投递），
// 真因（缺依赖）一个字都不出现，甚至让后面的小节全都没跑。
//
// 服务端读同一个库用的是 `node:sqlite`（`packages/server/src/store/store.ts`，零外部依赖），
// QA 照同一范式：**没有外部二进制**，且「查询无结果」与「查询失败」不再同形——失败会抛。
// 用 .mjs（不是 .mts）：这些验收脚本是 `node scripts/qa/*.mjs` 直接跑的，不能依赖 tsx。
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";

/** 隔离数据目录里的库文件名（历史上有过三个名字，按存在的那个取）。找不到就抛，不返回 null。 */
export function pickDbFile(dataDir) {
  for (const name of ["hermes-studio.sqlite", "agentslot.sqlite", "agentus.sqlite"]) {
    const p = path.join(dataDir, name);
    if (existsSync(p)) return p;
  }
  throw new Error(`no cockpit sqlite in ${dataDir} (expected hermes-studio.sqlite)`);
}

/** 跑一条 SELECT，返回行数组。库不存在 / SQL 出错 / 库被锁 **都抛**（不吞成空结果）。 */
export function readRows(dbPath, sql) {
  if (!existsSync(dbPath)) throw new Error(`qa db missing: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

/** 同 readRows，但把 `payload` 列按 JSON 解析；解析不了的行**记下来**（不是静默变空）。
 *  返回 `{ rows, bad }`：`bad` 非空时调用方应当报 FAIL，而不是当作「库里没有」。 */
export function readPayloadRows(dbPath, sql) {
  const rows = [];
  const bad = [];
  for (const r of readRows(dbPath, sql)) {
    const seq = Number(r.seq ?? 0);
    try {
      rows.push({ seq, payload: JSON.parse(String(r.payload ?? "{}")) });
    } catch (e) {
      bad.push(`seq=${seq}: ${(e)?.message ?? e}`);
    }
  }
  return { rows, bad };
}
