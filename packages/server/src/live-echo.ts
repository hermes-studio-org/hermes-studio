// 实时通话回灌的比对键（#148 L3）。
//
// 背景：live 档把后台会话的答案念回来时，语音模型的逐字转写会被浏览器当成「前台自己说的话」发回
// `/api/sessions/:id/voice-transcript` 落成 voice 行 —— relayed 标志一旦丢失（response.created 没到、
// 连接重置）后台答案就会在聊天记录里多出一条冒充前台的重复行。
//
// 兜底：assistant 转写与近窗 agent 行**同文**就拒收。比对要忽略空白与标点：同一个句子经过
// TTS 念出再转写，逗号/句号/问号常常会换一个形态，空白也会被吞掉或补上。
import { stripEmoTags } from "../../shared/src/index.js";

export function relayEchoKey(text: string): string {
  return stripEmoTags(text).replace(/[\s,，。．.！!？?;；:：、"'“”‘’()（）[\]【】]/g, "");
}

/** 操作者的一句话到「委托的那一轮开轮」之间最多允许多久：前台要先把话听完、改写、发出去。 */
export const VOICE_USER_LOOKAHEAD_MS = 90_000;

/** 给一条实时通话 `voice` 行定轮次归属（#148）。
 *
 *  - `assistant`：前台正在念后台答案 —— 属于 `at` 之前**最近开始**的那一轮。
 *  - `user`：操作者说的话 —— 属于**紧接着开始**的那一轮（说话在前，委托的轮次几秒后才开）；
 *    `VOICE_USER_LOOKAHEAD_MS` 内没有新一轮（前台自己答了，没委托）就落到之前最近的一轮。
 *  - 那一刻前后都没有任何轮次（通话刚开始就问、全程没委托过）→ undefined，页面按「未归属」渲染。 */
export function voiceTurnId(
  starts: readonly { turnId: number; startedAt: number }[],
  at: number,
  role: "user" | "assistant",
): number | undefined {
  if (!starts.length) return undefined;
  let prev: { turnId: number; startedAt: number } | undefined;
  let next: { turnId: number; startedAt: number } | undefined;
  for (const s of starts) {
    if (s.startedAt <= at) prev = s;
    else if (!next) next = s;
  }
  if (role === "user" && next && next.startedAt - at <= VOICE_USER_LOOKAHEAD_MS) return next.turnId;
  return prev?.turnId;
}
