import type { MsgView } from "./state";

/**
 * 把落库的实时通话行（kind `voice`）按「这句话开始的时间」`at` 插回它该在的位置。
 * 其他消息的相对顺序一律不动 —— 它们本来按 seq 顺序；只有 voice 行因为要等字幕成行才写入，
 * 落库 seq 会靠后，但 at 是句子开始的时刻，显示时要归位。
 * 同一时刻的 voice 保持原有相对顺序；没有 at 的 voice 当作最旧（排在同 at 之前）。
 */
export function orderTranscriptMessages(msgs: MsgView[]): MsgView[] {
  const hasVoice = msgs.some((m) => m.kind === "voice");
  if (!hasVoice) return msgs;
  const atOf = (m: MsgView): number | undefined => ("at" in m && typeof m.at === "number" ? m.at : undefined);
  const indexed = msgs.map((m, i) => ({ m, i }));
  const voices = indexed
    .filter((x): x is { m: Extract<MsgView, { kind: "voice" }>; i: number } => x.m.kind === "voice")
    .sort((a, b) => (atOf(a.m) ?? 0) - (atOf(b.m) ?? 0) || a.i - b.i);
  const rest = indexed.filter((x) => x.m.kind !== "voice");
  const out: MsgView[] = [];
  let vi = 0;
  for (const r of rest) {
    const rAt = atOf(r.m) ?? Number.MAX_SAFE_INTEGER;
    while (vi < voices.length) {
      const v = voices[vi];
      const vAt = atOf(v.m) ?? 0;
      // 时刻更早的排到它前面；同刻按原始顺序（同一批消息里 voice 落库晚，索引更大 → 排在后面）。
      if (vAt < rAt || (vAt === rAt && v.i < r.i)) out.push(v.m), vi++;
      else break;
    }
    out.push(r.m);
  }
  while (vi < voices.length) out.push(voices[vi++].m);
  return out;
}
