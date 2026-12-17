import type { MsgView } from "./state";

/** 实时通话字幕的「一次说话 = 一条目」（#148 验收 2）。
 *
 *  操作者说一句 → 前台模型把它改写成委托请求发给后台，于是 transcript 里出现两条紧邻的行：
 *  先是一行 `voice/user`（🎙 原话），后面紧跟一行 `user`（改写后的委托，`via: "live-call"`）。
 *  两者是**同一次说话**，分开画出来就是「用户的话出现两份」。
 *
 *  这里把紧邻的 🎙 原话收进委托行（`original`），只留卡片一条；原话不是委托时（前台自己答的、
 *  或者像级联档那样没有委托行）原样返回，⚙️ 什么都不改。
 *
 *  纯函数：输入输出都是消息数组，`npm run live-emo-captions` 直接钉它。 */
export function foldVoiceIntoDelegations(msgs: MsgView[]): MsgView[] {
  const out: MsgView[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const next = msgs[i + 1];
    if (
      m.kind === "voice" && m.role === "user" &&
      next && next.kind === "user" && next.via === "live-call"
    ) {
      out.push({ ...next, original: m.text });
      i++; // 委托行已经合并进来了
      continue;
    }
    out.push(m);
  }
  return out;
}
