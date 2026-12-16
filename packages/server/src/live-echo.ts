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
