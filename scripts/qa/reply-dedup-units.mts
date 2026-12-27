// #164 pure guards + source-level assertions for the fallback-receipt dedup contract.
//
// Run: npx tsx scripts/qa/reply-dedup-units.mts
import fs from "node:fs";
import path from "node:path";
import { isFallbackConclusion, sameDeliveredBody } from "../../packages/server/src/acp/reply-body.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

// R2 fingerprint helper — turn_replies.body IS the fingerprint (no new column).
check("R2: same non-empty body is a duplicate", sameDeliveredBody("【结论】XYZ", "【结论】XYZ") === true);
check("R2: whitespace-only difference is still the same body", sameDeliveredBody("  【结论】XYZ\n", "【结论】XYZ") === true);
check("R2: first delivery (prev null/empty) is not a duplicate", sameDeliveredBody(null, "x") === false && sameDeliveredBody("", "x") === false);
check("R2: different new content is not a duplicate", sameDeliveredBody("old", "new") === false);

// R4 conservative conclusion-frame gate.
check("R4: normal end_turn is a quotable conclusion frame", isFallbackConclusion("end_turn") === true);
check("R4: missing/unknown stop reason is not a conclusion frame",
  isFallbackConclusion(null) === false && isFallbackConclusion(undefined) === false && isFallbackConclusion("") === false);
check("R4: forced stops are not conclusion frames",
  isFallbackConclusion("cancelled") === false && isFallbackConclusion("refusal") === false && isFallbackConclusion("max_tokens") === false);

const root = path.join(import.meta.dirname, "../..");
const sm = fs.readFileSync(path.join(root, "packages/server/src/acp/session-manager.ts"), "utf8");
const store = fs.readFileSync(path.join(root, "packages/server/src/store/store.ts"), "utf8");
const cli = fs.readFileSync(path.join(root, "bin/cli.mjs"), "utf8");

check("R1: fallback delivery consults latestSelfDelivery before quoting",
  sm.includes("latestSelfDelivery(e.origin, target, e.at)") && sm.includes("suppressed = \"self\""));
check("R1: self-push detection excludes platform completion notices",
  store.includes("json_extract(payload, '$.completion') is null"));
check("R1/R2: suppressed deliveries attach no body and keep the first fingerprint",
  sm.includes("finalBody = suppressed ? \"\" : body") && sm.includes("if (!suppressed)") && sm.includes("for (const id of groupIds)"));
check("R2: neutral and timeout/done deliveries all pass dedupe:true",
  (sm.match(/dedupe: true/g) ?? []).length >= 3);
check("R3: neutral note carries the duplicate-check sentence",
  sm.includes("正文可能与该会话此前自行推送的内容重复，请先核是否已处置"));
check("R5: settleTurnReply is a silent terminal phase (no cancel delivery)",
  sm.includes("settleTurnReply(") && sm.includes('phase: "settled"') && !/settleTurnReply[\s\S]{0,900}#deliverTurnReplies/.test(sm));
check("R5: CLI exposes `session replies settle`", cli.includes('sub === "settle"') && cli.includes("settle: true"));

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
