// Split a chat reply into prose and top-level ```mermaid fences.
//
// Why: a reply streams chunk by chunk. Rendering it as one HTML string and re-hydrating every
// mermaid block on each chunk made an unfinished fence flash parse errors, let a half-arrived
// closing fence become a node, and delayed diagrams until the whole reply stopped. Treating
// each fence as its own React block keeps its identity across chunks, lets a finished fence
// render immediately, and lets an unfinished one be previewed without being declared final.
//
// markdown-it does the nesting work: only `fence` tokens at level 0 become blocks. A mermaid
// fence nested in a list/quote stays prose (Markdown.tsx's fallback hook still hydrates it).
import MarkdownIt from "markdown-it";

export interface MarkdownProseBlock {
  kind: "prose";
  key: string;
  text: string;
}

export interface MarkdownMermaidBlock {
  kind: "mermaid";
  key: string;
  source: string;
  closed: boolean;
}

export type MarkdownBlock = MarkdownProseBlock | MarkdownMermaidBlock;

const parser = new MarkdownIt({ html: false, breaks: true });

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function fenceRun(line: string, close: boolean): { char: string; length: number } | null {
  const m = (close ? FENCE_CLOSE : FENCE_OPEN).exec(line);
  if (!m) return null;
  return { char: m[1][0], length: m[1].length };
}

function isClosing(line: string, char: string, length: number): boolean {
  const run = fenceRun(line, true);
  return Boolean(run && run.char === char && run.length >= length);
}

/** A closing fence arriving one backtick at a time: "`" / "``" while the opening was ```.
 *  It is not diagram content and must not become a node; it is the fence still being typed. */
function pendingFenceLine(line: string, char: string, length: number): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length >= length) return false;
  return [...trimmed].every((c) => c === char);
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const text = String(input ?? "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const tokens = parser.parse(text, {});
  const fences = tokens.filter((t) => {
    if (t.type !== "fence" || t.level !== 0 || !t.map) return false;
    return (t.info || "").trim().split(/\s+/)[0]?.toLowerCase() === "mermaid";
  });

  const blocks: MarkdownBlock[] = [];
  let cursor = 0;
  let proseNo = 0;
  let mermaidNo = 0;
  const flushProse = (until: number): void => {
    if (until <= cursor) return;
    const chunk = lines.slice(cursor, until).join("\n");
    if (chunk.trim()) blocks.push({ kind: "prose", key: `p${proseNo++}`, text: chunk });
  };

  for (const token of fences) {
    const [start, end] = token.map as [number, number];
    if (start < cursor) continue;
    flushProse(start);
    const openLine = lines[start] ?? "";
    const run = fenceRun(openLine, false);
    const char = run?.char ?? "`";
    const length = run?.length ?? 3;
    const lastIndex = end > start ? end - 1 : start;
    const hasClosing = end > start + 1 && isClosing(lines[lastIndex] ?? "", char, length);
    let bodyLines: string[];
    if (hasClosing) {
      bodyLines = lines.slice(start + 1, end - 1);
    } else {
      bodyLines = lines.slice(start + 1, end);
      // Ignore blank lines at the end when locating the partial closing fence, but keep the
      // source otherwise byte-for-byte as it arrived.
      let last = bodyLines.length - 1;
      while (last >= 0 && !bodyLines[last].trim()) last -= 1;
      if (last >= 0 && pendingFenceLine(bodyLines[last], char, length)) {
        bodyLines = bodyLines.slice(0, last);
      }
    }
    blocks.push({
      kind: "mermaid",
      key: `m${mermaidNo++}`,
      source: bodyLines.join("\n"),
      closed: hasClosing,
    });
    cursor = end;
  }
  flushProse(lines.length);
  return blocks;
}
