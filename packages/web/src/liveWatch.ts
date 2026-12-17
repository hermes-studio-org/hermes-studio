// 实时通话「等后台结果」的纯读取逻辑：哪种行算本次委托的 prompt、跨会话回推是哪几行、
// 这一轮的结局在哪。单独成模块有两个理由（同 `liveTranscript.ts`）：
//   · 离开浏览器就能钉住（`scripts/qa/live-emo-captions.mts` 直接 import）；
//   · 委托与回推两处 watcher 共用同一套判据 —— 之前只有一处、用 `lastIndexOf("user")` 认 prompt 行，
//     任何别处落下的 user 行（另一个会话的【完成回推】、操作者自己打字）都会顶掉它。
import type { MsgView } from "./state";

/** 本次实时委托的 prompt 行：`after` 之后第一条带 `via: "live-call"` 的 user 行。
 *  只认这个标记，别的来源的 user 行不能顶替它。 */
export function findDelegationRow(msgs: readonly MsgView[], after: number): number {
  for (let i = after + 1; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.kind === "user" && m.via === "live-call") return i;
  }
  return -1;
}

/** `after` 之后第一条跨会话回推行：带 `from`（别的会话发来）或 `completion`（完成回执）的 user 行。
 *  `since` 给「接通之前的历史不算」用（行自己的 `at` 要 ≥ since；没带 at 的按旧行处理）。 */
export function findPushbackRow(msgs: readonly MsgView[], after: number, since = 0): number {
  for (let i = after + 1; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.kind !== "user" || (m.from === undefined && m.completion === undefined)) continue;
    if ((m.at ?? 0) < since) continue;
    return i;
  }
  return -1;
}

/** 从 `userIdx` 这一轮起的结局（到下一轮开始为止）：有 agent 文本 → 念它；只有 meta →
 *  「出了点问题」；什么都没有 → null（调用方拿超时兜底）。 */
export function turnResult(
  msgs: readonly MsgView[],
  userIdx: number,
): { kind: "agent" | "meta"; text: string } | null {
  let agent: string | null = null;
  let meta: string | null = null;
  for (let i = userIdx + 1; i < msgs.length; i++) {
    const m = msgs[i];
    // 0.55.0 忙时插话（Hermes steer）的 user 行属于同一轮，不是下一轮 —— 跳过它，别在这里截止。
    if (m.kind === "user" && m.steer !== true) break; // 下一轮开始了 —— 这一轮到此为止，别把别人的答复算进来
    if (m.kind === "agent") agent = m.text;
    else if (m.kind === "meta") meta = m.text;
  }
  if (agent && agent.trim()) return { kind: "agent", text: agent };
  if (meta && meta.trim()) return { kind: "meta", text: meta };
  return null;
}

/** 这一轮里最后一次工具调用的标题（给进度注记用，最多 120 字）。没有就空串。 */
export function lastToolTitle(msgs: readonly MsgView[], userIdx: number): string {
  for (let i = msgs.length - 1; i > userIdx; i--) {
    const m = msgs[i];
    if (m.kind === "user") break;
    if (m.kind === "tool") return (m.title || m.kind2 || "").slice(0, 120);
  }
  return "";
}
