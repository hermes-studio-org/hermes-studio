// The turn's state, decided on its own (no DOM, no server): the head dot AND the tail line.
//
// The turn's state used to be two text lines at the transcript tail; the operator deleted them, the
// quiet half became a breathing dot beside the session title, and then he asked for the tail line
// back as ONE row with the elapsed time counted from the send (see `turn-state.ts`). Both live here:
// the dot's 60-second boundary and the line's duration wording cannot be waited for in a browser
// sweep, so they are asserted with injected stamps, and the browser sweeps only check what got DRAWN.
//
// Run: npm run turn-pulse
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKEND_MARK, markOf } from "../../packages/web/src/agents.ts";
import { durationWords, FINISHING_AFTER_MS, SILENT_AFTER_MS, turnLineLabel, turnLinePhase, turnPulseState } from "../../packages/web/src/turn-state.ts";
import { STUDIO_TIP_FIRST_AFTER_MS, STUDIO_TIP_ROTATE_MS, studioTipIndex, studioTips } from "../../packages/web/src/studioTips.ts";

let ok = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { ok += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const T = 1_800_000_000_000; // an arbitrary but fixed "now"
const at = (msAgo: number) => turnPulseState(T - msAgo, T);

// ---- a fresh turn: green, and the words say so -----------------------------------------------
{
  const s = at(0);
  check("a turn that just spoke is not quiet", !s.quiet);
  check("…and its words say the agent is working", /正在工作/.test(s.said), s.said);
  check("…with no duration claimed", !/\d+ 秒/.test(s.said), s.said);
}

// ---- the boundary (inclusive, and it is the number the operator will read) ---------------------
{
  check("59s of silence is still 在跑", !at(SILENT_AFTER_MS - 1000).quiet);
  check("exactly 60s flips to 安静", at(SILENT_AFTER_MS).quiet);
  check("the threshold is 60s — a normal tool call must not turn it amber early", SILENT_AFTER_MS === 60_000, String(SILENT_AFTER_MS));
}

// ---- the wording of the quiet state -------------------------------------------------------------
{
  const s = at(90_000);
  check("a quiet turn is marked quiet", s.quiet);
  check("…and names the silence in 分/秒", /1 分 30 秒/.test(s.said), s.said);
  check("…and points at the stop button", /停止/.test(s.said), s.said);
  const under = at(SILENT_AFTER_MS - 1000);
  check("just under the threshold the words are still the working ones (no duration leak)", !under.quiet && /正在工作/.test(under.said), under.said);
  const big = at(3_600_000);
  check("an hour of silence still reads as a duration", /60 分 0 秒/.test(big.said), big.said);
}

// ---- a clock that disagrees with the server must not produce a negative gap ---------------------
{
  const future = turnPulseState(T + 5_000, T);
  check("a last-activity stamp in the future yields gap 0, not a negative wait", future.gapMs === 0, String(future.gapMs));
  check("…and stays in the working state", !future.quiet);
}

// ---- the tail line's number: ONE formatter, because both indicators state the same quantity -----
{
  check("0s reads as a duration, not as a raw ms count", durationWords(0) === "0 秒", durationWords(0));
  check("sub-minute durations stay in 秒", durationWords(45_000) === "45 秒", durationWords(45_000));
  check("…rounded, not truncated (999ms is 1 秒)", durationWords(999) === "1 秒", durationWords(999));
  check("a minute is named in 分 秒", durationWords(90_000) === "1 分 30 秒", durationWords(90_000));
  check("exactly 60s still carries the 0 秒", durationWords(60_000) === "1 分 0 秒", durationWords(60_000));
  check("an hour is a duration, not an overflow", durationWords(3_600_000) === "60 分 0 秒", durationWords(3_600_000));
  check("a backwards clock never prints a negative wait", durationWords(-5_000) === "0 秒", durationWords(-5_000));
  check("the head's quiet wording reuses it (one number, one set of words)",
    turnPulseState(T - 90_000, T).said.includes(durationWords(90_000)), turnPulseState(T - 90_000, T).said);
}

// ---- answer finished vs turn wrap-up: text quiet 2s reads 收尾中, not an endless 处理中 -----------
{
  check("the finishing boundary is 2s", FINISHING_AFTER_MS === 2_000, String(FINISHING_AFTER_MS));
  check("no answer text yet stays 处理中", turnLinePhase(null, T) === "working");
  check("freshly arrived answer text stays 处理中", turnLinePhase(T - 1_000, T) === "working");
  check("just under 2s stays 处理中", turnLinePhase(T - (FINISHING_AFTER_MS - 1), T) === "working");
  check("exactly 2s after the last answer text flips to 收尾中", turnLinePhase(T - FINISHING_AFTER_MS, T) === "finishing");
  check("…a clock that jumped backwards is not 收尾中", turnLinePhase(T + 5_000, T) === "working");
  check("the two phases have distinct operator words", turnLineLabel("working") === "处理中" && turnLineLabel("finishing") === "收尾中",
    `${turnLineLabel("working")} / ${turnLineLabel("finishing")}`);
}

// ---- who an agent IS: the table the rail row and the transcript label both draw from -------------
{
  const here = dirname(fileURLToPath(import.meta.url));
  const shipped = (p: string): boolean => existsSync(resolve(here, "../../packages/web/public", p.replace(/^\//, "")));
  const h = markOf("hermes"), q = markOf("qoder"), m = markOf("mock");
  check("hermes carries the artwork AND the word the operator named", h.icon === "/coding-agents/hermes.png" && h.label === "Hermes", `${h.icon} ${h.label}`);
  check("…and the web package actually ships that file", shipped(h.icon ?? ""), h.icon ?? "");
  check("qoder does too", q.icon === "/coding-agents/qoder.svg" && q.label === "Qoder" && shipped(q.icon ?? ""), `${q.icon} ${q.label}`);
  check("an agent with no artwork still gets a word and a monogram", !m.icon && m.label === "Mock" && m.letter === "M", `${m.label}/${m.letter}`);
  check("an unknown backend is never blank (monogram + its own id)", markOf("mystery").letter === "M" && markOf("mystery").label === "mystery", JSON.stringify(markOf("mystery")));
  check("a team session (no backend) yields an empty label — the call site falls back to 旧词 AGENT", markOf("").label === "");
  check("both marks resolve through the ONE table (rail and transcript cannot drift)",
    BACKEND_MARK.hermes === h && BACKEND_MARK.mock === m);
}

// ---- the status-line tips: delayed, slow, and scoped to what this session really offers --------
{
  check("the first status tip waits 4s", STUDIO_TIP_FIRST_AFTER_MS === 4_000, String(STUDIO_TIP_FIRST_AFTER_MS));
  check("tips rotate every 15s", STUDIO_TIP_ROTATE_MS === 15_000, String(STUDIO_TIP_ROTATE_MS));
  check("no tip before the delay", studioTipIndex(3_999, 9) === null);
  check("the first tip lands at the boundary", studioTipIndex(4_000, 9, 0) === 0);
  check("the tip advances after one rotation", studioTipIndex(19_000, 9, 0) === 1);
  check("the rotation wraps within the pool", studioTipIndex(4_000 + 9 * STUDIO_TIP_ROTATE_MS, 9, 0) === 0);
  check("an offset changes the starting tip", studioTipIndex(4_000, 9, 3) === 3);
  check("an empty pool never yields an index", studioTipIndex(20_000, 0) === null);
  const plain = studioTips({ hasSkills: false, hasBtw: false, narrow: false, modKey: "⌘" });
  const full = studioTips({ hasSkills: true, hasBtw: true, narrow: false, modKey: "⌘" });
  const ids = full.map((t) => t.id);
  check("skills tips only appear when skills are available",
    !plain.some((t) => t.id === "star" || t.id === "chips") && full.some((t) => t.id === "star") && full.some((t) => t.id === "chips"));
  check("the /btw tip only appears when the session advertises it",
    !plain.some((t) => t.id === "btw") && full.some((t) => t.id === "btw"));
  check("every area is represented in the registry",
    ["composer", "voice", "session", "plan", "approval", "context"].every((area) => full.some((t) => t.area === area)));
  check("every tip has an id and text", full.every((t) => t.id.trim() && t.text.trim()));
  check("tip ids are unique", new Set(ids).size === ids.length);
  check("desktop steer tip names the modifier", full.find((t) => t.id === "steer")?.text.includes("⌘Enter") === true);
  check("narrow steer tip points at the queued row",
    studioTips({ hasSkills: false, hasBtw: false, narrow: true, modKey: "⌘" }).find((t) => t.id === "steer")?.text.includes("↑") === true);
}

console.log(`\n${ok} ok, ${failed} failed`);
process.exit(failed ? 1 : 0);
