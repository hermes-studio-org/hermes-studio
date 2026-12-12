/** A small, dependency-free unified diff for `hermes-studio main-bot preset --diff`.
 *  The texts are short (a one-page AGENTS.md), so an O(n*m) LCS is cheaper than a dependency.
 *  One hunk per changed run, three lines of context — the standard `diff -u` shape. */
export function unifiedDiff(before: string, after: string, beforeLabel: string, afterLabel: string, context = 3): string {
  if (before === after) return "";
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  type Op = { t: " " | "-" | "+"; v: string };
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: " ", v: a[i] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { ops.push({ t: "-", v: a[i] }); i++; }
    else { ops.push({ t: "+", v: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: "-", v: a[i++] });
  while (j < m) ops.push({ t: "+", v: b[j++] });

  const changed = ops.flatMap((op, idx) => op.t === " " ? [] : [idx]);
  if (!changed.length) return "";
  const ranges: Array<[number, number]> = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (const idx of changed.slice(1)) {
    if (idx <= end + 1) end = Math.min(ops.length - 1, idx + context);
    else { ranges.push([start, end]); start = Math.max(0, idx - context); end = Math.min(ops.length - 1, idx + context); }
  }
  ranges.push([start, end]);

  const oldStartAt = (upto: number) => ops.slice(0, upto).filter((op) => op.t !== "+").length + 1;
  const newStartAt = (upto: number) => ops.slice(0, upto).filter((op) => op.t !== "-").length + 1;
  const num = (v: number) => v === 1 ? "1" : String(v);
  const body = ranges.map(([s, e]) => {
    const slice = ops.slice(s, e + 1);
    const oldCount = slice.filter((op) => op.t !== "+").length;
    const newCount = slice.filter((op) => op.t !== "-").length;
    return `@@ -${num(oldStartAt(s))},${oldCount} +${num(newStartAt(s))},${newCount} @@\n`
      + slice.map((op) => `${op.t}${op.v}\n`).join("");
  }).join("");
  return `--- ${beforeLabel}\n+++ ${afterLabel}\n${body}`;
}
