// QA (0.63.3) — `/api/fs/*` 的相对路径必须按会话 cwd / 显式 base 解析，绝不落到服务端 cwd。
//
// Run: npx tsx scripts/qa/file-changes-fs.mts
import os from "node:os";
import path from "node:path";
import { expandPath, FsError } from "../../packages/server/src/fs.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const base = path.join(os.tmpdir(), "hermes-studio-fc-base");
const rel = expandPath("src/a.ts", base);
check("相对路径按 base 解析", rel === path.resolve(base, "src/a.ts"), rel);
let threw = "";
try { expandPath("src/a.ts"); } catch (e) { threw = e instanceof FsError ? e.code : "wrong-error"; }
check("无 base/sessionId 的相对路径明确报错", threw === "bad_path", threw);
check("绝对路径不受 base 影响", expandPath("/abs/x.ts", base) === path.resolve("/abs/x.ts"));
check("~ 展开仍可用", expandPath("~/x.ts", base) === path.join(os.homedir(), "x.ts"));

console.log(`\n${fail === 0 ? "OK" : "FAILED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
